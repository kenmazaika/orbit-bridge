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
import { mkdirSync, openSync, writeSync, closeSync, readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, isAbsolute, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverWorkflows } from './scripts/orbit-workflow-catalog.mjs';
import { agentPayload, redactSecrets, saveRawOutput } from './agent-payload.mjs';
import {
  deadlineGuard, deliverResult, flushResultOutbox, httpFailure, positiveMs, reportActionFailure,
  ResultOutbox, sleep, TransportFailure,
} from './result-delivery.mjs';
import { CleanRoomRefused, adapterIsolationViolations } from './lib/clean-room.mjs';
import { adapterFor, inferRuntime, RuntimeUnavailable } from './lib/native-schedule.mjs';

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
async function call(path, method = 'GET', body, { timeoutMs, signal } = {}) {
  const guard = deadlineGuard({
    timeoutMs: positiveMs(timeoutMs, requestTimeoutMs()), label: `${method} ${path}`, signal,
  });
  try {
    const res = await guard.race(fetch(BASE + path, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': `orbit-bridge/${VERSION}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'follow',
      signal: guard.signal,
    }));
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
async function apiRequest(path, { method = 'GET', body, timeoutMs, signal } = {}) {
  return call(path, method, body, { timeoutMs, signal });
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
// The catalog as discovered, keyed by skill. Work steps that name an authoring skill
// need its SKILL.md, and the catalog is the only place the bridge knows where that
// skill actually lives on this machine.
let workflowCatalog = new Map();

export function workflowCatalogForTest() { return workflowCatalog; }
export function setWorkflowCatalogForTest(entries = []) {
  workflowCatalog = new Map(entries.map((w) => [w.skill, w]));
  return workflowCatalog;
}

/**
 * Read the installed instructions for one workflow skill.
 *
 * A draft step names the skill that will write the document. If that skill was
 * uninstalled between the person clicking Create the draft and the bridge claiming
 * the step, the honest answer is a clean refusal — not an agent improvising without
 * the skill it was told to use, and not a draft published from a generic prompt.
 */
export function readWorkflowSkill(skill, { type = null } = {}) {
  const name = String(skill || '').trim();
  if (!name) return { ok: false, reason: 'authoring_skill_missing' };
  let entry = workflowCatalog.get(name);
  if (!entry) {
    // A skill installed after this process started is discoverable without a restart.
    try {
      const fresh = discoverWorkflows();
      workflowCatalog = new Map(fresh.workflows.map((w) => [w.skill, w]));
      entry = workflowCatalog.get(name);
    } catch { entry = null; }
  }
  if (!entry) return { ok: false, reason: 'authoring_skill_unavailable' };
  if (type && entry.workflow !== type) return { ok: false, reason: 'authoring_skill_wrong_type', workflow: entry.workflow };
  if (!entry.path) return { ok: false, reason: 'authoring_skill_unreadable' };
  try {
    const text = readFileSync(entry.path, 'utf8');
    if (!text.trim()) return { ok: false, reason: 'authoring_skill_empty' };
    return {
      ok: true, skill: name, label: entry.label || name, path: entry.path,
      text: text.slice(0, 12000),
    };
  } catch (e) {
    return { ok: false, reason: 'authoring_skill_unreadable', detail: e.code || e.message };
  }
}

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
    workflowCatalog = new Map(catalog.workflows.map((w) => [w.skill, w]));
    console.log(`orbit workflows: synced ${catalog.workflows.length} (deactivated ${r.deactivated || 0})`);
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
  const planBlock = plan
    ? `CURRENT PLAN (revision ${plan.revision || 1}, ${plan.status || 'proposed'})\nGoal: ${plan.goal || '(none)'}\n${(plan.steps || []).map((s, i) => `${i + 1}. [${s.status || 'pending'}] ${s.title || ''}${s.detail ? ` — ${s.detail}` : ''}`).join('\n')}${plan.rationale ? `\nRationale: ${plan.rationale}` : ''}\n\n`
    : '(no plan yet)\n\n';
  return { w, genesis, planBlock };
}

// The brief is the hand-off. It reaches the agent on every turn, not only the
// draft turn: an editorial conversation that cannot see what was already decided
// re-asks the person and starts over.
function briefBlock(state) {
  const b = state?.brief;
  const c = b?.content;
  if (!c || typeof c !== 'object') return '';
  const lines = [];
  const push = (label, value) => { if (value && String(value).trim()) lines.push(`${label}: ${String(value).trim()}`); };
  const list = (label, xs, keys = ['text']) => {
    if (!Array.isArray(xs)) return;
    const items = xs.map((x) => (typeof x === 'string' ? x : (x && (x.text || x.value || x.label)) || '')).filter(Boolean);
    if (items.length) lines.push(`${label}:\n${items.map((t) => `- ${t}`).join('\n')}`);
  };
  push('Outcome', c.intended_outcome);
  push('Why now', c.motivation);
  push('Thesis', c.working_thesis || c.emerging_thesis || c.thesis);
  push('Argument', c.argument);
  push('Angle', c.angle || c.current_direction || c.direction);
  push('Tension', c.tension);
  push('Audience', c.audience || c.reader);
  push('Reader takeaway', c.reader_takeaway || c.success_criteria);
  list('In scope', c.in_scope || c.whats_in);
  list('Out of scope', c.out_of_scope || c.whats_out);
  list('Decisions', c.decisions);
  list('Evidence', c.evidence || c.context);
  list('Sources', c.sources);
  list('Material', c.supporting_material);
  list('Also considered', c.alternatives);
  list('Unresolved', c.unresolved || c.open_questions);
  list('Not pursuing', c.not_pursuing);
  list('Boundaries', c.boundaries || c.constraints);
  if (!lines.length) return '';
  return `CURRENT BRIEF (revision ${b.revision || 1} — the direction already agreed in this conversation)\n${lines.join('\n')}\n\n`;
}

/** Is this session an editorial conversation? Explicit declaration first, then the
 *  editorial explore skill the person picked. A plain explore session gets none of
 *  this: the playbook shapes the conversation, it does not replace it. */
function isEditorial(state) {
  const w = state?.work || {};
  return w.playbook === 'editorial' || /editorial/i.test(String(w.workflow || w.exploreWorkflow || ''));
}

function editorialBlock(state, mode) {
  if (mode !== 'explore' || !isEditorial(state)) return '';
  return `EDITORIAL EXPLORE — how to have this conversation
Guide the person to a direction they can defend. Do not interrogate them.
- Read the source material and the whole conversation before asking anything. Never re-ask what they already told you, and never re-ask what a supplied source already answers.
- One useful move per reply: name the strongest angle you can see, say why it is strong, and name what it costs. Offer a better alternative when you have one.
- Find the central argument, then test it: what would a smart reader push back on? Put that tension on the table instead of smoothing it over.
- Decide what belongs and what does not. Saying "this part is out" is editorial work, not a question to defer to the person.
- Do not write the article in this turn. Fragments that prove a point are fine; a finished draft is not.
- Return an updated brief object with every turn (see WHAT TO RETURN) so the direction survives the conversation. Carry forward what is still true; do not start from scratch.
- When the brief is coherent — angle, audience, argument, what is in and what is out — say so in one line and stop interviewing. The person has a Create the draft action beside the brief; that is how this becomes a document.
`;
}

function skillBlock(skill) {
  if (!skill?.ok) return '';
  return `AUTHORING SKILL — ${skill.label} (${skill.skill})
The person chose this skill for this step. Follow it as the writing method. It does
not change the brief, the facts in this session, or the draft-only rule.
<<<SKILL
${skill.text}
SKILL>>>

`;
}

function draftTask() {
  return `YOUR TASK — DRAFT
Write the draft the brief describes, now, in this turn, and hand it over in the "artifact" field.
- The brief above and the conversation are the whole brief. Do not ask the person to restate any of it, and do not re-interview them.
- Follow the brief's angle, audience and argument. If you think the angle is wrong, say so in one sentence alongside the draft instead of silently restructuring it.
- What the brief puts out of scope stays out. Every claim comes from the brief or a supplied source. Never invent facts, numbers, quotes or citations.
- LEAD WITH THE POINT: the first sentence of each section should survive being the only sentence read.
- DRAFT ONLY. Do not publish, send, email, post, schedule, or change anything outside this workspace. Creating the artifact is the deliverable; publication is a separate decision the person has not made.
- Return the complete document in "markdown" (or "file" naming a file you wrote). Never a pointer in "markdown".
- State "completed" when the draft is handed over. Use "awaiting_feedback" only when you genuinely need one decision before writing.`;
}

function workPrompt(a, ctx) {
  const state = ctx?.state || null;
  const mode = state?.work?.mode || a.mode || (a.action === 'work.plan' ? 'plan' : a.action === 'work.explore' ? 'explore' : 'execute');
  const { w, genesis, planBlock } = workSessionBlock(state);
  const transcript = workTranscript(state);
  const input = a.input || a.payload || {};
  const draft = input.draft === true;
  // The queued reason is metadata for the runner; the human's words are in the transcript.
  const { mode: _m, workflow: _w, title: _t, brief: _b, ...taskInput } = input;
  const taskText = Object.keys(taskInput).length ? JSON.stringify(taskInput, null, 2) : '(none)';

  const contextWarning = ctx?.error
    ? `\nNOTE: the session context could not be loaded (${ctx.error}). You are seeing only this action. If you need the earlier thread, say so in your reply and set state to "awaiting_feedback" — do not guess and do not pretend to remember.\n`
    : '';

  const task = draft
    ? draftTask()
    : mode === 'plan'
    ? `YOUR TASK — PLAN
This session starts from the genesis above. Investigate before you plan: use your own tools to check whether it is still worth doing and what is missing, rather than paraphrasing the source into a checklist. Answer the person's actual question, then propose 2-5 concrete steps. Do not start external actions.`
    : mode === 'explore'
      ? `YOUR TASK — EXPLORE
Think alongside the person. Respond to what they actually said in the conversation above, build on what is already settled, and say something they did not already know. Do not restate the brief. No plan, no external actions. If the person asks for the document itself, hand it over in this turn with the artifact field below — a draft inside the workspace is not an external action.`
      : `YOUR TASK — EXECUTE
Do the work in this session now, and use the conversation above: the person's words, your own earlier replies, and the accepted plan are all context you already have. Never ask the person to repeat something that appears above. If something above answers their question, use it.`;

  return `You are the agent working inside Orbit (${BASE}). You keep the thread: this session's genesis, plan and full conversation are below, so a follow-up question is a continuation, not a fresh start.

SESSION
Title: ${w.title || a.work_id || '(untitled)'}
Goal: ${w.goal || '(not set)'}
Mode: ${mode}
State: ${w.state || '(unknown)'}

${genesis}${agentContext()}
${briefBlock(state)}${editorialBlock(state, mode)}${skillBlock(ctx?.skill)}
CONVERSATION SO FAR (oldest to newest; "user" is the human you are talking to)
${transcript}

${planBlock}THIS TURN
Action: ${a.action}${a.reason ? ` (reason: ${a.reason})` : ''}
Action input: ${taskText}
${contextWarning}
${task}

WHAT TO RETURN
${JSON_RULES}
Return exactly one object:
{"reply":"<what you found or did, in markdown, addressed to the human>","plan":{"goal":"","rationale":"","steps":[{"title":"","detail":""}]},"interaction":null,"result":{"summary":"","verified":[],"links":[],"remaining":""},"continue":false,"state":"awaiting_direction|awaiting_feedback|completed"}

To hand over a document, add an "artifact" field alongside "reply":
{"artifact":{"title":"<short title>","markdown":"<the whole document, in markdown>"}}
- Use it whenever the person asked for the deliverable itself — "put it in an artifact", "draft it", "write it up". Do that in this turn. Do not ask permission for the thing you were just asked to do, and never say you will put it in Orbit later: if it is not in this object, it does not exist.
- Write the document the person will read and mark up. If a fact is missing, use a visibly marked placeholder such as <next minor version> rather than inventing a plausible value.
- Each artifact turn adds a version to the same document in this session, so "tighten the note" later is another "artifact" field holding the revised full text.
- Give the document ONE way per turn: either the whole text in "markdown", or "file" naming a file you already wrote ({\"artifact\":{\"title\":\"...\",\"file\":\"/path/to/draft.md\"}}). Never both, and never put a pointer like "see the file" in "markdown" — that pointer would become the document.
- If you publish the revision yourself with \`orbit artifact revise\`, that revision is authoritative: do not also send the same document in this object. Orbit will not overwrite what you published with a second copy.
- If a named file cannot be read, the turn fails clearly and the previous version stays current. Say so; do not invent a replacement body.
${mode === 'explore' ? `
Direction, when it moved, goes in a "brief" object alongside "reply":
{"brief":{"working_thesis":"","argument":"","angle":"","audience":"","tension":"","in_scope":[],"out_of_scope":[],"decisions":[],"evidence":[],"sources":[],"alternatives":[],"unresolved":[],"not_pursuing":[],"boundaries":[],"reader_takeaway":""}}
- The brief is cumulative: restate the whole current direction, not only what changed. Omit a field rather than inventing it. Orbit stores each revision, so an empty turn costs nothing.
` : ''}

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
  const action = a.bounded_action && typeof a.bounded_action === 'object' ? a.bounded_action : null;
  const approved = action
    ? `Approved action (${action.kind || 'bounded'}): ${action.label || ''}\nWhat will change: ${action.description || ''}\n`
    : '';
  return `An Orbit inbox decision has been approved (${BASE}).
Item: ${a.title || a.id}
Selected: ${JSON.stringify(a.choices || a.actions || [])}
Instruction: ${a.instruction || a.text || '(none)'}
${approved}Body:
${String(a.body || '').slice(0, 20000)}

Carry out exactly that approved action, then report what you actually did.
Orbit records this step as executed only when you can show it happened, so:
  - "applied": true only if you carried the action out and can describe what you observed afterwards.
  - "evidence": what you observed that proves it — a read-back, the record you created, the
    setting you changed. Short and concrete.
  - If Orbit refused the change or you could not do it, set "applied": false and say exactly
    what stopped you in "reply". Never claim it applied when it did not.
Return: {"reply":"<markdown report>","applied":true|false,"evidence":{"what":"","observed":""}}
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
  const externalId = workArtifactId(a);
  if (!externalId) throw new Error('this turn has no work session to attach an artifact to');
  const created = await call('/objects', 'POST', {
    kind: 'orbit.artifact', title, externalId, data: {}, work_session_id: a.work_id,
  });
  const id = created?.object?.externalId || created?.object?.id || externalId;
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
async function artifactBase(a) {
  const externalId = workArtifactId(a);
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
  'workflow.update': workflowAction,
  'workflow.reconcile': workflowAction,
  'workflow.pause': workflowAction,
  'workflow.resume': workflowAction,
  'workflow.remove': workflowAction,
  'workflow.run': workflowAction,
};

// ---- D3b: observe the scheduler across a plan turn --------------------------
// The product is the authority on what was approved; the bridge is the only
// component that can see the agent's machine. These helpers turn two scheduler
// reads into a small, serialisable divergence the product can refuse to ignore.
export function schedulerSnapshot(jobs) {
  const map = new Map();
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const id = String(j?.id || '').trim();
    if (!id) continue;
    map.set(id, {
      id,
      name: String(j?.name || j?.label || ''),
      description: String(j?.description || ''),
      cron: String(j?.schedule?.expr || j?.cron || ''),
      enabled: j?.enabled !== false,
      signature: JSON.stringify([
        String(j?.name || ''), j?.enabled !== false,
        String(j?.schedule?.expr || j?.cron || ''),
        String(j?.payload?.message || j?.message || ''),
      ]),
    });
  }
  return map;
}

export function schedulerDivergence(before, after) {
  const norm = (v) => (v instanceof Map ? v : schedulerSnapshot(v));
  const b = norm(before);
  const a = norm(after);
  const added = [];
  const removed = [];
  const changed = [];
  for (const [id, job] of a) if (!b.has(id)) added.push(job);
  for (const [id, job] of b) if (!a.has(id)) removed.push(job);
  for (const [id, job] of a) {
    const old = b.get(id);
    if (old && old.signature !== job.signature) changed.push(job);
  }
  return { added, removed, changed };
}

async function snapshotSchedulerNow() {
  try {
    return schedulerSnapshot(await adapterFor(inferRuntime()).listJobs());
  } catch {
    return null; // an unobservable scheduler is not a clean bill of health; it is unknown
  }
}

async function workAction(a, token, context = {}) {
  const outbox = context.outbox || resultOutbox();
  const ctx = await workState(a);
  // D3b — a plan turn must not change the machine's schedule before a human
  // approves. Orbit cannot stop an agent that has its own tools, so the bridge
  // observes the runtime's scheduler across a plan turn and reports any
  // divergence instead of letting the product record a plan that already ran.
  const observesScheduler = String(a.action) === 'work.plan';
  const schedulerBefore = observesScheduler ? await snapshotSchedulerNow() : null;
  // A draft step names the authoring skill that must write it. Load that skill
  // before the agent runs: if it was uninstalled since the person chose it, this
  // is a clean, non-retryable refusal — the Work stays open and no draft exists.
  const actionInput = a.input || a.payload || {};
  let skill = null;
  if (actionInput.draft === true) {
    const named = String(a.workflow || actionInput.workflow || '').trim();
    const loaded = readWorkflowSkill(named, { type: 'artifact' });
    if (!loaded.ok) {
      const error = new Error(`authoring skill ${named || '(none)'} is not available on this machine (${loaded.reason})`);
      error.status = 409;
      error.retryable = false;
      throw error;
    }
    skill = loaded;
  }
  // Capture the base BEFORE the agent runs. A revision the agent publishes during the
  // turn then differs from this base, and the automatic publish below receives 409
  // instead of overwriting it. This is the guard the incident needed: the explicit
  // 19,158-byte revision was V2, and 13 seconds later an automatic write that had
  // read V1 replaced it with a 20-byte transport value.
  const base = await artifactBase(a);
  // Everything created at or after this instant belongs to this turn. A claim is only
  // grounded when the store shows a revision from this window (or the exact revision
  // the bridge itself just published).
  const turnStartedAt = new Date().toISOString();
  const out = await runActionAgent(a, token, workPrompt(a, { ...ctx, skill }));
  const agentReply = String(out.reply || '');
  const plan = out.plan && typeof out.plan === 'object' ? out.plan : null;
  // Deliverable first, action second: the artifact is created before the turn is
  // reported complete, so a failure reaches the human in the same reply instead of
  // after they were told the document exists.
  let artifact = null;
  if (out.artifact && typeof out.artifact === 'object') {
    try {
      artifact = await saveWorkArtifact(a, out.artifact, {
        baseRevisionId: base.revisionId,
        revisionId: a.id ? `revision_work_${a.id}` : undefined,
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
  // show a revision created during this turn on the session artifact or on an artifact
  // the result actually links to.
  const linkedIds = (Array.isArray(result?.links) ? result.links : []).map(artifactLinkId).filter(Boolean);
  const candidates = [];
  const addCandidate = (id) => { const v = String(id || '').trim(); if (v && !candidates.includes(v)) candidates.push(v); };
  addCandidate(base.externalId);
  addCandidate(artifact?.id);
  for (const id of linkedIds) addCandidate(id);

  const referencedIds = [artifact?.id, ...linkedIds].filter(Boolean);
  let delivery = null;
  if (artifact?.revisionId) {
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
    const ordered = [artifact?.id, ...linkedIds, base.externalId].filter(Boolean);
    for (const id of [...new Set(ordered)]) {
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
  if (delivery.confirmed) {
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

  // D3b: what the machine's schedule looks like now, compared with the snapshot
  // taken before the plan turn. Reported, not swallowed.
  let sideEffects = null;
  if (observesScheduler && schedulerBefore) {
    const after = await snapshotSchedulerNow();
    if (after) {
      const d = schedulerDivergence(schedulerBefore, after);
      if (d.added.length || d.removed.length || d.changed.length) sideEffects = d;
    }
  }

  const wantsContinue = out.continue === true;
  // Contract, not preference: a turn that reports "working" without asking for a
  // continuation leaves the UI spinning and the human uninformed. Default to the
  // honest pause instead of the dead state.
  let nextState = ['awaiting_direction', 'awaiting_feedback', 'awaiting_authorization', 'awaiting_manual', 'completed', 'working']
    .includes(String(out.state)) ? String(out.state) : (plan ? 'awaiting_direction' : 'awaiting_feedback');
  // A plan is a proposal awaiting a human. The agent may have chosen
  // "awaiting_feedback" (or "completed") because the same turn also reported a
  // result; that declaration cannot close the gate. The server enforces this too;
  // the bridge stops sending the wrong state in the first place. (D3)
  if (plan) nextState = 'awaiting_direction';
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
    // The brief is the editorial hand-off. The server stores it per turn; dropping
    // it here meant a conversation could produce a direction that never reached the
    // next turn or the draft step.
    brief: out.brief && typeof out.brief === 'object' ? out.brief : null,
    continue: wantsContinue,
    state: nextState,
    // D3b: schedules the agent changed during an unapproved plan turn.
    ...(sideEffects ? { sideEffects } : {}),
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

// What the bridge tells Orbit about applying a bounded action. Orbit records a
// direct execution as done only on proof (t_3f391359: a `403 human_only` refusal
// was recorded succeeded because any reply counted). For an action whose effect
// Orbit does not track itself, the agent's own report is the only channel, so it
// is forwarded exactly as given — never inferred from a reply, and never upgraded.
// A report that does not say `applied: true` is sent as not applied.
export const APPLICATION_PROOF_SCHEMA = 'orbit.direct_execute_proof/v1';

export function applicationProof(out) {
  const report = out && typeof out === 'object' ? out : {};
  const evidence = report.evidence ?? report.observed ?? null;
  return {
    schema: APPLICATION_PROOF_SCHEMA,
    applied: report.applied === true,
    evidence: (evidence && typeof evidence === 'object') || typeof evidence === 'string' ? evidence : null,
  };
}

async function inboxAction(a, token) {
  const out = await runActionAgent(a, token, inboxPrompt(a));
  if (out.reply) await call(`/agent/actions/${enc(a.id)}/progress`, 'POST', { status: 'working', reply: out.reply, token });
  await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', {
    reply: out.reply || '', token, proof: applicationProof(out),
  });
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
  return {
    installationId: String(p.installationId || a.workflow_installation_id || ''),
    skill: String(def.skill || ''),
    label: String(def.label || def.skill || 'Workflow'),
    prompt: String(def.prompt || ''),
    cron: String(schedule.cron || ''),
    timezone: String(desired.timezone || schedule.timezone || ''),
    paused: Boolean(desired.paused),
  };
}

async function workflowAction(a, token) {
  const spec = workflowSpec(a);
  if (!spec.installationId) throw new Error('workflow_installation_id_missing');
  if (!spec.skill) throw new Error('workflow_skill_missing');
  const adapter = adapterFor(inferRuntime());
  let reply = '';

  try {
    if (a.action === 'workflow.remove') {
      const res = await adapter.remove(spec.installationId);
      reply = res.alreadyGone
        ? 'No matching native schedule was present; nothing unrelated was touched.'
        : 'Removed the native schedule this workflow installed.';
    } else if (a.action === 'workflow.pause' || a.action === 'workflow.resume') {
      const enabled = a.action === 'workflow.resume';
      const res = await adapter.setEnabled(spec.installationId, enabled);
      if (!res.ok) throw new Error('workflow_not_installed');
      reply = enabled ? 'Resumed the native schedule.' : 'Paused the native schedule.';
    } else if (a.action === 'workflow.run') {
      const res = await adapter.runNow(spec.installationId);
      if (!res.ok) throw new Error('workflow_not_installed');
      await call(`/agent/actions/${enc(a.id)}/complete`, 'POST', { reply: 'Triggered one run now.', token });
      return;
    } else {
      // install | update | reconcile are all "make the native state match this
      // desired configuration". ensure() edits its own job, so a retry cannot
      // create a second schedule.
      if (!spec.cron || !spec.timezone) throw new Error('workflow_schedule_missing');
      const res = await adapter.ensure({ ...spec, paused: spec.paused });
      if (res.skillMissing) {
        reply = `The ${spec.skill} skill is not installed, so no schedule was created.`;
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
        const observed = await adapter.verify({ installationId: spec.installationId, skill: spec.skill });
        await call(`/workflow-installations/${enc(spec.installationId)}/verify`, 'POST', observed);
      } catch { /* the bridge's own reporting path may be down too; the action still fails */ }
      throw new Error(`${err.code}: ${err.message}`);
    }
    throw err;
  }

  // Report what the runtime actually contains. This is the only path that can
  // make a workflow active in Orbit.
  const observed = await adapter.verify({ installationId: spec.installationId, skill: spec.skill });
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
  // The failure report is issued from `main`'s poll loop, a different scope from this
  // claim. The server fences its `fail` update on the claim token, so the token has to
  // travel on the action object: without it the report is refused `409 claim_lost`, the
  // row stays claimed until its lease sweeps, and the agent's real error is lost.
  a.claim_token = token;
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
          // so it gets the same bounded retry as any other delivery.
          const retryable = e.status ? Boolean(e.retryable) : true;
          // The token this process claimed the action with, carried out of
          // `processAction`. A report without it is fenced off by the server.
          const reported = await reportActionFailure(apiRequest, a.id, redactSecrets(e.message), a.claim_token, { retryable });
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
export function workflowCountForTest() { return workflowCount; }

if (RUN_MAIN && !CHECK_ONLY) main();
