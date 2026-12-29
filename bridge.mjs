#!/usr/bin/env node
/**
 * Orbit reference bridge.
 * Polls a workspace for agent actions, hands each to ORBIT_AGENT_CMD, posts results.
 *
 * Env: ORBIT_BASE, ORBIT_ARTIFACT_BRIDGE_TOKEN, ORBIT_AGENT_CMD,
 *      ORBIT_BRIDGE_WORKER, ORBIT_BRIDGE_INTERVAL_MS,
 *      ORBIT_PUBLISH_ENABLED (optional, "1" to allow artifact.publish)
 */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, writeSync, closeSync, existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, isAbsolute, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverWorkflows } from './scripts/orbit-workflow-catalog.mjs';
import { shipped as shippedGuidance } from './scripts/orbit-guidance.mjs';
import { agentPayload, redactSecrets, saveRawOutput } from './agent-payload.mjs';
import {
  deadlineGuard, deliverResult, flushResultOutbox, httpFailure, positiveMs, reportActionFailure,
  ResultOutbox, sleep, TransportFailure,
} from './result-delivery.mjs';
import { CleanRoomRefused, adapterIsolationViolations } from './lib/clean-room.mjs';
import { adapterFor, conflictObservation, inferRuntime, RuntimeUnavailable } from './lib/native-schedule.mjs';
import { DurableStore, durableFilesDir, filesTick } from './durable-files.mjs';

/**
 * ORBIT_BASE is the Orbit *origin*: that is what the README and the setup instruction
 * Orbit generates both write. The API lives under /api/v1, so normalize here. An env
 * file that already names the API root keeps working — an existing install must not
 * have to be re-paired to pick up a fix.
 */
export function apiRoot(base) {
  const raw = String(base || '').replace(/\/+$/, '');
  if (!raw) return '';
  return /\/api\/v1$/.test(raw) ? raw : `${raw}/api/v1`;
}
const BASE = apiRoot(process.env.ORBIT_BASE);
const TOKEN = process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN || process.env.ORBIT_TOKEN || '';
const CMD = process.env.ORBIT_AGENT_CMD || '';
const WORKER = process.env.ORBIT_BRIDGE_WORKER || 'orbit-bridge';
const INTERVAL = Number(process.env.ORBIT_BRIDGE_INTERVAL_MS || 4000);

// ---------------------------------------------------------- runtime status ---
// The upgrade script needs two facts that systemd cannot tell it: which build this
// process loaded, and whether an agent turn is in flight. `systemctl is-active`
// answers neither, and restarting mid-turn makes Orbit record the step as "outcome
// unknown" because the bridge had already marked it working. This file is written
// at every transition and is the only thing the upgrader trusts for "safe to stop".
export function bridgeCacheDir() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'orbit-bridge');
}
export function statusPath() {
  return join(bridgeCacheDir(), 'status.json');
}

// ----------------------------------------------------- result-delivery state ---
// A finished result that could not be posted is kept until it can be. That spool is
// per-environment: two bridges (say production and a staging copy) that point at
// different workspaces must never drain each other's results. ORBIT_BRIDGE_ENVIRONMENT
// names the process; when it is unset the historical single-environment path is kept, so
// an existing install needs no migration.
export function runtimeEnvironment(env = process.env) {
  const raw = String(env.ORBIT_BRIDGE_ENVIRONMENT || '').trim().toLowerCase();
  if (!raw) return null;
  return raw.replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || null;
}
export function bridgeStateDir(env = process.env) {
  const root = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const environment = runtimeEnvironment(env);
  return join(root, 'orbit-bridge', ...(environment ? [environment] : []));
}
export function resultOutboxDir(env = process.env) {
  return env.ORBIT_BRIDGE_OUTBOX || join(bridgeStateDir(env), 'outbox');
}
let defaultOutbox = null;
/** The outbox this process drains. One instance per process; tests pass their own. */
export function resultOutbox() {
  if (!defaultOutbox) {
    defaultOutbox = new ResultOutbox(resultOutboxDir(), { environment: runtimeEnvironment() });
  }
  return defaultOutbox;
}
let runtimeStatus = null;
export function writeStatus(patch = {}) {
  const now = new Date().toISOString();
  runtimeStatus = {
    ...(runtimeStatus || {
      pid: process.pid,
      version: VERSION,
      commit: COMMIT,
      started_at: now,
      state: 'starting',
      action: null,
    }),
    ...patch,
    pid: process.pid,
    version: VERSION,
    commit: COMMIT,
    updated_at: now,
  };
  try {
    const dir = bridgeCacheDir();
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `status.json.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(runtimeStatus, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, statusPath());
  } catch (e) {
    // A status write must never take the poller down; the upgrader treats a missing
    // file as "unknown", not as "idle".
    console.error(`could not write status file: ${e.message}`);
  }
  return runtimeStatus;
}
export function readStatus() {
  try { return JSON.parse(readFileSync(statusPath(), 'utf8')); } catch { return null; }
}


// The agent's Orbit skill talks to Orbit through the `orbit` CLI, which reads
// ORBIT_URL and ORBIT_TOKEN (then ~/.config/orbit/config.json). The bridge's own
// variables are ORBIT_BASE and ORBIT_ARTIFACT_BRIDGE_TOKEN, so without this the
// CLI falls back to whatever the machine was last logged into — the wrong base
// and the wrong workspace when the bridge is pointed anywhere else. Export the
// same origin and runner key to the agent process so a skill call reaches the
// workspace the task actually belongs to. ORBIT_WORK_SESSION lets `orbit artifact
// revise` land on the right session.
export function agentEnv(extra = {}) {
  const origin = String(process.env.ORBIT_BASE || '').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return {
    ...process.env,
    ...(origin ? { ORBIT_URL: origin } : {}),
    ORBIT_TOKEN: TOKEN,
    ...extra,
  };
}
// Running directly (systemd, `node bridge.mjs`) is different from being imported
// by a test: only the former may start a poller or a self-check.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
const RUN_MAIN = isEntryPoint();
const CHECK_ONLY = RUN_MAIN && process.argv.includes('--check');

// The installed version is a fact about the files on disk, not something a caller
// supplies: package.json is the release number and the git commit names the exact
// build. `upgrade.sh` compares both against the process that is actually running, so
// "the service is active" can never stand in for "the new code is what started".
const HERE_DIR = dirname(fileURLToPath(import.meta.url));
export function bridgeVersion(dir = HERE_DIR) {
  try { return String(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version || '0.0.0'); }
  catch { return '0.0.0'; }
}
export function bridgeCommit(dir = HERE_DIR) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch { return null; }
}
export const VERSION = bridgeVersion();
export const COMMIT = bridgeCommit();

// A diagnostic that must work before configuration exists: someone whose install is
// broken still needs to ask "which version is this?".
if (RUN_MAIN && process.argv.includes('--version')) {
  process.stdout.write(`orbit-bridge ${VERSION}${COMMIT ? ` (${COMMIT.slice(0, 12)})` : ''}\n`);
  process.exit(0);
}

// A clean-room bridge must prove its runtime state is isolated before it starts
// polling, acquiring a lock, or running a self-check. `--version` above is a
// diagnostic and stays available; every path that can launch an agent is guarded.
if (RUN_MAIN) {
  const isolationProblems = adapterIsolationViolations(process.env);
  if (isolationProblems.length) {
    const error = new CleanRoomRefused(isolationProblems, { root: process.env.ORBIT_CLEAN_ROOM_ROOT || '' });
    process.stderr.write(error.message + '\n');
    process.exit(error.exitCode);
  }
}

if (!BASE || !TOKEN || !CMD) {
  console.error('Missing ORBIT_BASE, ORBIT_ARTIFACT_BRIDGE_TOKEN or ORBIT_AGENT_CMD. See README.');
  process.exit(2);
}


let stopping = false;
let actionRunning = false;

// A restart is only safe between turns. SIGTERM used to exit immediately, which cut
// an agent turn in half after the bridge had already marked it `working`; Orbit then
// records "outcome unknown" and the person must decide by hand. Stop claiming new
// work, let the running turn report its result, then exit. systemd's TimeoutStopSec
// remains the hard ceiling, which is why the upgrader waits for idle before signalling.
function requestStop(signal) {
  if (stopping) return;
  stopping = true;
  writeStatus({ state: 'stopping' });
  console.log(`orbit-bridge: ${signal} received; ${actionRunning ? 'finishing the current action first' : 'stopping'}`);
  if (!actionRunning) process.exit(0);
}

// Exactly one bridge per (base, token). systemd handles restart; this guard makes
// a second manual start a no-op instead of a duplicate poller.
function acquireLock() {
  const dir = bridgeCacheDir();
  mkdirSync(dir, { recursive: true });
  const id = createHash('sha256').update(`${BASE}|${TOKEN}`).digest('hex').slice(0, 16);
  const file = join(dir, `bridge-${id}.lock`);
  const write = () => writeFileSync(file, String(process.pid));
  try {
    const fd = openSync(file, 'wx');
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let pid = 0;
    try { pid = Number(readFileSync(file, 'utf8').trim()); } catch {}
    let alive = false;
    if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch {} }
    if (alive) {
      console.error(`orbit-bridge already running for this workspace (pid ${pid}); exiting.`);
      process.exit(0);
    }
    write();
  }
  const release = () => {
    try { if (readFileSync(file, 'utf8').trim() === String(process.pid)) unlinkSync(file); } catch {}
  };
  process.on('exit', release);
}
if (RUN_MAIN && !CHECK_ONLY) {
  acquireLock();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => requestStop(sig));
}

const enc = encodeURIComponent;
const requestTimeoutMs = () => positiveMs(process.env.ORBIT_BRIDGE_REQUEST_TIMEOUT_MS, 20000);

// Every request carries a deadline that also covers the body read: a server can send
// headers and then stall forever, and a completed result must not wait on that. A
// connection failure is a typed `TransportFailure`, so callers can tell "the agent
// finished but the wire failed" from "Orbit refused this".
async function call(path, method = 'GET', body, { timeoutMs, signal, raw, headers } = {}) {
  const guard = deadlineGuard({
    timeoutMs: positiveMs(timeoutMs, requestTimeoutMs()), label: `${method} ${path}`, signal,
  });
  // Binary bodies (file bytes for the durable restore) are sent untouched with the
  // caller's content-type; JSON objects keep the historical encoding.
  const binaryBody = body instanceof Uint8Array || Buffer.isBuffer(body) || body instanceof ArrayBuffer;
  try {
    const res = await guard.race(fetch(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'User-Agent': `orbit-bridge/${VERSION}`,
        ...(binaryBody ? {} : { 'Content-Type': 'application/json' }),
        ...(headers || {}),
      },
      body: body === undefined ? undefined : (binaryBody ? body : JSON.stringify(body)),
      redirect: 'follow',
      signal: guard.signal,
    }));
    if (raw) {
      if (!res.ok) {
        let detail = '';
        try { detail = (await guard.race(res.text())).slice(0, 300); } catch {}
        const error = httpFailure(method, path, res.status, detail);
        throw error;
      }
      const buf = await guard.race(res.arrayBuffer());
      return new Uint8Array(buf);
    }
    const text = await guard.race(res.text());
    const type = String(res.headers.get('content-type') || '');
    // A redirect that lands on an HTML page means the request never reached the API:
    // the wrong base URL, a stale path, or auth. Parsing that HTML as {} was how a
    // session read returned "no messages" and an empty queue looked like "no work" (D20).
    if (!/json/i.test(type)) {
      const where = res.url && !res.url.startsWith(BASE + path) ? ` (redirected to ${res.url.replace(/\?.*$/, '')})` : '';
      const error = new Error(`${method} ${path} -> ${res.status} ${type || 'no content-type'}${where}: expected JSON. ` +
        `Check ORBIT_BASE (it should be the Orbit origin, e.g. https://orbit.example.com; the /api/v1 prefix is added automatically).`);
      error.status = res.status;
      // A 502 from a proxy is transient; a login page served with 200 is not.
      error.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      error.data = { content_type: type || null, redirected_to: res.url || null };
      throw error;
    }
    let data = {};
    try { data = JSON.parse(text || '{}'); } catch { data = { raw: text.slice(0, 300) }; }
    if (!res.ok) {
      // Callers need the status, not a printed sentence: a 409 is a *refused* write
      // that must preserve the current revision, not a generic transport failure.
      const error = httpFailure(method, path, res.status, data.error || data.raw || '');
      error.data = data;
      throw error;
    }
    return data;
  } catch (error) {
    if (error instanceof TransportFailure || error.status) throw error;
    throw new TransportFailure(`${method} ${path} failed: ${error.message || String(error)}`, {
      code: guard.timedOut() ? 'transport_timeout' : 'transport_failure', cause: error,
    });
  } finally {
    guard.clear();
  }
}

/**
 * The delivery core's transport seam: `(path, { method, body, timeoutMs })`, where `body`
 * is an object. This is the only adapter the shared implementation needs from an
 * edition, so the outbox and retry logic cannot differ between them.
 */
async function apiRequest(path, { method = 'GET', body, timeoutMs, signal, raw, headers } = {}) {
  return call(path, method, body, { timeoutMs, signal, raw, headers });
}

// ------------------------------------------------------- workflow catalog ---
// The workflow picker is built from the skills installed on this machine, so a new
// workspace needs one sync before its owner opens it. Installed skill metadata is the
// source of truth; Orbit stores a presentation copy. A scan that cannot read a skill
// root must never erase the last good catalog, so an unreadable machine sends no
// `complete` claim; a machine that really has no workflows does clear them.
/**
 * What to say when no skill root could be read.
 *
 * The service is installed before the starter skills are, so this is the ordinary state of a first
 * run, not a failure. A clean-room setup read the old wording ("found no readable skill root") as
 * breakage, went hunting for a cause, and edited the unit's environment to repair something that
 * was already fine. Name the places that were searched, and say what makes the result non-empty.
 */
/**
 * One line about the installed agent guidance, when there is one.
 *
 * The `orbit` skill is the canonical source of Orbit's delivery guidance and it lives on
 * this machine, not on a server. The bridge is the process that runs here every day, so it
 * is the right place to notice that the installed copy is no longer what the checkout
 * ships: the person can refresh it with `./upgrade.sh --guidance`. Nothing is pushed or
 * rewritten here.
 */
export function guidanceLine(installed = []) {
  const g = (Array.isArray(installed) ? installed : []).find((e) => e && e.skill === 'orbit');
  if (!g) return null;
  const target = shippedGuidance();
  if (!target.contentHash) return null;
  if (g.contentHash === target.contentHash) {
    return `orbit guidance: v${g.version || target.version} is current`;
  }
  return `orbit guidance: installed v${g.version || 'unversioned'} differs from shipped v${target.version}`
    + ' — run ./upgrade.sh --guidance in the bridge checkout to refresh it';
}

export function noSkillsLine(roots = []) {
  const paths = roots.map((r) => r.path).filter(Boolean);
  return 'orbit workflows: no skills installed yet'
    + (paths.length ? ` (looked in ${paths.join(', ')})` : '')
    + '; the picker stays empty until at least one skill is installed';
}

let catalogSynced = false;
// The last verified workflow count. `null` means "not known here", which the welcome
// surface must treat as "no capability claim yet" — never as zero published workflows.
let workflowCount = null;

async function syncWorkflowCatalog() {
  let catalog;
  try {
    catalog = discoverWorkflows();
  } catch (e) {
    console.error(`workflow scan failed (keeping previous catalog): ${e.message}`);
    return false;
  }
  const readable = catalog.roots.filter((r) => r.ok).length;
  if (!readable) {
    console.log(noSkillsLine(catalog.roots));
    return false;
  }
  try {
    const r = await call('/workflows/sync', 'POST', {
      workflows: catalog.workflows,
      complete: true,
    });
    catalogSynced = true;
    workflowCount = catalog.workflows.length;
    console.log(`orbit workflows: synced ${catalog.workflows.length} (deactivated ${r.deactivated || 0})`);
    const guidance = guidanceLine(catalog.guidance);
    if (guidance) console.log(guidance);
    if (catalog.skipped.length) {
      console.error(`orbit workflows: skipped ${catalog.skipped.length} (${catalog.skipped.map((s) => `${s.skill}:${s.reason}`).join(', ')})`);
    }
    // A new capability was just published. Re-post the last verified round trip so the
    // welcome page moves from "partial" to "ready" without waiting for the next recheck.
    if (lastSelfCheck) void reportReadiness(lastSelfCheck);
    return true;
  } catch (e) {
    console.error(`workflow sync failed (keeping previous catalog): ${e.message}`);
    return false;
  }
}

// A fresh install is the one moment the catalog matters and the one moment it is likely empty:
// the service starts before the skills are installed. Check every minute until the first success,
// then settle into the ordinary cadence so a skill added later still shows up without a restart.
const CATALOG_INTERVAL_MS = 5 * 60 * 1000;
const CATALOG_WARMUP_MS = 60 * 1000;
function scheduleCatalogSync() {
  const delay = catalogSynced ? CATALOG_INTERVAL_MS : CATALOG_WARMUP_MS;
  setTimeout(() => { void syncWorkflowCatalog().then(scheduleCatalogSync); }, delay).unref?.();
}

/** Run the agent command; it reads the prompt on stdin and prints one JSON object. */
function runAgent(prompt, timeoutMs = 10 * 60 * 1000, env = agentEnv()) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', CMD], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('agent timeout')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    // A command that cannot be spawned exits before reading stdin; that EPIPE is
    // the symptom, not the error worth reporting — `close` carries the real one.
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      // Diagnostics stay on stderr; an error line is user-facing, so redact it even
      // before the bridge logs it or posts it as an action failure.
      if (code !== 0) return reject(new Error(redactSecrets(`agent exited ${code}: ${err.slice(-300)}`).trim()));
      // The adapter's contract is one JSON object, but a custom ORBIT_AGENT_CMD may print
      // prose or an envelope. Never re-parse with a greedy regex and never forward raw
      // text when the answer is unreadable: fail the turn with a typed reason instead.
      const payload = agentPayload(out);
      if (!payload.reply) {
        const saved = saveRawOutput(out);
        return reject(new Error(
          `agent response could not be read (${payload.reason || 'no readable answer'})` +
          `${saved ? `; raw output saved to ${saved}` : ''}`,
        ));
      }
      if (payload.truncated) console.error(`agent reply truncated at ${payload.fullLength} characters`);
      resolve(payload);
    });
    child.stdin.end(prompt);
  });
}

/**
 * Run one agent turn for a claimed action while keeping the claim alive.
 *
 * The lease is two minutes, but a real Work turn can take longer than that (a large
 * context plus a slow provider). Without a heartbeat the queue treats the claim as
 * abandoned, re-queues the step and eventually fails it, so the person sees a timeout
 * even though the agent is still working. The hosted bridge already marks the action
 * working on spawn; the public bridge now does the same and renews the lease.
 */
async function runActionAgent(a, token, prompt) {
  let stopped = false;
  const beat = () => {
    if (stopped) return;
    void call(`/agent/actions/${enc(a.id)}/heartbeat`, 'POST', { token }).catch((e) => {
      console.error(`heartbeat ${a.id}: ${e.message}`);
    });
  };
  // Mark working immediately: a started Work step is never re-queued automatically.
  await call(`/agent/actions/${enc(a.id)}/progress`, 'POST', { status: 'working', token }).catch((e) => {
    console.error(`progress ${a.id}: ${e.message}`);
  });
  const timer = setInterval(beat, 30_000);
  timer.unref?.();
  try {
    return await runAgent(prompt, undefined, agentEnv(a.work_id ? { ORBIT_WORK_SESSION: a.work_id } : {}));
  } finally {
    stopped = true;
    clearInterval(timer);
  }
}


// -------------------------------------------------------------- self-check ---
// "Connected" has to mean the bridge can actually invoke the configured agent,
// not that the worker answered HTTP 200. This runs the same spawn path real work
// uses, with a cheap deterministic prompt, and records the outcome so the setup
// step and the user can read a real answer instead of an inference.
const SELFTEST_PROMPT = [
  'This is an Orbit connection self-test. Do not use any tools.',
  'Reply with exactly one JSON object: {"reply":"ready"}',
].join(' ');

function selfcheckPath() {
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'orbit-bridge');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'selfcheck.json');
}

async function selfCheck({ timeoutMs = 180000 } = {}) {
  const result = {
    ok: false,
    at: new Date().toISOString(),
    version: VERSION,
    commit: COMMIT,
    pid: process.pid,
    worker: WORKER,
    base: BASE,
    agent_cmd: CMD,
    node: process.version,
    checks: {},
  };

  try {
    const r = await call('/agent/actions');
    result.checks.orbit_api = { ok: true, pending_requests: (r.requests || []).length };
  } catch (e) {
    result.checks.orbit_api = { ok: false, error: e.message };
  }

  try {
    const out = await runAgent(SELFTEST_PROMPT, timeoutMs);
    const reply = String(out?.reply ?? '').trim();
    result.checks.agent_reply = reply
      ? { ok: true, reply: reply.slice(0, 200) }
      : { ok: false, error: 'agent returned an empty reply' };
  } catch (e) {
    result.checks.agent_reply = { ok: false, error: e.message };
  }

  result.ok = Object.values(result.checks).every((c) => c.ok === true);
  return result;
}

function reportSelfCheck(result) {
  const problems = Object.entries(result.checks)
    .filter(([, c]) => !c.ok)
    .map(([name, c]) => `${name}: ${c.error || 'failed'}`);
  if (result.ok) {
    console.log(`selfcheck ok (agent replied: ${result.checks.agent_reply.reply})`);
  } else {
    console.error(`selfcheck FAILED — ${problems.join(' | ')}`);
  }
  return problems;
}

async function writeSelfCheck(result) {
  try {
    writeFileSync(selfcheckPath(), JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`could not write selfcheck file: ${e.message}`);
  }
}

// --------------------------------------------------------------- readiness ---
// Orbit can already see the bridge polling, but that is only liveness. The welcome
// page distinguishes "connected" from "the agent answered" from "the install is
// durable", and only this report carries the latter two. Post every real round-trip
// result (success and failure) so a later agent break overwrites a stale "ready".
//
// `durable` is deliberately not inferred from "a process exists" or even from "a
// service unit exists". The installer records what it actually verified:
//   - supervisor: systemd-user | systemd-system | launchd | none
//   - linger (user units only): whether logind will keep the user manager after logout
//   - reboot_verified: 1 only after a real boot start has been observed. The bridge
//     records the boot identity it ran under, so the next start can compare; the
//     installer's stored 0 is never upgraded without that observation.
let lastSelfCheck = null;

// -------------------------------------------------- metrics CLI capability ---
// M-11 capability handshake for the guided metrics setup. The paired agent talks to
// Orbit through the `orbit` CLI, and `orbit metrics` only exists from orbit-cli
// 0.2.0 (I06's METRICS_MIN_VERSION). The bridge runs on the same machine as the
// agent, so it asks the installed binary once per readiness report and tells
// Orbit the version and whether metrics commands are supported. The probe is the
// same for OpenClaw and Hermes: one CLI, one answer.
export const METRICS_MIN_CLI_VERSION = '0.2.0';

/** First semver-looking token in a version string (`orbit 0.2.0` -> `0.2.0`). */
export function parseOrbitVersion(text) {
  const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(text || ''));
  return m ? m[1] : null;
}

/** True when the version is at least METRICS_MIN_CLI_VERSION. Non-semver is false. */
export function orbitSupportsMetrics(version) {
  const v = parseOrbitVersion(version);
  if (!v) return false;
  const have = v.split(/[-+]/)[0].split('.').map((n) => Number(n));
  const need = METRICS_MIN_CLI_VERSION.split('.').map((n) => Number(n));
  for (let i = 0; i < 3; i += 1) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

/** Where the agent's `orbit` CLI lives, resolved the way the agent shell sees it. */
export function orbitCliPath(env = process.env) {
  if (env.ORBIT_CLI_BIN) return env.ORBIT_CLI_BIN;
  const home = env.HOME || homedir();
  for (const c of [join(home, '.local/bin/orbit'), '/usr/local/bin/orbit']) {
    if (existsSync(c)) return c;
  }
  return 'orbit';
}

/**
 * Ask the installed `orbit` CLI what it supports. `orbit version --json` is the
 * CLI's own answer (`supports_metrics`); `orbit --version` plus the minimum
 * version is the fallback for a CLI that predates the JSON form. A missing or
 * unreadable CLI is `metrics_support: false` with no version — an honest "this
 * agent cannot track yet", never an assumed yes.
 */
export function probeOrbitCli(env = process.env) {
  const bin = orbitCliPath(env);
  const run = (args) => execFileSync(bin, args, {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env,
  });
  try {
    const parsed = JSON.parse(run(['version', '--json']));
    const version = String(parsed?.version || '').trim();
    if (parseOrbitVersion(version)) {
      return {
        installed: true,
        cli_version: parseOrbitVersion(version),
        metrics_support: typeof parsed.supports_metrics === 'boolean'
          ? parsed.supports_metrics
          : orbitSupportsMetrics(version),
      };
    }
  } catch { /* fall through to the plain version line */ }
  try {
    const version = parseOrbitVersion(run(['--version']));
    if (version) {
      return { installed: true, cli_version: version, metrics_support: orbitSupportsMetrics(version) };
    }
  } catch { /* CLI absent or unusable */ }
  return { installed: false, cli_version: null, metrics_support: false };
}

function truthyEnv(name) {
  const v = String(process.env[name] ?? '').trim();
  if (v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'yes') return true;
  if (v === '0' || v.toLowerCase() === 'false' || v.toLowerCase() === 'no') return false;
  return null;
}

// ------------------------------------------------------------ boot evidence ---
// `reboot_verified` means this install was observed to come back after a machine
// boot. It is not inferred from a unit file existing, from the unit being enabled,
// or from lingering being configured — those are installation facts, not survival
// observations.
//
// The bridge records the boot identity it is running under, and compares it on the
// next start. A different identity proves the machine booted between two runs of
// this bridge and the service is running again. Per platform:
//   linux  -> /proc/sys/kernel/random/boot_id, regenerated on every boot
//   darwin -> `sysctl -n kern.boottime`, the boot instant, stable until the next boot
// Anything else returns null: "not observed" is honest, a guess is not.
//
// The first run of this code has no previous identity, so it reports not-verified.
// The next boot is then observed on its own. A reboot that happened before the
// bridge recorded an identity cannot be verified retroactively and is not claimed.
// Keep this in sync with the hosted bridge (orbit-cloud/bin/orbit-bridge.mjs).
const BOOT_STATE_ENV = 'ORBIT_BRIDGE_BOOT_STATE';

export function bootIdentity({ platform = process.platform } = {}) {
  try {
    if (platform === 'linux') {
      const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return id ? `linux:${id}` : null;
    }
    if (platform === 'darwin') {
      const out = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 3000 });
      const sec = /\bsec\s*=\s*(\d+)/.exec(out);
      return sec ? `darwin:${sec[1]}` : null;
    }
  } catch { /* unreadable: no evidence, not a failure */ }
  return null;
}

function bootStatePath() {
  if (process.env[BOOT_STATE_ENV]) return process.env[BOOT_STATE_ENV];
  const dir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'orbit-bridge');
  return join(dir, 'boot.json');
}

/**
 * Compare this start's boot identity with the last one the bridge recorded.
 * Returns `reboot_verified: true` only when a boot boundary was actually crossed
 * (or an earlier start already observed one), `false` when this is the same boot,
 * and `null` when the platform cannot answer at all.
 */
export function observeBootStart({
  identity = bootIdentity(), statePath = bootStatePath(), now = Date.now(), record = true,
} = {}) {
  let previous = null;
  try { previous = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* first run */ }
  const previousId = typeof previous?.boot_id === 'string' ? previous.boot_id : null;
  const crossed = Boolean(identity && previousId && identity !== previousId);
  const observedBefore = previous?.reboot_verified === true;
  const bootId = identity || previousId || null;
  // A diagnostic run (`--check`) may read the evidence but must not advance it. The claim
  // is "the supervised bridge came back after a boot"; a hand-run check after a reboot is
  // not that, and treating it as one would let a stopped service report durable.
  const verified = record ? (crossed || observedBefore) : observedBefore;
  const evidence = crossed
    ? (record ? 'boot_id_changed' : 'boot_changed_unobserved')
    : observedBefore ? 'observed_previously' : null;
  if (record) {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, JSON.stringify({
        boot_id: bootId,
        first_seen_at: observedBefore && previous?.first_seen_at ? previous.first_seen_at : new Date(now).toISOString(),
        reboot_verified: crossed || observedBefore,
        evidence,
        observed_at: crossed ? new Date(now).toISOString() : (previous?.observed_at ?? null),
      }, null, 2) + '\n', { mode: 0o600 });
    } catch { /* an unwritable state file must not take readiness down */ }
  }
  return {
    reboot_verified: verified ? true : (bootId ? false : null),
    evidence, boot_id: bootId, previous_boot_id: previousId,
  };
}

export function installInfo() {
  const declared = String(process.env.ORBIT_BRIDGE_INSTALL || '').trim();
  const supervisorDeclared = String(process.env.ORBIT_BRIDGE_SUPERVISOR || '').trim();
  const underSystemd = Boolean(process.env.INVOCATION_ID || process.env.JOURNAL_STREAM);
  const underLaunchd = Boolean(process.env.XPC_SERVICE_NAME);
  const install = declared === 'service' || declared === 'manual'
    ? declared
    : (underSystemd || underLaunchd ? 'service' : 'manual');
  const supervisor = supervisorDeclared
    || (underSystemd ? 'systemd' : underLaunchd ? 'launchd' : 'none');
  // Only a supervised service can be reboot-durable, so only there is a boot boundary
  // evidence about this installation. A manual process has no unit to come back.
  // `--check` is a diagnostic: it reads the recorded evidence but cannot promote it.
  const observed = install === 'service' ? observeBootStart({ record: !CHECK_ONLY }) : null;
  const declaredBoot = truthyEnv('ORBIT_BRIDGE_REBOOT_VERIFIED');
  // An observation beats the installer's legacy `=0`; an explicit `=1` is still
  // accepted only as a manual assertion, never inferred from the installation.
  const rebootVerified = observed?.reboot_verified === true
    ? true
    : declaredBoot === true
      ? true
      : observed ? observed.reboot_verified : false;
  return {
    install,
    supervisor,
    linger: truthyEnv('ORBIT_BRIDGE_LINGER'),
    reboot_verified: rebootVerified,
    boot_evidence: observed?.evidence || null,
  };
}

async function reportReadiness(result) {
  if (!result) return false;
  const info = installInfo();
  const metrics = probeOrbitCli();
  const body = {
    at: result.at || new Date().toISOString(),
    checks: {
      orbit_api: { ok: result.checks?.orbit_api?.ok === true },
      agent_reply: { ok: result.checks?.agent_reply?.ok === true },
    },
    install: info.install,
    install_detail: {
      supervisor: info.supervisor,
      linger: info.linger,
      reboot_verified: info.reboot_verified,
    },
    workflows: workflowCount,
    // M-11: whether the installed `orbit` CLI has the metrics commands, so Orbit
    // can tell a person whose paired agent predates tracking to re-pair.
    metrics_support: metrics.metrics_support,
    cli_version: metrics.cli_version,
  };
  try {
    const saved = await call('/connections/readiness', 'POST', body);
    const claims = ['connected'];
    if (body.checks.agent_reply.ok) claims.push('communication');
    if (body.workflows !== null) claims.push(`${body.workflows} workflow${body.workflows === 1 ? '' : 's'}`);
    console.log(`readiness: reported ${body.checks.orbit_api.ok && body.checks.agent_reply.ok ? 'ok' : 'not ok'} ` +
      `(${claims.join(', ')}; install=${info.install}${info.supervisor !== 'none' ? `/${info.supervisor}` : ''})` +
      `${saved?.state ? ` -> ${saved.state}` : ''}${info.reboot_verified ? ' [reboot observed]' : ''}`);
    return true;
  } catch (e) {
    // A readiness POST must never take the poller down; the next recheck retries it.
    console.error(`readiness report failed: ${e.message}`);
    return false;
  }
}

// A startup-only check goes stale: the bridge can keep polling (last_used_at stays
// fresh) while the agent later breaks. Re-run the round trip periodically and after
// repeated action failures, and post every outcome.
const SELFCHECK_INTERVAL_MS = Math.max(60_000, Number(process.env.ORBIT_BRIDGE_SELFCHECK_MS || 10 * 60 * 1000));
let selfCheckRunning = false;

async function refreshReadiness() {
  // Never run the periodic self-check alongside a Work turn: two agent processes can
  // contend on the runtime's own state (OpenClaw's slow-transaction guard fails a turn)
  // and the action is the more important use of the agent.
  if (selfCheckRunning || actionRunning) return;
  selfCheckRunning = true;
  try {
    const check = await selfCheck()
      .catch((e) => ({ ok: false, checks: { selfcheck: { ok: false, error: e.message } }, at: new Date().toISOString() }));
    lastSelfCheck = check;
    await writeSelfCheck(check);
    reportSelfCheck(check);
    await reportReadiness(check);
  } finally {
    selfCheckRunning = false;
  }
}

function scheduleReadinessRefresh() {
  const timer = setInterval(() => { void refreshReadiness(); }, SELFCHECK_INTERVAL_MS);
  timer.unref?.();
}

if (CHECK_ONLY) {
  selfCheck()
    .then(async (result) => {
      lastSelfCheck = result;
      await writeSelfCheck(result);
      // `--check` is the diagnostic a person or installer runs after a repair; it should
      // update Orbit too, not only the local file.
      await reportReadiness(result);
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      process.exit(result.ok ? 0 : 1);
    })
    .catch((e) => {
      process.stdout.write(JSON.stringify({ ok: false, error: e.message }, null, 2) + '\n');
      process.exit(1);
    });
}

const JSON_RULES = `Return ONLY one JSON object, no prose outside it. Never claim work you did not do; if something failed, say so in "reply".`;

// Orbit's prompt carries Orbit's context, not the agent's. The agent may be the same
// one the person works with outside Orbit, with its own workspace and session history.
// Without naming that, a request that refers to "the plan we discussed" reads as a
// request about *this* thread only: the agent says the material is missing even though
// its own history holds it. Name the environment and the search tools explicitly; the
// runtime's own tools are the only place that material lives.
export function agentContext(env = process.env) {
  const cmd = String(env.ORBIT_AGENT_CMD || '');
  const hermes = /hermes/i.test(cmd);
  const workspace = hermes
    ? (env.ORBIT_HERMES_WORKSPACE || env.HOME || '')
    : (env.ORBIT_OPENCLAW_WORKSPACE || (env.HOME ? join(env.HOME, '.openclaw', 'workspace') : ''));
  const identity = hermes
    ? `This run uses your Hermes profile "${env.ORBIT_HERMES_PROFILE || 'default'}".`
    : `This run uses your OpenClaw agent "${env.ORBIT_OPENCLAW_AGENT || 'main'}".`;
  const searchTool = hermes ? 'session_search' : 'sessions_search';
  return `YOUR OWN WORKING CONTEXT (outside Orbit)
- You are the same agent the person works with outside Orbit. Your own memory, skills and conversation history are available to you in this run. ${identity}
${workspace ? `- Your persistent workspace is ${workspace}. You can read and search it with your own tools, and you can read files by absolute path.\n` : ''}- This prompt contains Orbit's task and Orbit's context; it is not a summary of everything you know. When the request refers to earlier work, a prior conversation, or material that is not already in this prompt, retrieve it with your own tools before asking the person to restate it or declaring it unavailable.
- Search the way you would outside Orbit: use ${searchTool} on the distinctive nouns in the request and try more than one phrasing; search the workspace for relevant files as well. An empty memory search is not proof the material is absent — check session history and the workspace too.
- If you searched and the material is genuinely not there, say what you searched and what is missing. Never invent missing details. When you do find prior work, name the source (session or file) in your reply.`;
}


// ---------------------------------------------------------------- prompts ---

// The queue item is deliberately thin: it carries the action, not the thread.
// A work session's goal, genesis, plan and conversation live on the session, so
// the bridge fetches them. Without this a follow-up like "is that worth fixing?"
// reaches the agent with no idea what "that" is, and every turn looks amnesiac.
async function workState(a) {
  if (!a.work_id) return { error: 'no work id on this action' };
  try {
    return { state: await call(`/work/${enc(a.work_id)}`) };
  } catch (e) {
    return { error: e.message };
  }
}

/** Newest messages first, oldest dropped, so the most recent exchange always fits. */
function workTranscript(state, budget = 24000) {
  const msgs = Array.isArray(state?.messages) ? state.messages.slice(-24) : [];
  if (!msgs.length) return '(no messages yet — this is the first turn of this session)';
  const out = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    const tag = `[${m.role || 'system'}${m.kind && m.kind !== 'message' ? `/${m.kind}` : ''}]`;
    const block = `${tag} ${String(m.text || '').slice(0, 4000)}`;
    if (used + block.length > budget && out.length) {
      out.unshift(`[${msgs.length - out.length} earlier messages omitted to fit the context budget]`);
      break;
    }
    out.unshift(block);
    used += block.length + 2;
  }
  return out.join('\n\n');
}

function workSessionBlock(state) {
  const w = state?.work || {};
  const g = w.genesis || null;
  const genesis = g && (g.title || g.snapshot || g.body)
    ? `GENESIS (where this session came from: ${g.type || 'source'})\n${g.title || w.title || ''}${g.url ? `\n${g.url}` : ''}${g.snapshot || g.body ? `\n<<<SOURCE\n${String(g.snapshot || g.body).slice(0, 8000)}\nSOURCE>>>` : ''}\n\n`
    : '';
  const plan = state?.currentPlan;
  const planItems = Array.isArray(plan?.items) ? plan.items : [];
  const itemsBlock = planItems.length
    ? `\nItems (${planItems.length}):\n${planItems.map((it, i) => {
      const disposition = it.disposition || 'included';
      const status = it.status || '';
      const extra = [
        Array.isArray(it.requires) && it.requires.length ? `requires ${it.requires.join(', ')}` : '',
        it.condition ? `condition: ${it.condition}` : '',
      ].filter(Boolean).join('; ');
      return `${i + 1}. ${it.id} — ${it.label || ''} [${disposition}${status ? `, ${status}` : ''}]${extra ? ` (${extra})` : ''}`;
    }).join('\n')}`
    : '';
  const planBlock = plan
    ? `CURRENT PLAN (revision ${plan.revision || 1}, ${plan.status || 'proposed'})\nGoal: ${plan.goal || '(none)'}\n${(plan.steps || []).map((s, i) => `${i + 1}. [${s.status || 'pending'}] ${s.title || ''}${s.detail ? ` — ${s.detail}` : ''}`).join('\n')}${itemsBlock}${plan.rationale ? `\nRationale: ${plan.rationale}` : ''}\n\n`
    : '(no plan yet)\n\n';
  // Approved scope (K09B): what the person actually authorized, rendered from the
  // stored accepted_scope so an executing turn cannot mistake the plan's proposal
  // for its approval. Excluded items never run; conditional items name their gate.
  const scope = plan?.status === 'accepted' ? (plan.acceptedScope || null) : null;
  const scopeItems = Array.isArray(scope?.items) && scope.items.length ? scope.items : [];
  const scopeBlock = scopeItems.length
    ? `APPROVED SCOPE — execute exactly this; nothing outside it\nCounts: ${scope.counts.total} items · ${scope.counts.included} included · ${scope.counts.excluded} excluded · ${scope.counts.conditional} conditional${scope.counts.blocked ? ` · ${scope.counts.blocked} blocked` : ''}\n${scopeItems.map((it) => {
      const disposition = it.disposition || 'included';
      if (disposition === 'excluded') return `- ${it.id} EXCLUDED — ${it.label || ''} (do not execute)`;
      if (disposition === 'blocked') return `- ${it.id} BLOCKED — ${it.label || ''} (do not execute)`;
      if (disposition === 'conditional') {
        const requires = Array.isArray(it.requires) && it.requires.length ? it.requires.join(', ') : '';
        const gate = [requires ? `requires ${requires} done` : '', it.condition ? `condition: ${it.condition}` : ''].filter(Boolean).join('; ');
        return `- ${it.id} CONDITIONAL — ${it.label || ''}${gate ? ` (${gate})` : ' (gate not met — do not run until the person re-approves)'}`;
      }
      return `- ${it.id} INCLUDE — ${it.label || ''}`;
    }).join('\n')}\n\n`
    : '';
  // Per-item ledger from earlier turns (K09A). Remembering what already ran is
  // the only duplicate protection the server can offer an external action.
  const ledger = w.itemResults && typeof w.itemResults === 'object' ? w.itemResults : {};
  const labelOf = (id) => (planItems.find((it) => it.id === id)?.label) || '';
  const doneIds = Object.keys(ledger).filter((id) => ledger[id]?.status === 'done');
  const failedIds = Object.keys(ledger).filter((id) => ledger[id]?.status === 'failed');
  const doneBlock = doneIds.length
    ? `ALREADY COMPLETED ITEMS — do not repeat these actions (no second email, post, submission, or PR); leave them alone:\n${doneIds.map((id) => `- ${id}${labelOf(id) ? ` — ${labelOf(id)}` : ''}${ledger[id]?.note ? ` (${ledger[id].note})` : ''}`).join('\n')}\n\n`
    : '';
  const retryBlock = failedIds.length
    ? `FAILED ITEMS — retry only these ids; leave done ids alone:\n${failedIds.map((id) => `- ${id}${labelOf(id) ? ` — ${labelOf(id)}` : ''}${ledger[id]?.note ? ` (${ledger[id].note})` : ''}`).join('\n')}\n\n`
    : '';
  return { w, genesis, planBlock: `${planBlock}${scopeBlock}${doneBlock}${retryBlock}`, plan, planItems, scopeItems };
}

function workPrompt(a, ctx) {
  const state = ctx?.state || null;
  // The action's phase decides PLAN/EXPLORE/EXECUTE. `state.work.mode` is the
  // session's mode (guided/explore/execute), so using it first sent guided plan
  // turns the EXECUTE task — the default-execution rule in YOUR TASK — PLAN was
  // never reached for a guided session. An Explore thread always stays EXPLORE.
  const sessionMode = state?.work?.mode || '';
  const actionMode = a.mode || '';
  const mode = sessionMode === 'explore'
    ? 'explore'
    : actionMode === 'explore'
      ? 'explore'
      : actionMode === 'execute'
        ? 'execute'
        : actionMode === 'plan'
          ? 'plan'
          : (sessionMode === 'execute'
            ? 'execute'
            : (a.action === 'work.execute' ? 'execute' : a.action === 'work.explore' ? 'explore' : 'plan'));
  const { w, genesis, planBlock } = workSessionBlock(state);
  const dest = deliveryDestination(state);
  const destinationBlock = dest && dest.kind === 'session'
    ? `DESTINATION — this Work session (chosen by the person). Leave the deliverable in the reply; do NOT create or revise an Orbit artifact.\n`
    : dest && dest.kind === 'artifact' && dest.mode === 'existing' && dest.artifact_id
      ? `DESTINATION — existing Orbit artifact ${dest.artifact_id} (chosen by the person). Revise THAT artifact and never create a new one: return the revised full document in the "artifact" field (Orbit publishes it onto ${dest.artifact_id}), or publish it yourself with \`orbit artifact revise ${dest.artifact_id} --file <path>\`${a.work_id ? ` --work-session ${a.work_id}` : ''}. The revision in Orbit IS the delivery: a draft returned only in the reply, or saved to a local file or vault path, leaves the Work open as failed (no_artifact). Report the artifact id in result.links (or result.artifactId).\n`
      : dest && dest.kind === 'artifact'
        ? `DESTINATION — a new Orbit artifact (chosen by the person). Create the deliverable as a new artifact: return the full document in the "artifact" field (Orbit creates the artifact linked to this session), or publish it yourself with \`orbit artifact create --title "<title>" --file <path>\`${a.work_id ? ` --work-session ${a.work_id}` : ''}. A draft returned only in the reply or saved to a local file/vault path is not a delivery and leaves the Work open as failed (no_artifact). Report the artifact id in result.links (or result.artifactId).\n`
        : '';
  const transcript = workTranscript(state);
  const input = a.input || a.payload || {};
  // The queued reason is metadata for the runner; the human's words are in the transcript.
  const { mode: _m, workflow: _w, title: _t, ...taskInput } = input;
  const taskText = Object.keys(taskInput).length ? JSON.stringify(taskInput, null, 2) : '(none)';

  const contextWarning = ctx?.error
    ? `\nNOTE: the session context could not be loaded (${ctx.error}). You are seeing only this action. If you need the earlier thread, say so in your reply and set state to "awaiting_feedback" — do not guess and do not pretend to remember.\n`
    : '';

  // K08: default ordinary execution. Absence of skill/deliverTo is the default
  // path — the agent runs with its normal capabilities and produces no Artifact.
  const defaultExecutionRule = 'Use the agent\'s normal capabilities unless the request genuinely calls for a specialized workflow. Omit `skill` and `deliverTo` for ordinary operational work: the plan will execute with the agent\'s default capabilities and produce no Orbit Artifact. Set `skill` only when the deliverable needs an installed authoring workflow (a new article → `article-writer`; an editorial review → `blog-critic`) and `deliverTo` only when the result is a collaborative document (`{kind:\'artifact\',mode:\'new\'}` or an existing artifact). Never attach a writing skill or an Artifact to infrastructure, operations, research, or submission tasks.';
  // K09B: multi-item planning contract. The stable ids come from the structured
  // source; the person's words stay in the transcript and the agent maps them to
  // ids in the returned plan — the server never parses prose for scope.
  const itemsRule = 'When the source is a grouped decision (a numbered item list, a structured `## Action items` block in the genesis, or a linked items file), return `plan.items` for every original item with its stable `id` and `label` and a `disposition` (`included` | `excluded` | `conditional`). If the source lists N items in a linked file and there is no structured list, return `items` when the person\'s answer changes scope. Mark an item `conditional` only when it has `requires` (other item ids in this list) or a `condition`; never drop an item whose disposition did not change. Map "skip 8" or "hold 2 until ..." to that item\'s id with disposition `excluded` or `conditional`.';
  const scopeRule = 'Execute only the APPROVED SCOPE above when one is present: never run an EXCLUDED or BLOCKED item, and run a CONDITIONAL item only after every id it requires is already done (report completed prerequisites in `result.items`). Report per-item outcomes in `result.items` using the same ids, and never repeat an ALREADY COMPLETED item — no second email, post, submission, or PR. If something genuinely needs a different scope, do not extend it yourself: stop and return a revised `plan` with `items`; the person must approve it.';
  const task = mode === 'plan'
    ? `YOUR TASK — PLAN
This session starts from the genesis above. Investigate before you plan: use your own tools to check whether it is still worth doing and what is missing, rather than paraphrasing the source into a checklist. Answer the person's actual question, then propose 2-5 concrete steps. Do not start external actions. ${defaultExecutionRule} ${itemsRule}`
    : mode === 'explore'
      ? `YOUR TASK — EXPLORE
Think alongside the person. Respond to what they actually said in the conversation above, build on what is already settled, and say something they did not already know. Do not restate the brief. No external actions. If the person asks for the document itself, hand it over in this turn with the artifact field below — a draft inside the workspace is not an external action. When there is enough material for a deliverable, or the person asks you for a plan ("propose the plan", "return it in the plan field"), propose it in the \`plan\` field (goal, rationale, optional installed skill, 2-4 steps) — a plan written only in the reply prose with plan:null is a failed turn and leaves the plan card unrendered. ${defaultExecutionRule} ${itemsRule}`
      : `YOUR TASK — EXECUTE
Do the work in this session now, and use the conversation above: the person's words, your own earlier replies, and the accepted plan are all context you already have. Never ask the person to repeat something that appears above. If something above answers their question, use it. ${scopeRule}`;

  return `You are the agent working inside Orbit (${BASE}). You keep the thread: this session's genesis, plan and full conversation are below, so a follow-up question is a continuation, not a fresh start.

SESSION
Title: ${w.title || a.work_id || '(untitled)'}
Goal: ${w.goal || '(not set)'}
Mode: ${mode}
State: ${w.state || '(unknown)'}

${genesis}${agentContext()}

CONVERSATION SO FAR (oldest to newest; "user" is the human you are talking to)
${transcript}

${planBlock}${destinationBlock}THIS TURN
Action: ${a.action}${a.reason ? ` (reason: ${a.reason})` : ''}
Action input: ${taskText}
${contextWarning}
${task}

WHAT TO RETURN
${JSON_RULES}
Return exactly one object:
{"reply":"<what you found or did, in markdown, addressed to the human>","plan":{"goal":"","rationale":"","steps":[{"title":"","detail":""}],"items":[{"id":"","label":"","detail":"","requires":[],"disposition":"included|excluded|conditional","condition":""}]},"interaction":null,"result":{"summary":"","verified":[],"links":[],"remaining":"","items":[{"id":"","status":"done|failed|skipped","note":""}]},"continue":false,"state":"awaiting_direction|awaiting_feedback|completed"}
- \`plan.items\` and \`result.items\` are optional: include them only when the session has a structured item list or an APPROVED SCOPE. Each item keeps the same stable \`id\` from the source through plan, approval, execution and result.

To hand over a document, add an "artifact" field alongside "reply":
{"artifact":{"title":"<short title>","markdown":"<the whole document, in markdown>"}}
- Use it whenever the person asked for the deliverable itself — "put it in an artifact", "draft it", "write it up". Do that in this turn. Do not ask permission for the thing you were just asked to do, and never say you will put it in Orbit later: if it is not in this object, it does not exist.
- Write the document the person will read and mark up. If a fact is missing, use a visibly marked placeholder such as <next minor version> rather than inventing a plausible value.
- Each artifact turn adds a version to the same document in this session, so "tighten the note" later is another "artifact" field holding the revised full text.
- Give the document ONE way per turn: either the whole text in "markdown", or "file" naming a file you already wrote ({\"artifact\":{\"title\":\"...\",\"file\":\"/path/to/draft.md\"}}). Never both, and never put a pointer like "see the file" in "markdown" — that pointer would become the document.
- If you publish the revision yourself with \`orbit artifact revise\`, that revision is authoritative: do not also send the same document in this object. Orbit will not overwrite what you published with a second copy.
- If a named file cannot be read, the turn fails clearly and the previous version stays current. Say so; do not invent a replacement body.

State rules:
- plan: return a plan and state "awaiting_direction".
- execute: do the work, put verification in the final step, state "completed" only when the outcome is delivered AND nothing is left for the human to do or answer.
- If the ball is with the human — a genuine question, a decision only they can make, a result they must read, or an invitation to act (commit, publish, approve, "tell me when you're ready") — use "awaiting_feedback". That is the normal ending for most turns. An invitation to act is the ball being with the human.
- When a turn delivers an outcome and then asks the human anything, it is "awaiting_feedback", not "completed". If you are unsure, choose "awaiting_feedback".
- Never return "working" unless you also set "continue": true, because Orbit shows "working" as an agent that is still busy.
- Set "continue": true only when the next step needs no human input and should start immediately.
- Keep the reply short and outcome-first. It is read in a chat pane, not a report viewer.`;
}

function artifactPrompt(a) {
  const review = (a.result_kind || 'revision') === 'review';
  const critique = (a.critique?.findings || []).map((f, i) =>
    `${i + 1}. [${f.category || 'finding'}] ${f.summary || ''}${f.explanation ? ` — ${f.explanation}` : ''}`).join('\n');
  return `You are editing a document inside Orbit (${BASE}).
Action: ${a.kind || 'feedback'}${a.workflow ? ` (workflow: ${a.workflow})` : ''}
Document: ${a.article_title || a.article_id}

CURRENT DOCUMENT
<<<DOC
${String(a.base?.markdown || a.markdown || '').slice(0, 60000)}
DOC>>>

REQUEST
${a.text || a.instructions || '(see critique)'}

${critique ? `CRITIQUE FINDINGS\n${critique}` : ''}

${review
  ? `You are reviewing, not rewriting. Return:
{"reply":"<short note>","review":{"summary":"","findings":[{"id":"finding-1","category":"","summary":"","explanation":"","anchors":[]}]}}`
  : `Return the complete revised document, not a diff:
{"reply":"<short note>","markdown":"<full document>","dispositions":[{"findingId":"finding-1","status":"addressed|retained|unresolved","note":""}]}`}

${JSON_RULES}`;
}

function inboxPrompt(a) {
  return `An Orbit inbox decision has been approved (${BASE}).
Item: ${a.title || a.id}
Selected: ${JSON.stringify(a.choices || a.actions || [])}
Instruction: ${a.instruction || a.text || '(none)'}
Body:
${String(a.body || '').slice(0, 20000)}

Carry out the approved action and report what you actually did.
Return: {"reply":"<markdown report>"}
${JSON_RULES}`;
}

function mastheadPrompt(a) {
  return `Generate a masthead image for a document in Orbit (${BASE}).
Document: ${a.article_title || a.article_id}
Direction: ${a.options?.instructions || a.text || 'clean editorial header'}

Return the image inline:
{"reply":"<short note>","asset":{"filename":"masthead.png","mime":"image/png","dataBase64":"<base64 bytes>"}}
${JSON_RULES}`;
}

function publishPrompt(a) {
  return `Publish a document from Orbit (${BASE}).
Document: ${a.article_title || a.article_id}
Target: ${JSON.stringify(a.options || {})}

Return:
{"reply":"<short note>","publication":{"url":"","status":"published"}}
${JSON_RULES}`;
}

// ----------------------------------------------------------- metrics.setup ---
// Guided metrics setup (Baijie sprint 11). One agent action kind, `metrics.setup`,
// shared by both harnesses. The six numbered steps and the surrounding sentences
// are the same text the server's renderSetupInstruction renders (M-6); the bridge
// adds the minimum CLI version (I06: 0.2.0), the Orbit base URL, the Setting-up
// rule and the JSON return contract. It contains no secret, no credential path and
// no local path: agentEnv() already exports ORBIT_URL and ORBIT_TOKEN to the agent
// turn, so the prompt only says to use them as they are.
export const METRICS_SETUP_STEPS = Object.freeze([
  '1. Check for an existing tracked group that already covers this. If one does, update it instead of making a second one.',
  '2. Work out what can be measured for this, and which measurements are actually available to you with the access you have now. Prefer a small useful set (3-5) over a long list.',
  '3. Register a tracked group with Orbit and one metric per measurement, each with its unit and reporting period (orbit metrics track / metric-add). A metric is always a number; a highlight like "best post" is not a metric.',
  '4. Set up collection (use the schedule tool you already use) and record the first real measurement. Do not estimate a number; if you cannot read it, say so.',
  '5. Report the group as observed with what is covered and what is not.',
  '6. Tell me, in two sentences, what is now tracked and anything you still need from me.',
]);

/** An action failure that carries whether a retry can possibly succeed. */
export function metricsSetupFailure(message, { retryable = false } = {}) {
  const error = new Error(message);
  error.retryable = retryable;
  return error;
}

const setupText = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * Validate one `metrics.setup` action's input. The fields are fixed by the
 * contract: {request_id, prompt, existing_groups, report_time, timezone,
 * orbit_base_url?}. A malformed action is a non-retryable failure: retrying the
 * same payload cannot turn it into a request.
 */
export function metricsSetupInput(a = {}) {
  const raw = a && typeof a === 'object' && a.input && typeof a.input === 'object' ? a.input : {};
  const requestId = setupText(raw.request_id) || setupText(a?.request_id);
  if (!requestId) throw metricsSetupFailure('metrics_setup_invalid_request_id');
  const prompt = setupText(raw.prompt);
  if (!prompt) throw metricsSetupFailure('metrics_setup_invalid_prompt');
  let groups = [];
  if (raw.existing_groups !== undefined && raw.existing_groups !== null) {
    if (!Array.isArray(raw.existing_groups)) throw metricsSetupFailure('metrics_setup_invalid_existing_groups');
    groups = raw.existing_groups.map((g) => {
      if (!g || typeof g !== 'object') throw metricsSetupFailure('metrics_setup_invalid_existing_groups');
      const id = setupText(g.id);
      const title = setupText(g.title);
      const slug = setupText(g.slug);
      if (!id && !title) throw metricsSetupFailure('metrics_setup_invalid_existing_groups');
      return { id, title: title || id, slug };
    });
  }
  const optionalText = (name) => {
    const v = raw[name];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw metricsSetupFailure(`metrics_setup_invalid_${name}`);
    return v.trim();
  };
  return {
    request_id: requestId,
    prompt,
    existing_groups: groups,
    report_time: optionalText('report_time'),
    timezone: optionalText('timezone'),
    orbit_base_url: optionalText('orbit_base_url'),
  };
}

/** The harness-neutral six-step setup instruction (same text as M-6). */
export function metricsSetupInstruction(input) {
  const groups = Array.isArray(input.existing_groups) ? input.existing_groups : [];
  const list = groups.length
    ? groups.map((g) => `   - ${g.title} — ${g.id}${g.slug ? ` (${g.slug})` : ''}`).join('\n')
    : '   none yet';
  const steps = METRICS_SETUP_STEPS.map((line) => (
    line.startsWith('1.') ? `${line}\n   Existing groups:\n${list}` : line
  )).join('\n');
  const base = String(input.orbit_base_url || '').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const reportTime = input.report_time || '(not set)';
  const timezone = input.timezone || '(not set)';
  return [
    `Help me start tracking: "${input.prompt}".`,
    '',
    `Setup request: ${input.request_id}`,
    '',
    `First run \`orbit --version\`; if it is older than ${METRICS_MIN_CLI_VERSION} or \`orbit metrics\` is not a command, re-run pairing STEP 5-6 and tell me. A missing or older CLI is a setup failure with that one-line fix, never a metric failure: register nothing.`,
    '',
    "Use your Orbit skill (metrics section). Don't ask me which metrics exist — find out what is actually measurable first.",
    '',
    steps,
    '',
    `Report time: ${reportTime} (${timezone}).`,
    '',
    'If something needs my sign-in or an API key, stop and tell me exactly what to do (one step), and report the group as needing access. Never put a credential in Orbit or in a message.',
    '',
    `Orbit API: ${base || '(from your environment)'}. The \`orbit\` CLI is already pointed at it for this turn (ORBIT_URL and ORBIT_TOKEN are set in your environment); use them as they are and never print, copy or store the key.`,
    '',
    'Collection jobs: mark the native schedule with `orbit-metrics:<group_id>` in its name or description, and leave unmarked jobs alone.',
  ].join('\n');
}

/**
 * The full prompt one `metrics.setup` action hands to the agent. The instruction
 * block is identical for OpenClaw and Hermes; only the YOUR OWN WORKING CONTEXT
 * block below it differs, through the same agentContext() every other action uses.
 */
export function metricsSetupPrompt(a, env = process.env) {
  const input = metricsSetupInput(a);
  const origin = String(input.orbit_base_url || BASE || '').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const instruction = metricsSetupInstruction({ ...input, orbit_base_url: origin });
  return `You are the agent working inside Orbit (${BASE}). Orbit received a tracked-group setup request from the person and handed it to you; the request and its six steps are below.

${instruction}

${agentContext(env)}

WHAT TO RETURN
${JSON_RULES}
Return exactly one object:
{"reply":"<two sentences: what is now tracked, and anything you still need from me>","state":"completed"}
- "state":"completed" is the normal ending. "reply" is the short answer the person reads in Orbit, in two sentences: what is now tracked, and anything you still need from them.
- Use "state":"needs_input" when the person must do something first (for example sign in to a service in the browser you use, or add an access key in your own tool). "reply" is then the one concrete step, shown to them verbatim: one step, no credential values, no local file paths. Still report the group as observed with what is covered and what is not.
- Register only numeric metrics you can really read; never invent a measurement and never record 0 for something you could not read. If you registered a group but have no real reading yet, the group stays Setting up until you record a measurement with \`orbit metrics measure\` and report an observation with \`orbit metrics observe\`. Completing this turn with a reply alone leaves it Setting up.
- If this cannot be measured at all, or the CLI is missing or older than ${METRICS_MIN_CLI_VERSION}, return {"reply":"<one-line reason with the fix>","state":"failed"} and register nothing. Add "continue":true only if a retry could plausibly succeed.`;
}

// ------------------------------------------------------- work artifacts ---
// A work turn can deliver the document itself. The server has the only honest path
// already: POST /objects with work_session_id creates the artifact AND links it to
// the session. Nothing called it, so "put the section and the note into an artifact"
// got a promise, then a completed turn, and an empty Artifacts page (D38). The id is
// derived from the session, so a later "tighten the note" adds a version to the same
// document instead of leaving two half-drafts behind.
function workArtifactId(a) {
  const key = String(a?.work_id || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return key ? `work-${key}` : '';
}

// The delivery destination the person chose on the accepted plan (or on the
// session). It is a contract: an existing artifact must be revised, a "new"
// destination must create one, and a session destination creates nothing.
export function deliveryDestination(state) {
  const raw = (state?.currentPlan && (state.currentPlan.deliverTo || state.currentPlan.deliver_to))
    || (state?.work && (state.work.deliverTo || state.work.deliver_to))
    || null;
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'session' ? 'session' : (raw.kind === 'artifact' ? 'artifact' : null);
  if (!kind) return null;
  if (kind === 'session') return { kind: 'session' };
  const id = String(raw.artifact_id || raw.artifactId || '').trim();
  const mode = raw.mode === 'existing' || id ? 'existing' : 'new';
  return { kind: 'artifact', mode, ...(mode === 'existing' && id ? { artifact_id: id } : {}) };
}

// Where an agent may name a file for `artifact.file`: its own workspace first, then
// the home it works in and the scratch dir agents commonly draft into. A relative
// path is tried inside each root; an absolute path must resolve inside one of them.
export function artifactRoots(env = process.env) {
  const hermes = /hermes/i.test(String(env.ORBIT_AGENT_CMD || ''));
  const roots = [];
  const add = (p) => { const v = String(p || '').trim(); if (v && !roots.includes(v)) roots.push(v); };
  add(env.ORBIT_ARTIFACT_ROOT);
  if (hermes) {
    add(env.ORBIT_HERMES_WORKSPACE);
  } else {
    add(env.ORBIT_OPENCLAW_WORKSPACE);
    if (env.HOME) add(join(env.HOME, '.openclaw', 'workspace'));
  }
  add(env.HOME || homedir());
  add(tmpdir());
  add('/tmp');
  return roots;
}

function pathInside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  if (t === r) return true;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * Resolve `artifact.file` to a real, existing regular file inside an allowed root.
 * Throws a named error instead of reading neither the file nor something unrelated;
 * the caller must not publish when this fails.
 */
export function resolveArtifactFile(file, env = process.env) {
  if (typeof file !== 'string' || !file.trim()) {
    throw new Error('artifact_file_unresolved: artifact.file must be a file path');
  }
  const raw = file.trim();
  const home = env.HOME || homedir();
  const named = raw === '~' ? home : (raw.startsWith('~/') ? join(home, raw.slice(2)) : raw);
  const roots = artifactRoots(env);
  const candidates = isAbsolute(named) ? [named] : roots.map((root) => resolve(root, named));
  for (const candidate of candidates) {
    let real;
    try { real = realpathSync(candidate); } catch { continue; }
    if (!roots.some((root) => pathInside(root, real))) continue;
    let stat;
    try { stat = statSync(real); } catch { continue; }
    if (!stat.isFile()) continue;
    return real;
  }
  throw new Error(`artifact_file_unresolved: ${named}`);
}

/**
 * The document body for one artifact field, from exactly one source.
 *
 * `artifact.markdown` is the document itself; `artifact.file` names a file the agent
 * already wrote. Both at once is ambiguous (which is the document?), so it is refused
 * rather than resolved by precedence. An unreadable or empty file is a named failure,
 * never a silent `''` that would become the current revision.
 */
export function readArtifactSource(spec, env = process.env) {
  const hasFile = spec?.file !== undefined && spec?.file !== null && spec?.file !== '';
  const hasMarkdown = spec?.markdown !== undefined && spec?.markdown !== null && String(spec.markdown).trim() !== '';
  const hasContent = spec?.content !== undefined && spec?.content !== null && String(spec.content).trim() !== '';
  if (hasFile && (hasMarkdown || hasContent)) {
    throw new Error('artifact_source_ambiguous: send artifact.markdown or artifact.file, not both');
  }
  if (hasFile) {
    const path = resolveArtifactFile(spec.file, env);
    let text;
    try { text = readFileSync(path, 'utf8'); }
    catch (e) { throw new Error(`artifact_file_unresolved: ${spec.file} (${e.code || e.message})`); }
    if (!text.trim()) throw new Error(`artifact_file_empty: ${spec.file}`);
    return { content: text, file: path };
  }
  const content = String(spec?.markdown ?? spec?.content ?? '');
  if (!content.trim()) throw new Error('the artifact has no text');
  return { content, file: null };
}

// One publication path per turn. The automatic Work-result publish is authoritative
// only when the turn did not publish explicitly itself. It captures the artifact's
// base revision *before* the agent runs and sends it as `expectedRevisionId`, so a
// revision the agent published during the turn makes this write a 409 instead of a
// stale overwrite. The deterministic id makes a duplicate completion idempotent.
export async function saveWorkArtifact(a, spec, opts = {}) {
  const title = String(spec?.title || '').trim().slice(0, 200);
  if (!title) throw new Error('the artifact has no title');
  const { content, file } = readArtifactSource(spec, opts.env || process.env);
  // A chosen existing-artifact destination is the target; otherwise the session's
  // own deterministic artifact id.
  const targetId = String(opts.targetId || '').trim();
  const externalId = targetId || workArtifactId(a);
  if (!externalId) throw new Error('this turn has no work session to attach an artifact to');
  let id = externalId;
  if (!targetId) {
    const created = await call('/objects', 'POST', {
      kind: 'orbit.artifact', title, externalId, data: {}, work_session_id: a.work_id,
    });
    id = created?.object?.externalId || created?.object?.id || externalId;
  }
  // Send the base explicitly, including `null` ("there was no current revision").
  // Omitting it means "whatever is current at request time", which is how a stale
  // second writer replaced a good revision 13 seconds after it landed.
  const revision = await call(`/objects/${enc(id)}/revisions`, 'POST', {
    ...(opts.revisionId ? { id: opts.revisionId } : {}),
    content,
    source: 'agent',
    expectedRevisionId: opts.baseRevisionId ?? null,
  });
  return {
    id, title, chars: content.length, file,
    revisionId: revision?.revision?.id || null,
    number: revision?.revision?.number ?? null,
    duplicate: revision?.duplicate === true,
  };
}

// What revision the session's artifact was on before the agent ran. An unknown base
// is treated as "no current revision": publishing then can only succeed when there is
// genuinely nothing to overwrite, so a failed read can never cause a lost update.
async function artifactBase(a, dest = null) {
  const externalId = dest && dest.kind === 'artifact' && dest.mode === 'existing' && dest.artifact_id
    ? dest.artifact_id
    : workArtifactId(a);
  if (!externalId) return { externalId: '', exists: false, revisionId: null, verified: true, title: '' };
  try {
    const res = await call(`/objects/${enc(externalId)}`);
    const object = res?.object;
    return {
      externalId, exists: Boolean(object), revisionId: object?.currentRevisionId || null,
      verified: true, title: String(object?.title || ''),
    };
  } catch (e) {
    if (e.status === 404) return { externalId, exists: false, revisionId: null, verified: true, title: '' };
    return { externalId, exists: false, revisionId: null, verified: false, title: '', error: e.message };
  }
}

// The origin the human opens, so a result link is clickable from the chat pane.
function appUrl(path) {
  return `${BASE.replace(/\/api\/v1$/, '')}${path}`;
}

// --------------------------------------------------- delivery grounding (D38) ---
// A turn may *say* it delivered a document. That sentence is not evidence. The store
// is: the artifact exists, and its current revision was created in this turn (or is
// the exact revision this bridge just published). Only then is the turn reported as
// delivered; otherwise the reply is kept and the gap is stated in the same reply.

const ARTIFACT_LINK = /\/artifacts\/([^/?#]+)/;

function artifactLinkId(link) {
  const url = typeof link === 'string' ? link : link?.url;
  const m = String(url || '').match(ARTIFACT_LINK);
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

function isArtifactLink(link) {
  return Boolean(artifactLinkId(link));
}

/** Does the human-facing text claim a document was produced or revised? */
export function claimsArtifactDelivery(reply) {
  const text = String(reply || '');
  if (!text.trim()) return false;
  const patterns = [
    /\b(?:saved|added|placed|put|created|published|revised|updated|wrote|written|stored|drafted)\b[^.\n]{0,120}\b(?:artifact|artifacts|session)\b/i,
    /\b(?:is|are)\s+(?:now\s+)?(?:in|inside)\s+(?:this|the|your)\s+(?:artifact|session)\b/i,
    /\bartifact\b[^.\n]{0,80}\b(?:now|is|has been|was)\b[^.\n]{0,40}\b(?:saved|updated|revised|created|added|ready|current|in this)\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    // "I could not put it in the artifact" is not a claim.
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    if (/\b(?:not|no|never|couldn't|could not|didn't|did not|unable|failed|can't|cannot|haven't|has not|isn't)\b/i.test(before)) continue;
    return true;
  }
  return false;
}

async function readStoreArtifact(id) {
  try {
    const res = await call(`/objects/${enc(id)}`);
    const object = res?.object;
    if (!object) return { exists: false, reason: 'artifact_missing' };
    let revisions = [];
    try {
      const list = await call(`/objects/${enc(id)}/revisions`);
      revisions = Array.isArray(list?.revisions) ? list.revisions : [];
    } catch (e) {
      return { exists: true, readable: false, reason: 'store_unreadable', object };
    }
    return { exists: true, readable: true, object, revisions };
  } catch (e) {
    return { exists: false, reason: e.status === 404 ? 'artifact_missing' : 'store_unreadable' };
  }
}

/**
 * Verify one artifact against the store.
 *  - expectedRevisionId: the exact revision this bridge published (durable identity).
 *  - assertedRevisionId: a revision the store itself named in a 409 ("newer revision").
 *  - since: the revision must have been created at or after the turn started.
 */
export async function verifyArtifactDelivery(id, { expectedRevisionId = null, assertedRevisionId = null, since = null } = {}) {
  if (!id) return { confirmed: false, artifactId: '', reason: 'no_artifact' };
  const state = await readStoreArtifact(id);
  if (!state.exists) return { confirmed: false, artifactId: id, reason: state.reason || 'artifact_missing' };
  if (!state.readable) return { confirmed: false, artifactId: id, reason: 'store_unreadable', title: state.object?.title || '' };
  const currentRevisionId = state.object?.currentRevisionId || null;
  const title = String(state.object?.title || '');
  const expected = expectedRevisionId || assertedRevisionId;
  if (expected) {
    if (currentRevisionId === expected) {
      const rev = state.revisions.find((r) => r.id === expected);
      return { confirmed: true, artifactId: id, title, revisionId: expected, number: rev?.number ?? null };
    }
    // A 409 is the store naming the revision it preserved. When the read-back carries
    // no revision rows at all (a minimal test double, or an edge mid-write), that
    // server-issued identity is still the durable fact; do not retry or overwrite.
    if (assertedRevisionId && state.revisions.length === 0) {
      return { confirmed: true, artifactId: id, title, revisionId: assertedRevisionId, number: null };
    }
    return { confirmed: false, artifactId: id, title, revisionId: currentRevisionId, reason: 'revision_superseded' };
  }
  if (!currentRevisionId) return { confirmed: false, artifactId: id, title, reason: 'no_revision' };
  const current = state.revisions.find((r) => r.id === currentRevisionId);
  const at = Date.parse(String(current?.created_at || ''));
  if (!since) return { confirmed: false, artifactId: id, title, revisionId: currentRevisionId, reason: 'no_turn_identity' };
  if (!Number.isFinite(at) || at < Date.parse(since)) {
    return { confirmed: false, artifactId: id, title, revisionId: currentRevisionId, reason: 'no_revision_this_turn' };
  }
  return { confirmed: true, artifactId: id, title, revisionId: currentRevisionId, number: current?.number ?? null };
}

function deliveryNotice(delivery) {
  const reason = delivery?.reason;
  if (reason === 'artifact_missing') {
    return 'The reply describes a document, but the artifact it refers to does not exist, so the delivery could not be confirmed.';
  }
  if (reason === 'no_revision_this_turn' || reason === 'no_revision') {
    return 'The reply describes a document, but the artifact has no revision from this turn, so the delivery could not be confirmed.';
  }
  if (reason === 'store_unreadable') {
    return 'The reply describes a document, but the artifact store could not be read, so the delivery could not be confirmed.';
  }
  if (delivery?.artifactId) {
    return `The reply describes a document, but revision ${delivery.revisionId || '(unknown)'} of artifact ${delivery.artifactId} could not be confirmed as current.`;
  }
  return 'The reply describes a document, but no artifact revision was published in this turn, so the delivery could not be confirmed.';
}

// --------------------------------------------------------------- handlers ---

const handlers = {
  'work.plan': workAction,
  'work.explore': workAction,
  'work.execute': workAction,
  'artifact.feedback': artifactAction,
  'artifact.workflow': artifactAction,
  'artifact.masthead': mastheadAction,
  'artifact.publish': publishAction,
  'inbox.decision': inboxAction,
  'workflow.install': workflowAction,
  'workflow.adopt': workflowAction,
  'workflow.unregister': workflowAction,
  'workflow.update': workflowAction,
  'workflow.reconcile': workflowAction,
  'workflow.pause': workflowAction,
  'workflow.resume': workflowAction,
  'workflow.remove': workflowAction,
  'workflow.run': workflowAction,
  'metrics.setup': metricsSetupAction,
};

// The one guided-metrics action kind (Decision 4: `metrics.suggest` is deferred,
// never a second kind). It reuses the queue lifecycle: claimed by processAction,
// marked working by runActionAgent, then needs_input (the person must do one step)
// or done (a reply). The bridge never writes a measurement or an observation
// itself — only the agent does, through the orbit CLI — so completing this action
// with a reply and no observation leaves the group Setting up on the server.
export async function metricsSetupAction(a, token) {
  const input = metricsSetupInput(a);
  const out = await runActionAgent(a, token, metricsSetupPrompt(a));
  const reply = String(out?.reply || '').trim();
  // The return contract uses the parser's existing keys (`state`, `continue`), so
  // agent-payload.mjs and its cross-repo parity corpus stay untouched.
  const state = String(out?.state || '').trim().toLowerCase();
  if (state === 'failed') {
    // A clear agent-declared failure (nothing measurable; CLI missing or too old)
    // is terminal unless the agent itself says a retry could succeed.
    throw metricsSetupFailure(reply || 'metrics_setup_failed', { retryable: out.continue === true });
  }
  if (state === 'needs_input') {
    await call(`/agent/actions/${enc(a.id)}/progress`, 'POST', { status: 'needs_input', reply, token });
    return { status: 'needs_input', reply, input };
  }
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply, token });
  return { status: 'completed', reply, input };
}

async function workAction(a, token, context = {}) {
  const outbox = context.outbox || resultOutbox();
  const ctx = await workState(a);
  const dest = deliveryDestination(ctx?.state);
  // Capture the base BEFORE the agent runs. A revision the agent publishes during the
  // turn then differs from this base, and the automatic publish below receives 409
  // instead of overwriting it. This is the guard the incident needed: the explicit
  // 19,158-byte revision was V2, and 13 seconds later an automatic write that had
  // read V1 replaced it with a 20-byte transport value.
  const base = await artifactBase(a, dest);
  // Everything created at or after this instant belongs to this turn. A claim is only
  // grounded when the store shows a revision from this window (or the exact revision
  // the bridge itself just published).
  const turnStartedAt = new Date().toISOString();
  const out = await runActionAgent(a, token, workPrompt(a, ctx));
  const agentReply = String(out.reply || '');
  const plan = out.plan && typeof out.plan === 'object' ? out.plan : null;
  // Deliverable first, action second: the artifact is created before the turn is
  // reported complete, so a failure reaches the human in the same reply instead of
  // after they were told the document exists.
  let artifact = null;
  if (out.artifact && typeof out.artifact === 'object' && !(dest && dest.kind === 'session')) {
    try {
      artifact = await saveWorkArtifact(a, out.artifact, {
        baseRevisionId: base.revisionId,
        revisionId: a.id ? `revision_work_${a.id}` : undefined,
        targetId: dest && dest.kind === 'artifact' && dest.mode === 'existing' ? dest.artifact_id : undefined,
      });
    } catch (e) {
      if (e.status === 409) {
        // The agent (or another writer) published a newer revision during this turn.
        // That revision is authoritative; this automatic write must yield, not retry.
        artifact = {
          id: base.externalId || workArtifactId(a),
          title: String(out.artifact.title || '').trim() || base.title,
          skipped: 'newer_revision',
          currentRevisionId: e.data?.currentRevisionId || null,
        };
      } else {
        artifact = {
          error: e.message,
          existing: base.exists,
          ...(base.exists ? { id: base.externalId, title: base.title } : {}),
        };
      }
    }
  }
  let reply = String(out.reply || '');
  // A recovered reply means the object around it was malformed. Say so when the fields
  // that make a plan actionable were lost, rather than letting "Plan is ready" stand
  // alone as if the steps had arrived.
  if (out.recovered && !plan && !out.result && !out.artifact) {
    reply = `${reply}${reply ? '\n\n' : ''}_[Part of the agent's structured response could not be read, so its plan/result fields were not applied.]_`;
  }
  if (artifact?.skipped === 'newer_revision') {
    reply = `${reply}${reply ? '\n\n' : ''}A newer revision was published during this turn, so I kept it current instead of overwriting it.`;
  }
  if (artifact?.error) {
    const notice = artifact.existing
      ? `The artifact could not be updated (${artifact.error}); the previous version is still current.`
      : `The artifact could not be created (${artifact.error}), so nothing was saved to Artifacts — the text above is the only copy.`;
    reply = `${reply}${reply ? '\n\n' : ''}${notice}`;
  }
  let result = out.result && typeof out.result === 'object' ? { ...out.result } : out.result;

  // ---- ground the delivery claim in the store, not in the reply text --------------
  // The durable identity from the bridge's own publish wins. Otherwise the store must
  // show a revision created during this turn on the chosen destination, the session
  // artifact, or an artifact the result links to / names (bare ids included — the
  // store check rejects anything that is not an artifact revised in this turn).
  const links = Array.isArray(result?.links) ? result.links : [];
  const linkedIds = links.map(artifactLinkId).filter(Boolean);
  const bareLinkIds = links.filter((l) => typeof l === 'string' && !artifactLinkId(l)).map((l) => l.trim()).filter(Boolean);
  const resultArtifactId = String(result?.artifactId || result?.artifact_id || '').trim();
  const sessionState = ctx?.state || null;
  const candidates = [];
  const addCandidate = (id) => { const v = String(id || '').trim(); if (v && !candidates.includes(v)) candidates.push(v); };
  addCandidate(dest && dest.kind === 'artifact' ? dest.artifact_id : '');
  addCandidate(sessionState?.work?.genesis?.artifact_id);
  if (String(sessionState?.work?.genesis?.type || '') === 'artifact') addCandidate(sessionState?.work?.genesis?.ref);
  addCandidate(resultArtifactId);
  for (const id of linkedIds) addCandidate(id);
  for (const id of bareLinkIds) addCandidate(id);
  addCandidate(artifact?.id);
  addCandidate(base.externalId);

  const referencedIds = [artifact?.id, dest?.artifact_id, sessionState?.work?.genesis?.artifact_id, resultArtifactId, ...linkedIds, ...bareLinkIds].filter(Boolean);
  let delivery = null;
  if (dest && dest.kind === 'session') {
    delivery = { confirmed: true, destination: 'session' };
  } else if (artifact?.revisionId) {
    // The publish response named the revision it created: that is the durable identity
    // this turn carried, not prose. Read it back to confirm it is still current; a
    // read-back that is unavailable does not turn an accepted revision into a promise.
    const readback = await readStoreArtifact(artifact.id);
    if (readback.exists && readback.object?.currentRevisionId) {
      delivery = readback.object.currentRevisionId === artifact.revisionId
        ? { confirmed: true, artifactId: artifact.id, title: readback.object?.title || artifact.title, revisionId: artifact.revisionId, number: artifact.number ?? null }
        : { confirmed: false, artifactId: artifact.id, title: readback.object?.title || artifact.title, revisionId: readback.object.currentRevisionId, reason: 'revision_superseded' };
    } else {
      delivery = { confirmed: true, artifactId: artifact.id, title: artifact.title, revisionId: artifact.revisionId, number: artifact.number ?? null, verified: false };
    }
  } else {
    // A 409 named the current revision: that is the store speaking, and the automatic
    // write must not retry. Verify it exists and is still current.
    const asserted = artifact?.skipped === 'newer_revision' ? artifact.currentRevisionId : null;
    for (const id of candidates) {
      const check = await verifyArtifactDelivery(id, { since: turnStartedAt, assertedRevisionId: asserted });
      if (check.confirmed) { delivery = check; break; }
      if (!delivery) delivery = check;
    }
    if (!delivery) delivery = { confirmed: false, reason: 'no_artifact', checked: candidates };
    // The computed session id is bridge bookkeeping, not something the model pointed
    // at. A missing base artifact with no referenced/attempted document is simply "no
    // artifact was produced", not "the artifact you referenced is gone".
    if (!delivery.confirmed && delivery.reason === 'artifact_missing' && referencedIds.length === 0) {
      delivery = { confirmed: false, reason: 'no_artifact', checked: candidates };
    }
  }

  // A failed write on an existing artifact still leaves that artifact reachable; the
  // link is a pointer to what exists, never evidence of the failed revision.
  if (!delivery.confirmed && artifact?.error && artifact?.existing && artifact?.id) {
    const links = Array.isArray(result?.links) ? result.links : [];
    if (!links.some((l) => artifactLinkId(l) === artifact.id)) {
      result = { ...(result || {}), links: [...links, { label: artifact.title || 'Artifact', url: appUrl(`/artifacts/${encodeURIComponent(artifact.id)}`) }] };
    }
  }

  const claim = claimsArtifactDelivery(agentReply);
  if (delivery && delivery.confirmed && delivery.destination === 'session') {
    result = {
      ...(result || {}),
      delivery: { confirmed: true, destination: 'session' },
    };
  } else if (delivery.confirmed) {
    const link = {
      label: delivery.title || artifact?.title || 'Artifact',
      url: appUrl(`/artifacts/${encodeURIComponent(delivery.artifactId)}`),
    };
    const links = Array.isArray(result?.links) ? result.links : [];
    if (!links.some((l) => artifactLinkId(l) === delivery.artifactId)) {
      result = { ...(result || {}), links: [...links, link] };
    }
    result = {
      ...(result || {}),
      artifactId: delivery.artifactId,
      delivery: { confirmed: true, artifactId: delivery.artifactId, revisionId: delivery.revisionId, number: delivery.number ?? null },
    };
  } else if (claim) {
    // Do not leave an unverified artifact link standing as evidence.
    if (result && Array.isArray(result.links)) {
      result = { ...result, links: result.links.filter((l) => !linkedIds.includes(artifactLinkId(l))) };
    }
    reply = `${reply}${reply ? '\n\n' : ''}${deliveryNotice(delivery)} The work in this turn did run; treat the reply above as the record until an artifact revision exists.`;
    result = {
      ...(result || {}),
      delivery: { confirmed: false, reason: delivery.reason, checked: candidates },
    };
  }

  const wantsContinue = out.continue === true;
  // Contract, not preference: a turn that reports "working" without asking for a
  // continuation leaves the UI spinning and the human uninformed. Default to the
  // honest pause instead of the dead state.
  let nextState = ['awaiting_direction', 'awaiting_feedback', 'awaiting_authorization', 'awaiting_manual', 'completed', 'working']
    .includes(String(out.state)) ? String(out.state) : (plan ? 'awaiting_direction' : 'awaiting_feedback');
  if (nextState === 'working' && !wantsContinue) nextState = 'awaiting_feedback';
  // "Completed" is a delivery claim. If the document could not be confirmed, the ball
  // is with the human: the work ran, the artifact did not.
  if (!delivery.confirmed && claim && nextState === 'completed') nextState = 'awaiting_feedback';
  // The agent already finished: this POST is the only copy of its answer. A transport
  // failure is retried here (the result is idempotent per actionId), a result that still
  // cannot be delivered is spooled, and the failure names that instead of reporting an
  // unknown product error. The agent is never re-run for a delivery retry.
  await deliverResult(apiRequest, `/work/${enc(a.work_id)}/agent-result`, {
    actionId: a.id,
    reply,
    plan,
    interaction: out.interaction || null,
    result: result || null,
    continue: wantsContinue,
    state: nextState,
    token,
  }, { actionId: a.id, workId: a.work_id, outbox });
}

async function artifactAction(a, token) {
  const out = await runActionAgent(a, token, artifactPrompt(a));
  if (out.reply) await call(`/agent/actions/${enc(a.id)}/progress`, 'POST', { status: 'working', reply: out.reply, token });

  if (out.review && Array.isArray(out.review.findings)) {
    await call(`/artifacts/${enc(a.article_id)}/reviews`, 'POST', {
      revisionId: a.base?.id || null,
      workflow: a.workflow || 'review',
      actionId: a.id,
      summary: out.review.summary || '',
      findings: out.review.findings,
    });
    return call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: out.reply || '', revisionId: null, token, dispositions: out.dispositions || [] });
  }

  let revisionId = null;
  if (out.markdown) {
    const r = await call(`/artifacts/${enc(a.article_id)}/revisions`, 'POST', {
      id: `revision_action_${a.id}`,
      markdown: out.markdown,
      source: a.kind || 'feedback',
      expectedRevisionId: a.base?.id || null,
    });
    revisionId = r.revision?.id || null;
  }
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: out.reply || '', revisionId, token, dispositions: out.dispositions || [] });
}

async function inboxAction(a, token) {
  const out = await runActionAgent(a, token, inboxPrompt(a));
  if (out.reply) await call(`/agent/actions/${enc(a.id)}/progress`, 'POST', { status: 'working', reply: out.reply, token });
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: out.reply || '', token });
}

async function mastheadAction(a, token) {
  const out = await runActionAgent(a, token, mastheadPrompt(a));
  const asset = out.asset || {};
  if (!asset.dataBase64) throw new Error('masthead_missing: agent returned no image bytes');
  const uploaded = await call(`/artifacts/${enc(a.article_id)}/images`, 'POST', {
    filename: asset.filename || 'masthead.png',
    mime: asset.mime || 'image/png',
    dataBase64: asset.dataBase64,
    role: 'masthead',
    assetState: 'active',
    provider: a.options?.provider || 'bridge',
    referenceAssetId: a.options?.referenceAssetId || undefined,
    revisionId: a.base?.id || undefined,
    instruction: a.options?.instructions || a.text || undefined,
  });
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: out.reply || '', assetId: uploaded.id, token });
}

async function publishAction(a, token) {
  if (process.env.ORBIT_PUBLISH_ENABLED !== '1') throw new Error('publish_not_enabled: set ORBIT_PUBLISH_ENABLED=1 to allow publishing');
  if (a.options?.confirm !== true) throw new Error('publish_not_confirmed: resubmit with options.confirm = true');
  const out = await runActionAgent(a, token, publishPrompt(a));
  if (!out.publication?.url) throw new Error('publish_failed: agent returned no publication url');
  await call(`/artifacts/${enc(a.article_id)}/publication`, 'POST', {
    status: 'published', revisionId: a.base?.id, detail: { reply: out.reply, url: out.publication.url },
  });
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: out.reply || '', token });
}

// Native workflow scheduling. The adapter (lib/native-schedule.mjs) owns the
// runtime's scheduler; this handler only translates one claimed action into one
// idempotent operation and reports the runtime's own observation back to Orbit.
function workflowSpec(a) {
  const p = a.input && typeof a.input === 'object' ? a.input : {};
  const def = p.definition && typeof p.definition === 'object' ? p.definition : {};
  const schedule = p.schedule && typeof p.schedule === 'object' ? p.schedule : {};
  const desired = p.desired && typeof p.desired === 'object' ? p.desired : {};
  const adoption = p.adoption && typeof p.adoption === 'object' ? p.adoption : {};
  return {
    installationId: String(p.installationId || a.workflow_installation_id || ''),
    skill: String(def.skill || ''),
    label: String(def.label || def.skill || 'Workflow'),
    prompt: String(def.prompt || ''),
    cron: String(schedule.cron || ''),
    timezone: String(desired.timezone || schedule.timezone || ''),
    paused: Boolean(desired.paused),
    // Adopted work carries the person's own native job; the adapter must read it,
    // never write it.
    adopted: p.mode === 'adopted' || desired.mode === 'adopted' || adoption.mode === 'adopted',
    nativeJobId: String(adoption.nativeJobId || p.nativeJobId || desired.nativeJobId || ''),
    fingerprint: String(adoption.fingerprint || p.fingerprint || desired.fingerprint || ''),
    // The person's answer to "keep both / replace" travels with the retried
    // install. It is never inferred: absent means ask again, and the documented
    // default ('default' → keep-both) is still an explicit answer.
    conflictDecision: desired.conflictDecision ?? p.conflictDecision ?? null,
    topics: Array.isArray(p.topics) ? p.topics.map(String) : [],
  };
}

async function workflowAction(a, token) {
  const spec = workflowSpec(a);
  if (!spec.installationId) throw new Error('workflow_installation_id_missing');
  if (!spec.skill) throw new Error('workflow_skill_missing');
  if (spec.adopted && !spec.nativeJobId) throw new Error('workflow_native_job_missing');
  const adapter = adapterFor(inferRuntime());
  let reply = '';
  const observe = () => (spec.adopted
    ? adapter.verifyAdopted({ nativeJobId: spec.nativeJobId, fingerprint: spec.fingerprint, skill: spec.skill })
    : adapter.verify({ installationId: spec.installationId, skill: spec.skill }));

  try {
    if (a.action === 'workflow.unregister') {
      // Registration is an Orbit record. Unregistering must leave the native job
      // exactly as it was, still enabled and still firing.
      const res = await adapter.unregister({ nativeJobId: spec.nativeJobId });
      reply = res.nativeJobPreserved
        ? 'Removed the Orbit registration. Your own schedule was not touched and keeps running.'
        : 'Removed the Orbit registration; no matching native job was present.';
    } else if (a.action === 'workflow.remove') {
      if (spec.adopted) {
        const res = await adapter.unregister({ nativeJobId: spec.nativeJobId });
        reply = res.nativeJobPreserved
          ? 'Removed the Orbit registration. Your own schedule was not touched and keeps running.'
          : 'Removed the Orbit registration; no matching native job was present.';
      } else {
        const res = await adapter.remove(spec.installationId);
        reply = res.alreadyGone
          ? 'No matching native schedule was present; nothing unrelated was touched.'
          : 'Removed the native schedule this workflow installed.';
      }
    } else if (a.action === 'workflow.pause' || a.action === 'workflow.resume') {
      const enabled = a.action === 'workflow.resume';
      const res = spec.adopted
        ? await adapter.setEnabledForJob(spec.nativeJobId, enabled)
        : await adapter.setEnabled(spec.installationId, enabled);
      if (!res.ok) throw new Error('workflow_not_installed');
      reply = enabled ? 'Resumed the native schedule.' : 'Paused the native schedule.';
    } else if (a.action === 'workflow.run') {
      const res = spec.adopted
        ? await adapter.runNowForJob(spec.nativeJobId)
        : await adapter.runNow(spec.installationId);
      if (!res.ok) throw new Error('workflow_not_installed');
      await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: 'Triggered one run now.', token });
      return;
    } else if (a.action === 'workflow.adopt') {
      // Registration reads the person's job and records its fingerprint. The
      // adapter refuses if the job is gone or no longer matches what Orbit was
      // asked to register.
      const res = await adapter.adopt({
        nativeJobId: spec.nativeJobId, fingerprint: spec.fingerprint, skill: spec.skill,
      });
      if (!res.adopted) throw new Error(`workflow_adoption_${res.reason}`);
      reply = `Registered your existing schedule (“${res.jobName || spec.nativeJobId}”). Nothing about it was changed.`;
    } else {
      if (spec.adopted) throw new Error('adopted_workflow_is_never_installed');
      // install | update | reconcile are all "make the native state match this
      // desired configuration". ensure() edits its own job, so a retry cannot
      // create a second schedule.
      if (!spec.cron || !spec.timezone) throw new Error('workflow_schedule_missing');
      const res = await adapter.ensure({ ...spec, paused: spec.paused });
      if (res.needsDecision) {
        // Nothing was written. Report the pre-existing loop and ask; the next
        // install action carries the answer.
        const observed = conflictObservation(
          await adapter.verify({ installationId: spec.installationId, skill: spec.skill }), res,
        );
        await call(`/workflow-installations/${enc(spec.installationId)}/verify`, 'POST', observed);
        await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: res.question, token });
        return;
      }
      if (res.skillMissing) {
        reply = `The ${spec.skill} skill is not installed, so no schedule was created.`;
      } else if (res.conflicts && res.conflicts.length) {
        const names = res.conflicts.map((c) => `“${c.name || c.jobId}”`).join(', ');
        reply = res.decision === 'replace'
          ? `Installed the skill and native schedule, and paused your existing ${names}. No job was deleted.`
          : `Installed the skill and native schedule and kept your existing ${names} running. Both are enabled.`;
      } else if (a.action === 'workflow.update') {
        reply = 'Updated the native schedule in place.';
      } else {
        reply = 'Installed the skill and native schedule.';
      }
    }
  } catch (err) {
    // The runtime could not be asked (gateway down, credential rejected). Report
    // the failure to observe honestly, so the product says "scheduler
    // unreachable" instead of pretending the schedule is missing — then fail the
    // action so it is retried rather than silently dropped.
    if (err instanceof RuntimeUnavailable) {
      try {
        const observed = await observe();
        await call(`/workflow-installations/${enc(spec.installationId)}/verify`, 'POST', observed);
      } catch { /* the bridge's own reporting path may be down too; the action still fails */ }
      throw new Error(`${err.code}: ${err.message}`);
    }
    throw err;
  }

  // Report what the runtime actually contains. This is the only path that can
  // make a workflow active in Orbit.
  const observed = await observe();
  await call(`/workflow-installations/${enc(spec.installationId)}/verify`, 'POST', observed);
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply, token });
}

async function processAction(a) {
  let claimed;
  try {
    claimed = await call(`/agent/actions/${enc(a.id)}/claim`, 'POST', {});
  } catch (e) {
    // Another poller won the claim (or the action was completed): skip, do not
    // mark it failed. Only genuine errors propagate.
    if (/-> 409|-> 410|already|claimed|not_found/i.test(e.message)) {
      console.log(`skip ${a.id}: ${e.message}`);
      return;
    }
    throw e;
  }
  const token = claimed.claim_token || claimed.token;
  const handler = handlers[a.action];
  if (!handler) throw new Error(`no handler for ${a.action}`);
  // From here the action is claimed and will be marked `working` by the handler's
  // agent run. An upgrade must not signal this process until the turn is reported.
  writeStatus({
    state: 'busy',
    action: { id: a.id, action: a.action, started_at: new Date().toISOString() },
  });
  await handler(a, token, { outbox: resultOutbox() });
  console.log(`[${new Date().toISOString()}] ${a.action} ${a.id} done`);
}

// -------------------------------------------------------------------- loop ---

async function main() {
  console.log(`orbit-bridge ${VERSION}${COMMIT ? ` (${COMMIT.slice(0, 12)})` : ''} ${WORKER} -> ${BASE}`);
  writeStatus({ state: 'starting' });
  // Record the boot identity before any work is claimed. The next start compares
  // against this file, so a restart across a reboot is observed rather than guessed.
  const boot = observeBootStart();
  if (boot.reboot_verified) console.log(`orbit-bridge: boot start observed (${boot.evidence})`);
  // Run in the service's own environment, before any work is claimed, so a
  // broken spawn surfaces at setup instead of mid-conversation.
  const check = await selfCheck().catch((e) => ({ ok: false, checks: { selfcheck: { ok: false, error: e.message } }, at: new Date().toISOString() }));
  lastSelfCheck = check;
  await writeSelfCheck(check);
  reportSelfCheck(check);
  writeStatus({ state: 'idle' });
  // Before any work can be claimed: a workspace with an empty picker looks broken
  // even when the agent is fine, so publish the catalog in the same startup window.
  await syncWorkflowCatalog();
  // Report after the catalog scan so the readiness payload carries the real workflow
  // count. The report is what makes Orbit's state match this machine; it is posted even
  // when the round trip failed, so a broken agent cannot sit behind a stale "ready".
  await reportReadiness(check);
  scheduleCatalogSync();
  scheduleReadinessRefresh();
  // A result spooled before a crash or restart is re-posted before any new work is
  // claimed. The result POST is idempotent per actionId, so a committed result whose
  // reply was lost is safe to repeat.
  try {
    const delivered = await flushResultOutbox(apiRequest, resultOutbox());
    if (delivered.length) console.log(`orbit-bridge: re-posted ${delivered.length} spooled result(s)`);
  } catch (error) {
    console.error(`orbit-bridge: spooled result delivery failed: ${error.message}`);
  }
  // Durable files (ARCHITECTURE §4–§5): one store per process, rooted in the bridge's
  // own environment state directory so two bridges never share custody of bytes.
  let durableStore = null;
  const filesEnabled = String(process.env.ORBIT_BRIDGE_FILES ?? '1') !== '0';
  if (filesEnabled) {
    try {
      durableStore = new DurableStore({ root: durableFilesDir(process.env, bridgeStateDir(process.env)) });
      durableStore.cleanupTmp();
    } catch (error) {
      console.error(`files tick disabled: ${error.message}`);
      durableStore = null;
    }
  }
  let backoff = INTERVAL;
  // Repeated failures are evidence the agent changed after startup; re-verify rather
  // than keep polling and showing the last good result.
  let consecutiveFailures = 0;
  const noteFailure = () => {
    consecutiveFailures += 1;
    if (consecutiveFailures >= 3) {
      consecutiveFailures = 0;
      void refreshReadiness();
    }
  };
  let lastOutboxFlush = Date.now();
  for (;;) {
    if (stopping) break;
    try {
      // Retry spooled results while the action's claim may still be live. Throttled:
      // the outbox is usually empty and this must not add an RTT to every poll.
      if (Date.now() - lastOutboxFlush > 15000) {
        lastOutboxFlush = Date.now();
        await flushResultOutbox(apiRequest, resultOutbox()).catch((error) => {
          console.error(`outbox flush: ${error.message}`);
        });
      }
      const { requests = [] } = await call('/agent/actions');
      for (const a of requests) {
        if (stopping) break;
        actionRunning = true;
        try { await processAction(a); consecutiveFailures = 0; }
        catch (e) {
          console.error(`action ${a.id} failed: ${e.message}`);
          noteFailure();
          // A transport failure is retryable by definition; a definitive refusal (409)
          // is not. Losing this report leaves the step claimed until its lease expires,
          // so it gets the same bounded retry as any other delivery. A handler may also
          // declare retryability on the error itself (a malformed metrics.setup input
          // can never succeed on retry).
          const retryable = e.retryable !== undefined ? Boolean(e.retryable) : (e.status ? false : true);
          const reported = await reportActionFailure(apiRequest, a.id, redactSecrets(e.message), undefined, { retryable });
          if (!reported) {
            console.error(`[${a.id}] failure report not delivered`
              + `${e.spoolPath ? `; completed result remains spooled at ${e.spoolPath}` : ''}`);
          }
        } finally {
          actionRunning = false;
          writeStatus({ state: 'idle', action: null, last_action_at: new Date().toISOString() });
        }
      }
      backoff = INTERVAL;
    } catch (e) {
      console.error(`poll: ${e.message}`);
      noteFailure();
      backoff = Math.min(backoff * 2, 60000);
    }
    // Durable files: persist new uploads, restore evicted files, purge deleted ones,
    // and reconcile the local store when due. Pure HTTP + fs; never invokes the agent.
    if (filesEnabled && durableStore && !stopping) {
      try {
        await filesTick({
          api: apiRequest,
          store: durableStore,
          worker: WORKER,
          workspace: process.env.ORBIT_WORKSPACE_ID || 'default',
          log: console,
          reconcileIntervalMs: positiveMs(process.env.ORBIT_BRIDGE_RECONCILE_INTERVAL_MS, 6 * 60 * 60 * 1000),
        });
      } catch (error) {
        // A files-tick failure must never break the action poller.
        console.error(`files tick: ${error.message}`);
      }
    }
    if (stopping) break;
    await sleep(backoff);
  }
  writeStatus({ state: 'stopped', action: null });
  console.log('orbit-bridge: stopped');
  process.exit(0);
}

export {
  workPrompt, workTranscript, workAction, workSessionBlock, workState, workArtifactId,
  apiRequest,
  // Test seams for the readiness report and the parser boundary. Importing this module
  // does not start a poller (RUN_MAIN is false), so these are safe to exercise directly.
  selfCheck, reportReadiness, refreshReadiness, syncWorkflowCatalog,
};
export function actionKinds() { return Object.keys(handlers); }
export function workflowCountForTest() { return workflowCount; }

if (RUN_MAIN && !CHECK_ONLY) main();
