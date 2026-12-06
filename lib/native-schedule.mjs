// Native scheduling adapter for Orbit workflows.
//
// Orbit never writes a runtime's scheduler store directly and never computes a
// next-execution time. This module runs on the host, next to the agent, and
// translates one installation into the runtime's own scheduler:
//
//   OpenClaw  `openclaw cron …`   (CLI over the Gateway's cron_jobs store)
//   Hermes    `hermes cron …`     (CLI over ~/.hermes/cron/jobs.json)
//
// Rules the tests pin:
//   - Identity is a stable marker, never a name. Every job this module owns
//     carries `orbit-installation:<wfinst_…>`; OpenClaw additionally carries it
//     as the native `declarationKey`. Nothing is edited or deleted unless the
//     identity matches, so unrelated schedules are never touched.
//   - Installation is idempotent and self-healing: a repeated request edits the
//     same job, and extra copies (a crash between `add` and the follow-up read,
//     or a retry that raced) are collapsed back to one.
//   - Verification returns what the runtime reports, including next run, last
//     status and delivery outcome. Orbit computes none of it.
//   - An unobservable runtime is reported as unobservable (`schedulePresent:
//     null` + a transport code). It is never reported as "no schedule".
//   - Timezone is passed through to the runtime, so DST is the runtime's
//     problem and its reported next run is authoritative.
//
// Two relationships are supported, and they are deliberately different:
//   installation  Orbit creates and owns the native schedule (marker identity).
//   adoption      Orbit registers a schedule the person already made. Nothing is
//                 created, renamed, re-timed, disabled or removed; identity is the
//                 runtime's own job id plus a content fingerprint taken at adoption
//                 time, so drift is *reported* and never "repaired". Unregistering
//                 removes the Orbit record only and leaves the native job running.
//
// The distinction exists because the person's own recurring work predates Orbit,
// may be tuned by hand, and must keep firing on exactly the cadence it always had.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readdirSync, readFileSync, statSync, copyFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

export const ADAPTER_VERSION = '2';
export const MARKER_PREFIX = 'orbit-installation:';
export const markerFor = (installationId) => `${MARKER_PREFIX}${installationId}`;

/** Cache/artifact names that must not enter the canonical package hash nor a
 *  copied install (CONTRACTS.md §6.4). Mirrored by tools/orbit_pkg.py
 *  `canonical_files()`; keep the two lists identical. */
export const CANONICAL_EXCLUDED_NAMES = new Set([
  'node_modules', '.git', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.venv', '.tox', '.DS_Store',
]);
export const CANONICAL_EXCLUDED_SUFFIXES = ['.pyc', '.pyo', '.swp', '.swo', '.tmp', '.log'];

function excluded(name) {
  if (CANONICAL_EXCLUDED_NAMES.has(name)) return true;
  return CANONICAL_EXCLUDED_SUFFIXES.some((s) => name.endsWith(s));
}

export function hostTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function iso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function isoString(value) {
  if (!value) return null;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function jsonFrom(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.search(/[[{]/);
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch { return null; }
}

// ------------------------------------------------------------- transport ---

/** A failure to reach the runtime is evidence, not an exception to swallow:
 *  callers report `schedulePresent: null` and the code below, so the product can
 *  say "could not confirm" instead of inventing "not scheduled". */
export class RuntimeUnavailable extends Error {
  constructor(message, code = 'runtime_unreachable', detail = null) {
    super(message);
    this.name = 'RuntimeUnavailable';
    this.code = code;
    this.detail = detail;
  }
}

export function classifyTransportMessage(message) {
  const m = String(message || '');
  if (/ECONNREFUSED|ENOTFOUND|not reachable|gateway not running|could not connect|EAI_AGAIN|socket hang up/i.test(m)) {
    return 'runtime_unreachable';
  }
  if (/401|403|unauthor|forbidden|invalid token|credential|auth(entication)? required|permission denied/i.test(m)) {
    return 'runtime_unauthorized';
  }
  return 'runtime_error';
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

/** A runtime that has never written its scheduler store provisions itself on
 *  the first CLI call: Hermes builds its per-root environment (uv dependency
 *  sync) before it answers. On a fresh Hermes 0.23.6 root in a 2-vCPU
 *  disposable VM that first call was still provisioning when the 120 s
 *  deadline killed it (the orphaned sync's receipt then closed 308 s after it
 *  started, with a broken pipe), so the first-ever `ensure` failed while a
 *  retry, with the provisioning already paid for, succeeded.
 *  A first-run call therefore gets a budget larger than the provisioning it
 *  must survive; if it still cannot answer, the caller reports "pending", never
 *  "scheduled". */
export const FIRST_RUN_COMMAND_TIMEOUT_MS = 600_000;

async function defaultRun(bin, args, env, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  // execFile (not a shell) so a label or prompt can never become an argument
  // injection into the operator's shell. The timeout is generous because a
  // first call on a fresh data root can make the runtime bootstrap its own
  // dependencies before it answers.
  const { stdout } = await execFileAsync(bin, args, {
    env: { ...process.env, ...(env || {}) },
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

/** Pick the line that actually says what went wrong. Runtimes print progress
 *  chatter (bootstrap notices, "✓ …") to stderr before the real error. */
function diagnosticLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.filter((l) => !/^(hermes|openclaw): preparing|Preparing the isolated|Installing Python|✓|→|Preparing |Downloading |Building /i.test(l));
  return (meaningful.length ? meaningful : lines).slice(-3).join(' | ');
}

/** Any failure to run the native command becomes classified evidence. This
 *  wraps the injected `run` too, so a test double or an alternate transport
 *  cannot bypass the "unknown vs absent" rule. */
export function asRuntimeUnavailable(err, args = []) {
  if (err instanceof RuntimeUnavailable) return err;
  if (err?.killed === true || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT') {
    return new RuntimeUnavailable(
      'the scheduler did not answer before the command deadline',
      'runtime_timeout',
      { args: args.join(' ') },
    );
  }
  // The CLIs print a structured error and exit non-zero. Keep the text so the
  // caller can classify it instead of guessing from an exit code.
  const text = String(err?.stdout || '') + String(err?.stderr || '') + String(err?.message || '');
  const parsed = jsonFrom(err?.stdout);
  const message = parsed?.error?.message || diagnosticLine(err?.stderr || err?.message) || 'runtime command failed';
  return new RuntimeUnavailable(message, classifyTransportMessage(text), { args: args.join(' ') });
}

// ------------------------------------------------------------- skill package ---

export function skillRoots(runtime, env = process.env, home = homedir()) {
  const dirs = [];
  if (runtime === 'hermes') {
    const hermesHome = env.HERMES_HOME || join(home, '.hermes');
    dirs.push(join(hermesHome, 'skills'));
  } else {
    const state = env.OPENCLAW_STATE_DIR || join(home, '.openclaw');
    const workspace = env.OPENCLAW_WORKSPACE || join(state, 'workspace');
    dirs.push(join(workspace, 'skills'));
    dirs.push(join(home, '.openclaw', 'workspace', 'skills'));
  }
  for (const extra of String(env.ORBIT_SKILL_DIRS || '').split(':')) {
    if (extra.trim()) dirs.push(resolve(extra.trim()));
  }
  return [...new Set(dirs)];
}

export function skillSourceRoots(env = process.env) {
  const dirs = [];
  for (const extra of String(env.ORBIT_SKILL_SOURCE_DIRS || '').split(':')) {
    if (extra.trim()) dirs.push(resolve(extra.trim()));
  }
  dirs.push(join(HERE, '..', 'skills'));
  return [...new Set(dirs)];
}

function readFrontMatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    if (excluded(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, base, out);
    else if (st.isFile()) out.push(relative(base, full));
  }
  return out;
}

/** Canonical package hash (CONTRACTS.md §6.4): one manifest line per regular
 *  file, sorted by POSIX relative path, each hashed as sha256(file bytes).
 *  Caches are excluded first, so importing a guard script in place cannot
 *  report a phantom upgrade. */
export function skillContentHash(dir) {
  const files = walk(dir).sort();
  const manifest = files.map((rel) => {
    const bytes = readFileSync(join(dir, rel));
    const hash = createHash('sha256').update(bytes).digest('hex');
    return `${rel.split(/[\\/]/).join('/')}\0${hash}\n`;
  }).join('');
  return `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
}

export function inspectSkill(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const fm = readFrontMatter(text);
  const version = (text.match(/^\s*version:\s*["']?([0-9]+\.[0-9]+\.[0-9]+)["']?\s*$/m) || [])[1] || null;
  return {
    path: dir,
    name: fm.name || null,
    description: fm.description || null,
    version,
    contentHash: skillContentHash(dir),
  };
}

/** Find an installed skill by its declared `name`. */
export function findSkill(skill, roots) {
  for (const root of roots) {
    const direct = join(root, skill);
    if (existsSync(join(direct, 'SKILL.md'))) {
      const info = inspectSkill(direct);
      if (info && (!info.name || info.name === skill)) return info;
    }
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root)) {
      const candidate = join(root, entry);
      if (!statSync(candidate).isDirectory()) continue;
      if (!existsSync(join(candidate, 'SKILL.md'))) continue;
      const info = inspectSkill(candidate);
      if (info?.name === skill) return info;
    }
  }
  return null;
}

function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (excluded(name)) continue;
    const src = join(from, name);
    const dest = join(to, name);
    const st = statSync(src);
    if (st.isDirectory()) copyTree(src, dest);
    else if (st.isFile()) copyFileSync(src, dest);
  }
}

/** Install a bundled skill when it is absent. An existing package is never
 *  overwritten: a local edit is the user's, and upgrades require an explicit
 *  hash comparison by the upgrade path. */
export function installSkillIfMissing({ skill, runtime, env = process.env, home = homedir() }) {
  const destRoots = skillRoots(runtime, env, home);
  const installed = findSkill(skill, destRoots);
  if (installed) return { ...installed, installedNow: false };
  for (const source of skillSourceRoots(env)) {
    const pkg = join(source, skill);
    if (!existsSync(join(pkg, 'SKILL.md'))) continue;
    const info = inspectSkill(pkg);
    if (!info || (info.name && info.name !== skill)) continue;
    const dest = join(destRoots[0], skill);
    copyTree(pkg, dest);
    return { ...inspectSkill(dest), installedNow: true };
  }
  return null;
}

// --------------------------------------------------------- run classification ---

/** Map the runtime's own run/delivery facts onto the product's vocabulary.
 *
 *  The runtime can prove: whether the run happened, whether it failed, whether
 *  the agent deliberately stayed silent, and what happened to chat delivery.
 *  It cannot prove that *Orbit* received a finding — only Orbit's own object
 *  store can claim `published`, so this function never returns it. */
export function classifyRun({ status, delivered, deliveryStatus, silent, hasOutput, ran = true }) {
  if (!ran) return { lastStatus: 'none', lastResult: null, lastDelivery: null };

  const s = String(status || '').toLowerCase();
  const lastStatus = s === 'ok' || s === 'completed' ? 'ok'
    : ['error', 'failed', 'interrupted', 'blocked_config'].includes(s) ? 'error'
      : 'none';
  if (lastStatus === 'none' && !deliveryStatus && !silent) {
    // A row with a run time but no outcome yet: report "no verdict", not "ok".
    return { lastStatus: 'none', lastResult: null, lastDelivery: null };
  }

  const d = String(deliveryStatus || '').toLowerCase();
  let lastDelivery;
  if (delivered === true || d === 'delivered') lastDelivery = 'delivered';
  else if (d === 'failed' || d === 'error') lastDelivery = 'failed';
  else if (d === 'suppressed' || d === 'not-requested' || d === 'not_requested') lastDelivery = 'not_requested';
  else lastDelivery = 'unknown';

  let lastResult;
  if (lastStatus === 'error') lastResult = 'other';
  else if (silent === true) lastResult = 'abstained';
  else if (hasOutput === false) lastResult = 'no_output';
  else if (hasOutput === true) lastResult = 'other';
  else lastResult = null;
  return { lastStatus, lastResult, lastDelivery };
}

// ----------------------------------------------------------------- adoption ---
//
// An adopted workflow is one the person already scheduled. Orbit reads it and
// registers it; it never writes to it. Identity is the runtime's own job id.
// Because a job id alone says nothing about *which* schedule that id now holds
// (a person can edit their job, and every later registration must not silently
// claim the new behaviour), adoption also records a fingerprint of the job's
// content at the moment it was registered. A mismatch is reported as drift —
// never repaired, because the schedule is the person's.

export const ADOPTION_SCHEMA = 'orbit.workflow_adoption/v1';

/** Stable JSON: key order must not change a fingerprint. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** The content of a native job that adoption pins: what it runs and when.
 *  Volatile scheduler state (last run, next run, enabled) is deliberately absent —
 *  a run or a pause must not look like the workflow changed. */
export function adoptionFingerprint(job) {
  const text = String(job?.prompt ?? job?.payloadMessage ?? '');
  const content = {
    schema: ADOPTION_SCHEMA,
    name: String(job?.name || ''),
    description: String(job?.description || ''),
    declarationKey: String(job?.declarationKey || ''),
    cron: String(job?.schedule?.expr || ''),
    timezone: String(job?.schedule?.timezone || ''),
    messageHash: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    skills: Array.isArray(job?.skills) ? job.skills.map(String).sort() : [],
  };
  return `sha256:${createHash('sha256').update(canonicalJson(content)).digest('hex')}`;
}

export function adoptionDrift(observedJob, fingerprint) {
  if (!observedJob) return 'job_missing';
  if (fingerprint && adoptionFingerprint(observedJob) !== fingerprint) return 'job_changed';
  return null;
}

// ------------------------------------------------- pre-existing schedules ---
//
// Duplicate prevention used to be marker-scoped: `findOwnedAll` can only see
// schedules this adapter created, so a loop the person already ran by hand (or
// with another tool) was invisible. Installing next to it produced two loops on
// the same cadence and the person was never told.
//
// The scan below looks at *every* native job, not only Orbit's, and separates:
//   - this installation's job            → the idempotent edit target
//   - a job carrying another Orbit marker → Orbit-owned; reported, not a conflict
//   - a job with no Orbit marker at all   → a personal automation; a collision
//     needs an explicit keep-both / replace decision before anything is written.
//
// It is a read-only pass. Nothing is created, edited, paused or removed here.

const WEEK_MINUTES = 7 * 24 * 60;

/** Expand one 5-field cron expression. Returns null for anything not understood
 *  (six fields, names, @macros) so the caller can say "could not compare"
 *  instead of guessing. */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minS, hourS, domS, monS, dowS] = parts;
  const field = (text, min, max) => {
    const out = new Set();
    for (const chunk of text.split(',')) {
      const m = chunk.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
      if (!m) return null;
      const step = m[2] ? Number(m[2]) : 1;
      if (!Number.isFinite(step) || step < 1) return null;
      let lo;
      let hi;
      if (m[1] === '*') { lo = min; hi = max; }
      else if (m[1].includes('-')) {
        const [a, b] = m[1].split('-').map(Number);
        lo = a; hi = b;
      } else { lo = Number(m[1]); hi = lo; }
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) return null;
      for (let v = lo; v <= hi; v += step) out.add(v);
    }
    return out.size ? out : null;
  };
  const minutes = field(minS, 0, 59);
  const hours = field(hourS, 0, 23);
  const doms = field(domS, 1, 31);
  const months = field(monS, 1, 12);
  const dowsRaw = field(dowS, 0, 7);
  if (!minutes || !hours || !doms || !months || !dowsRaw) return null;
  const dows = new Set([...dowsRaw].map((d) => (d === 7 ? 0 : d)));
  return { minutes, hours, doms, months, dows, restrictedDom: domS !== '*', restrictedDow: dowS !== '*' };
}

function zonedParts(ms, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC', hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const p = {};
    for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
    return {
      year: Number(p.year), month: Number(p.month), day: Number(p.day),
      hour: Number(p.hour) % 24, minute: Number(p.minute), dow: dow < 0 ? 0 : dow,
    };
  } catch { return null; }
}

function timezoneOffsetMs(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  if (!p) return null;
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return wall - Math.floor(ms / 60_000) * 60_000;
}

/** The local wall-clock instants a cron fires at, as minutes within a week
 *  (dow * 1440 + hour * 60 + minute). Used to compare two schedules that share a
 *  timezone, where "same cadence" means the same local clock time. */
export function cronWeeklySlots(expr, timezone = 'UTC') {
  const cron = parseCron(expr);
  if (!cron) return null;
  const slots = new Set();
  for (const dow of cron.dows) {
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) slots.add(dow * 1440 + hour * 60 + minute);
    }
  }
  return [...slots].sort((a, b) => a - b);
}

/** Absolute UTC instants the cron fires at, projected over one fixed 28-day
 *  window so the comparison does not depend on when the scan runs. Two windows
 *  (winter and summer) are used so a DST offset cannot hide an overlap. */
export function cronUtcInstants(expr, timezone = 'UTC', { anchors = ['2027-01-04T00:00:00.000Z', '2027-07-05T00:00:00.000Z'], days = 28 } = {}) {
  const cron = parseCron(expr);
  if (!cron) return null;
  const out = [];
  for (const anchor of anchors) {
    const start = Date.parse(anchor);
    const first = zonedParts(start, timezone);
    if (!first) return null;
    for (let i = 0; i < days; i++) {
      // Advance by local calendar days, ignoring the offset: only y/m/d is needed.
      const day = new Date(Date.UTC(first.year, first.month - 1, first.day + i));
      const y = day.getUTCFullYear();
      const mo = day.getUTCMonth() + 1;
      const d = day.getUTCDate();
      const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
      if (!cron.months.has(mo)) continue;
      if (cron.restrictedDow && !cron.dows.has(dow)) continue;
      if (cron.restrictedDom && !cron.doms.has(d)) continue;
      for (const hour of cron.hours) {
        for (const minute of cron.minutes) {
          const guess = Date.UTC(y, mo - 1, d, hour, minute);
          let offset = timezoneOffsetMs(guess, timezone);
          if (offset === null) return null;
          let t = guess - offset;
          const offset2 = timezoneOffsetMs(t, timezone);
          if (offset2 !== null && offset2 !== offset) t = guess - offset2;
          const back = zonedParts(t, timezone);
          // A local time that does not exist (spring-forward gap) is skipped.
          if (!back || back.year !== y || back.month !== mo || back.day !== d
            || back.hour !== hour || back.minute !== minute) continue;
          out.push(t);
        }
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

function shortestGap(a, b) {
  let best = Infinity;
  for (const x of a) {
    for (const y of b) {
      const d = Math.abs(x - y);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Do two cron schedules fire at (nearly) the same time? Same timezone compares
 *  local clock time; different timezones compare absolute instants across a
 *  winter and a summer window. An expression that cannot be parsed returns
 *  `unconfirmed`, never a silent "no collision". */
export function cadenceMatch(a, b, { toleranceMinutes = 15 } = {}) {
  const left = { cron: String(a?.cron || a?.expr || ''), timezone: a?.timezone || 'UTC' };
  const right = { cron: String(b?.cron || b?.expr || ''), timezone: b?.timezone || 'UTC' };
  if (!left.cron || !right.cron) return { match: false, unconfirmed: true, basis: 'unknown' };
  const tolerance = toleranceMinutes * 60_000;
  if (left.timezone === right.timezone) {
    if (left.cron === right.cron) return { match: true, basis: 'identical', nearestMinutes: 0 };
    const l = cronWeeklySlots(left.cron, left.timezone);
    const r = cronWeeklySlots(right.cron, right.timezone);
    if (!l || !r) return { match: false, unconfirmed: true, basis: 'unknown' };
    let best = Infinity;
    for (const x of l) {
      for (const y of r) {
        const d = Math.min(Math.abs(x - y), WEEK_MINUTES - Math.abs(x - y));
        if (d < best) best = d;
      }
    }
    return { match: best <= toleranceMinutes, basis: 'local-clock', nearestMinutes: best };
  }
  const l = cronUtcInstants(left.cron, left.timezone);
  const r = cronUtcInstants(right.cron, right.timezone);
  if (!l || !r) return { match: false, unconfirmed: true, basis: 'unknown' };
  const gap = shortestGap(l, r);
  return { match: gap <= tolerance, basis: 'absolute', nearestMinutes: Math.round(gap / 60_000) };
}

// Words that carry no topic signal. Topic matching is deliberately narrow: it
// is a prompt to ask the person, not a claim that two loops are the same.
const TOPIC_STOPWORDS = new Set([
  'workflow', 'workflows', 'daily', 'weekly', 'monthly', 'hourly', 'schedule', 'scheduled',
  'run', 'runs', 'running', 'agent', 'orbit', 'skill', 'skills', 'task', 'tasks', 'auto',
  'automatic', 'cron', 'job', 'jobs', 'report', 'reports', 'summary', 'check', 'checks',
  'update', 'updates', 'review', 'reviews', 'notify', 'notification', 'email', 'morning',
  'evening', 'again', 'with', 'from', 'that', 'this', 'then', 'than', 'into', 'over',
  'your', 'their', 'them', 'they', 'what', 'when', 'where', 'which', 'will', 'would',
  'should', 'could', 'have', 'has', 'had', 'for', 'and', 'the', 'you', 'your', 'its',
  'all', 'any', 'each', 'one', 'two', 'per', 'day', 'week', 'month',
]);

const TOPIC_SYNONYMS = {
  strategist: ['strategy', 'strategic', 'strategize'],
  strategy: ['strategist', 'strategic'],
  curiosity: ['curious', 'inquiry', 'inquire', 'questions'],
  papercut: ['papercuts', 'friction', 'annoyance', 'annoyances', 'irritation', 'painpoint'],
  quick: ['quickly'],
  win: ['wins', 'winning'],
  wins: ['win', 'winning'],
  opportunity: ['opportunities'],
  opportunities: ['opportunity'],
};

function topicCanon(token) {
  let t = String(token || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!t) return '';
  if (t.length > 4 && t.endsWith('ies')) t = `${t.slice(0, -3)}y`;
  else if (t.length > 4 && t.endsWith('es') && !t.endsWith('ses')) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith('s')) t = t.slice(0, -1);
  return TOPIC_SYNONYMS[t]?.[0] || t;
}

function topicTokensOf(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !TOPIC_STOPWORDS.has(t))
    .map(topicCanon)
    .filter((t) => t.length >= 4 && !TOPIC_STOPWORDS.has(t));
}

/** The workflow's own topic signature: its skill name, label, prompt and any
 *  `topics` the definition declares. Only these tokens can make a foreign job
 *  look like the same loop. */
export function topicSignature({ skill = '', label = '', prompt = '', topics = [] } = {}) {
  // The identity first: a generic prompt ("Run the X workflow and publish…")
  // would otherwise contribute words like "publish" to every workflow's topic.
  const identity = [
    ...String(skill).split(/[^a-z0-9]+/i),
    ...String(label).split(/[^a-z0-9]+/i),
    ...(Array.isArray(topics) ? topics.flatMap((t) => String(t).split(/[^a-z0-9]+/i)) : []),
  ].filter((t) => t.length >= 4 && !TOPIC_STOPWORDS.has(t));
  const words = identity.length
    ? identity
    : String(prompt).split(/[^a-z0-9]+/i).filter((t) => t.length >= 4 && !TOPIC_STOPWORDS.has(t));
  return [...new Set(words.map(topicCanon))].filter((t) => t.length >= 4 && !TOPIC_STOPWORDS.has(t)).sort();
}

function distinctive(token) {
  return token.length >= 7 || Object.values(TOPIC_SYNONYMS).some((group) => group.includes(token));
}

/** One-line human description of a cron, used in the question shown to the user. */
export function describeCron(expr, timezone = '') {
  const cron = parseCron(expr);
  if (!cron) return `${expr}${timezone ? ` (${timezone})` : ''}`;
  const hh = [...cron.hours].sort((a, b) => a - b).map((h) => String(h).padStart(2, '0'));
  const mm = [...cron.minutes].sort((a, b) => a - b).map((m) => String(m).padStart(2, '0'));
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  let when;
  const oneTime = cron.hours.size === 1 && cron.minutes.size === 1;
  if (cron.hours.size === 24 && cron.minutes.size === 1 && cron.dows.size === 7 && !cron.restrictedDom) {
    when = 'every hour';
  } else if (oneTime && cron.dows.size === 7 && !cron.restrictedDom) {
    when = `every day at ${hh[0]}:${mm[0]}`;
  } else if (oneTime && !cron.restrictedDom && cron.dows.size <= 3 && cron.months.size === 12) {
    when = `${cron.dows.size === 1 ? 'every' : 'on'} ${[...cron.dows].sort((a, b) => a - b).map((d) => dayNames[d]).join(', ')} at ${hh[0]}:${mm[0]}`;
  } else {
    when = `on \`${expr}\``;
  }
  return timezone ? `${when} (${timezone})` : when;
}

/** Compare an Orbit installation against every native job. Pure: no runtime,
 *  no writes. Callers pass normalized jobs (see `foreignJobs` in the adapters). */
export function scanForConflicts({
  jobs = [], installationId = '', skill = '', label = '', prompt = '', cron = '', timezone = '', topics = [],
} = {}) {
  const wanted = { cron, timezone };
  const signature = topicSignature({ skill, label, prompt, topics });
  // The workflow's own two-word names ("quick wins", "personal strategist") are
  // phrases worth matching literally, not just as loose tokens.
  const wantedPhrase = String(label || skill || '').toLowerCase().replace(/[-_]+/g, ' ').trim();
  const phraseUsable = wantedPhrase.split(/\s+/).length >= 2;
  const signatureSet = new Set(signature);
  const conflicts = [];
  const informational = [];
  const uncomparable = [];

  for (const job of jobs) {
    const markers = Array.isArray(job.markers) ? job.markers : [];
    if (installationId && markers.includes(markerFor(installationId))) continue; // our own job
    const ownership = markers.length ? 'orbit' : 'personal';
    const cadence = cadenceMatch(wanted, { cron: job.schedule?.expr, timezone: job.schedule?.timezone || timezone });
    if (cadence.unconfirmed) uncomparable.push({ jobId: job.id, name: job.name, cron: job.schedule?.expr || null });

    const textTokens = new Set(topicTokensOf(job.text));
    const matched = [...signatureSet].filter((t) => textTokens.has(t));
    const strong = matched.filter(distinctive);
    // A two-word label ("quick wins", "personal strategist") matches as a phrase
    // even when its individual words are too common to be distinctive.
    const phraseHit = phraseUsable
      && String(job.text || '').toLowerCase().replace(/[-_]+/g, ' ').includes(wantedPhrase);
    const topicHit = phraseHit || strong.length > 0 || matched.length >= 2;
    if (!cadence.match && !topicHit) continue;

    const classes = [];
    if (cadence.match) classes.push('same_cadence');
    if (topicHit) classes.push('same_topic');
    const entry = {
      jobId: job.id,
      name: job.name || '',
      ownership,
      enabled: job.enabled !== false,
      scheduleCron: job.schedule?.expr || null,
      scheduleTimezone: job.schedule?.timezone || null,
      scheduleLabel: describeCron(job.schedule?.expr, job.schedule?.timezone || ''),
      classes,
      cadence: { basis: cadence.basis, nearestMinutes: cadence.nearestMinutes ?? null },
      topicTokens: matched,
      reason: cadence.match && topicHit
        ? 'runs at the same time and on the same topic'
        : cadence.match ? 'runs at the same time' : 'covers the same topic',
    };
    if (ownership === 'personal') conflicts.push(entry);
    else informational.push(entry);
  }

  const personal = conflicts;
  const names = personal.map((c) => `“${c.name || c.jobId}”`);
  const question = personal.length
    ? `Your agent already runs ${names.join(', ')} (${personal.map((c) => c.scheduleLabel).join('; ')}), `
      + `which ${personal.length === 1 ? 'collides' : 'collide'} with this workflow. `
      + 'Keep both (default) or replace the existing job? Nothing has been changed yet.'
    : null;
  return {
    scanned: jobs.length,
    conflicts: personal,
    informational,
    uncomparable,
    needsDecision: personal.length > 0,
    defaultDecision: 'keep-both',
    question,
    signature,
  };
}

/** The observation posted when a personal (non-Orbit) loop blocks the install.
 *  It is honest: the agent did read its scheduler, and nothing was scheduled for
 *  this installation yet. The diagnosis is what makes the product ask the
 *  question instead of showing a bare "schedule missing". Pure: callers pass the
 *  observation the adapter already produced. */
export function conflictObservation(observed, result) {
  return {
    ...observed,
    diagnosis: 'schedule_conflict',
    conflictSummary: result?.question || null,
    conflictDefault: result?.defaultDecision || 'keep-both',
    conflictJobIds: (result?.conflicts || []).map((c) => c.jobId),
  };
}

/** Normalize a decision from an action payload. `default` means "take the
 *  documented default", which is keep-both — never replace. */
export function resolveConflictDecision(value) {
  const v = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (v === 'replace') return 'replace';
  if (v === 'keep-both' || v === 'keepboth' || v === 'default' || v === 'keep') return 'keep-both';
  return null;
}

// ---------------------------------------------------------------- openclaw ---

function normalizeOpenClawJob(job) {
  const state = job?.state && typeof job.state === 'object' ? job.state : {};
  const sched = job?.schedule && typeof job.schedule === 'object' ? job.schedule : {};
  const runAtMs = job?.lastRunAtMs ?? state.lastRunAtMs;
  const deliveryStatus = job?.lastDeliveryStatus ?? state.lastDeliveryStatus ?? '';
  const delivered = job?.lastDelivered ?? state.lastDelivered;
  const status = job?.lastRunStatus ?? job?.lastStatus ?? state.lastRunStatus ?? state.lastStatus ?? '';
  const silent = state.lastRunSilent === true || state.silent === true;
  const ran = Number(runAtMs) > 0 || Boolean(status);
  const message = String(job?.payload?.message ?? '');
  return {
    id: String(job?.id || ''),
    name: String(job?.name || ''),
    description: String(job?.description || ''),
    declarationKey: String(job?.declarationKey || job?.declaration_key || ''),
    enabled: Boolean(job?.enabled),
    createdAtMs: Number(job?.createdAtMs || 0),
    schedule: {
      kind: String(sched.kind || ''),
      expr: String(sched.expr || ''),
      timezone: String(sched.tz || ''),
    },
    nextRunAt: iso(job?.nextRunAtMs ?? state.nextRunAtMs),
    lastRunAt: iso(runAtMs),
    ...classifyRun({
      status,
      delivered,
      deliveryStatus,
      silent,
      // Silence is the runtime's own statement that the agent chose not to
      // report. Without it, a completed run did produce output, but whether
      // that output reached Orbit is Orbit's evidence, not the scheduler's.
      hasOutput: silent ? false : (ran ? true : undefined),
      ran,
    }),
    lastError: String(job?.lastRunError ?? state.lastError ?? '') || null,
    runtimeStatus: String(job?.status ?? '') || null,
    payloadMessage: message,
  };
}

export function openclawAdapter(opts = {}) {
  const bin = opts.bin || 'openclaw';
  const rawRun = opts.run || ((args) => defaultRun(bin, args, opts.env));
  const run = async (args) => {
    try { return await rawRun(args); } catch (err) { throw asRuntimeUnavailable(err, args); }
  };
  const env = opts.env || process.env;
  const home = opts.home || homedir();

  async function listJobs() {
    const out = await run(['cron', 'list', '--json', '--all']);
    const parsed = jsonFrom(out);
    const jobs = Array.isArray(parsed) ? parsed : (parsed?.jobs || parsed?.result?.jobs || []);
    return jobs.map(normalizeOpenClawJob);
  }

  /** Every job that carries this installation's identity. OpenClaw's native
   *  declaration key is the strongest signal; the description marker survives a
   *  dashboard rename. */
  function findOwnedAll(jobs, installationId) {
    const marker = markerFor(installationId);
    return jobs.filter((j) => j.declarationKey === installationId
      || j.description.includes(marker)
      || j.name.includes(marker));
  }

  function findOwned(jobs, installationId) {
    const owned = findOwnedAll(jobs, installationId);
    if (!owned.length) return null;
    // Oldest wins so repeated installs converge on one stable native id.
    return owned.slice().sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || String(a.id).localeCompare(String(b.id)))[0];
  }

  /** Every Orbit marker a job carries, however it was written (the native
   *  declaration key, the description marker, or a dashboard rename). */
  function markersOf(job) {
    const out = [];
    if (job.declarationKey) out.push(markerFor(job.declarationKey));
    for (const text of [job.description, job.name, job.payloadMessage]) {
      for (const m of String(text || '').matchAll(/orbit-installation:([A-Za-z0-9_.:-]+)/g)) out.push(markerFor(m[1]));
    }
    return [...new Set(out)];
  }

  function foreignJobs(jobs) {
    return jobs.map((j) => ({
      id: j.id,
      name: j.name,
      enabled: j.enabled,
      schedule: j.schedule,
      text: [j.name, j.description, j.payloadMessage].filter(Boolean).join(' '),
      markers: markersOf(j),
    }));
  }

  async function scanConflicts(spec = {}) {
    const jobs = spec.jobs || await listJobs();
    return { runtimeKind: 'openclaw', ...scanForConflicts({ ...spec, jobs: foreignJobs(jobs) }) };
  }

  async function verify({ installationId, skill }) {
    const installed = findSkill(skill, skillRoots('openclaw', env, home));
    const skillEvidence = {
      skillPresent: Boolean(installed),
      skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
    };
    let jobs;
    try {
      jobs = await listJobs();
    } catch (err) {
      if (!(err instanceof RuntimeUnavailable)) throw err;
      return {
        adapterVersion: ADAPTER_VERSION,
        evidenceAt: new Date().toISOString(),
        runtimeKind: 'openclaw',
        observedFrom: 'runtime_cli',
        transport: { ok: false, code: err.code, message: err.message },
        diagnosis: err.code,
        ...skillEvidence,
        // Unknown, not "absent": the gateway could not be asked.
        schedulePresent: null,
        scheduleEnabled: false,
        scheduleCron: null,
        scheduleTimezone: null,
        runtimeJobId: null,
        nextRunAt: null,
        lastRunAt: null,
        lastStatus: null,
        lastError: err.message,
        lastResult: null,
        lastDelivery: null,
        runtimeStatus: 'unreachable',
      };
    }
    const owned = findOwnedAll(jobs, installationId);
    const job = findOwned(jobs, installationId);
    const diagnosis = !installed ? 'skill_package_missing'
      : owned.length > 1 ? 'schedule_duplicate' : null;
    return {
      adapterVersion: ADAPTER_VERSION,
      evidenceAt: new Date().toISOString(),
      runtimeKind: 'openclaw',
      observedFrom: 'runtime_cli',
      transport: { ok: true, code: null, message: null },
      diagnosis,
      ...skillEvidence,
      schedulePresent: Boolean(job),
      scheduleEnabled: Boolean(job?.enabled),
      scheduleCron: job?.schedule.expr || null,
      scheduleTimezone: job?.schedule.timezone || null,
      runtimeJobId: job?.id || null,
      // A disabled native job stores a next run it will not act on. Report no
      // next execution, and keep the stored value so nothing is hidden.
      nextRunAt: job?.enabled ? (job?.nextRunAt || null) : null,
      runtimeNextRunAt: job?.nextRunAt || null,
      lastRunAt: job?.lastRunAt || null,
      lastStatus: job?.lastStatus ?? 'none',
      lastError: job?.lastError || null,
      lastResult: job?.lastResult ?? null,
      lastDelivery: job?.lastDelivery ?? null,
      runtimeStatus: job?.runtimeStatus || null,
      duplicateJobIds: owned.length > 1 ? owned.slice(1).map((j) => j.id) : [],
    };
  }

  async function ensure({
    installationId, skill, label, prompt, cron, timezone, paused = false,
    conflictDecision, topics = [], adopted = false,
  }) {
    // Adopted work is never installed. Creating or editing a schedule here is the
    // one outcome registration exists to prevent.
    if (adopted) return { created: false, adopted: true, refused: 'adopted_workflow_is_never_installed', duplicatesRemoved: 0, job: null };
    if (!installationId || !cron || !timezone) throw new Error('installationId, cron and timezone are required');
    const marker = markerFor(installationId);
    const description = `${marker} · ${label || skill}`;
    let duplicatesRemoved = 0;

    let jobs = await listJobs();
    let owned = findOwnedAll(jobs, installationId);
    const conflictSpec = { installationId, skill, label, prompt, cron, timezone, topics };
    const scan = scanForConflicts({ ...conflictSpec, jobs: foreignJobs(jobs) });
    const decision = resolveConflictDecision(conflictDecision);

    // A personal loop on the same cadence or topic: ask before writing anything.
    // No decision means no native change at all — never a silent duplicate and
    // never a silent replacement.
    if (!owned.length && scan.needsDecision && !decision) {
      return {
        created: false,
        skillMissing: false,
        needsDecision: true,
        duplicatesRemoved: 0,
        job: null,
        conflicts: scan.conflicts,
        question: scan.question,
        defaultDecision: scan.defaultDecision,
        scanned: scan.scanned,
      };
    }

    const skillInfo = installSkillIfMissing({ skill, runtime: 'openclaw', env, home });
    if (!skillInfo) {
      // Do not create a schedule that cannot run.
      return {
        created: false, skillMissing: true, duplicatesRemoved: 0, job: null,
        conflicts: scan.conflicts, scanned: scan.scanned,
      };
    }
    // Collapse copies left by a crash between `add` and the follow-up read, or
    // by two bridges racing before the declaration key was honoured.
    if (owned.length > 1) {
      const keep = findOwned(jobs, installationId);
      for (const extra of owned.filter((j) => j.id !== keep.id)) {
        await run(['cron', 'rm', extra.id, '--json']);
        duplicatesRemoved += 1;
      }
      jobs = await listJobs();
      owned = findOwnedAll(jobs, installationId);
    }

    let job = owned[0] || null;
    if (job) {
      await run(['cron', 'edit', job.id,
        '--name', label || skill, '--description', description,
        '--cron', cron, '--tz', timezone, '--message', prompt]);
    } else {
      await run(['cron', 'add',
        '--name', label || skill,
        '--description', description,
        '--cron', cron,
        '--tz', timezone,
        '--message', prompt,
        '--session', 'isolated',
        '--declaration-key', installationId,
        '--json']);
      jobs = await listJobs();
      job = findOwned(jobs, installationId);
      if (!job) throw new Error('openclaw accepted the job but it was not found by its stable marker');
    }
    if (Boolean(job.enabled) !== !paused) {
      await run(['cron', paused ? 'disable' : 'enable', job.id, '--json']);
    }
    jobs = await listJobs();
    job = findOwned(jobs, installationId);

    // `replace` is the only path that touches a job this adapter does not own,
    // and it disables rather than deletes: a personal automation is the
    // person's record, and a disable is reversible from its own dashboard.
    let replaced = [];
    const replacementFailed = [];
    if (decision === 'replace') {
      for (const conflict of scan.conflicts.filter((c) => c.ownership === 'personal')) {
        const target = jobs.find((j) => j.id === conflict.jobId);
        if (!target) continue;
        if (!target.enabled) { replaced.push({ jobId: target.id, name: target.name, action: 'already-disabled' }); continue; }
        try {
          await run(['cron', 'disable', target.id, '--json']);
          const after = (await listJobs()).find((j) => j.id === target.id);
          if (after && after.enabled === false) replaced.push({ jobId: target.id, name: target.name, action: 'disabled' });
          else replacementFailed.push({ jobId: target.id, name: target.name, reason: 'still_enabled' });
        } catch (err) {
          replacementFailed.push({ jobId: target.id, name: target.name, reason: err.message });
        }
      }
    }
    return {
      created: true, skillMissing: false, duplicatesRemoved, job,
      scanned: scan.scanned,
      conflicts: scan.conflicts,
      informational: scan.informational,
      decision: decision || (scan.needsDecision ? 'keep-both' : null),
      defaultDecision: scan.defaultDecision,
      replaced,
      replacementFailed,
      question: scan.needsDecision ? scan.question : null,
    };
  }

  async function setEnabled(installationId, enabled) {
    const job = findOwned(await listJobs(), installationId);
    if (!job) return { ok: false, reason: 'not_installed' };
    await run(['cron', enabled ? 'enable' : 'disable', job.id, '--json']);
    const after = findOwned(await listJobs(), installationId);
    return { ok: Boolean(after) && after.enabled === Boolean(enabled), job: after };
  }

  async function remove(installationId) {
    const owned = findOwnedAll(await listJobs(), installationId);
    if (!owned.length) return { removed: true, alreadyGone: true, jobId: null, removedJobIds: [] };
    const kept = findOwned(await listJobs(), installationId);
    for (const job of owned) await run(['cron', 'rm', job.id, '--json']);
    const after = findOwnedAll(await listJobs(), installationId);
    return { removed: !after.length, alreadyGone: false, jobId: kept?.id || null, removedJobIds: owned.map((j) => j.id) };
  }

  async function runNow(installationId) {
    const job = findOwned(await listJobs(), installationId);
    if (!job) return { ok: false, reason: 'not_installed' };
    await run(['cron', 'run', job.id, '--json']);
    return { ok: true, jobId: job.id };
  }

  // --- adoption: read the person's own job, never write to it -----------------

  async function describeNative(nativeJobId) {
    const job = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    return { found: Boolean(job), job, fingerprint: job ? adoptionFingerprint(job) : null };
  }

  async function adopt({ nativeJobId, fingerprint, skill }) {
    const found = await describeNative(nativeJobId);
    if (!found.found) return { adopted: false, reason: 'native_job_not_found', writes: 0 };
    if (fingerprint && found.fingerprint !== fingerprint) {
      return { adopted: false, reason: 'native_job_changed', currentFingerprint: found.fingerprint, writes: 0 };
    }
    const installed = skill ? findSkill(skill, skillRoots('openclaw', env, home)) : null;
    return {
      adopted: true, writes: 0, adoptionSchema: ADOPTION_SCHEMA,
      nativeJobId: found.job.id, fingerprint: found.fingerprint,
      jobName: found.job.name, jobEnabled: found.job.enabled,
      schedule: found.job.schedule,
      skillPresent: Boolean(installed), skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
    };
  }

  async function verifyAdopted({ nativeJobId, fingerprint, skill }) {
    const installed = skill ? findSkill(skill, skillRoots('openclaw', env, home)) : null;
    const skillEvidence = {
      skillPresent: Boolean(installed),
      skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
    };
    let job;
    try {
      job = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    } catch (err) {
      if (!(err instanceof RuntimeUnavailable)) throw err;
      return {
        adapterVersion: ADAPTER_VERSION, evidenceAt: new Date().toISOString(),
        runtimeKind: 'openclaw', observedFrom: 'runtime_cli',
        transport: { ok: false, code: err.code, message: err.message },
        adopted: true, adoptionSchema: ADOPTION_SCHEMA, adoptionDrift: 'unknown',
        nativeJobId: String(nativeJobId), jobFingerprint: null,
        diagnosis: err.code, ...skillEvidence,
        schedulePresent: null, scheduleEnabled: false, scheduleCron: null, scheduleTimezone: null,
        runtimeJobId: null, nextRunAt: null, runtimeNextRunAt: null, lastRunAt: null,
        lastStatus: null, lastError: err.message, lastResult: null, lastDelivery: null,
        runtimeStatus: 'unreachable', duplicateJobIds: [],
      };
    }
    const drift = adoptionDrift(job, fingerprint);
    return {
      adapterVersion: ADAPTER_VERSION, evidenceAt: new Date().toISOString(),
      runtimeKind: 'openclaw', observedFrom: 'runtime_cli',
      transport: { ok: true, code: null, message: null },
      adopted: true, adoptionSchema: ADOPTION_SCHEMA, adoptionDrift: drift,
      nativeJobId: String(nativeJobId),
      jobFingerprint: job ? adoptionFingerprint(job) : null,
      diagnosis: drift === 'job_missing' ? 'native_job_missing'
        : drift === 'job_changed' ? 'native_job_changed' : null,
      ...skillEvidence,
      schedulePresent: Boolean(job), scheduleEnabled: Boolean(job?.enabled),
      scheduleCron: job?.schedule.expr || null, scheduleTimezone: job?.schedule.timezone || null,
      runtimeJobId: job?.id || null,
      nextRunAt: job?.enabled ? (job.nextRunAt || null) : null,
      runtimeNextRunAt: job?.nextRunAt || null,
      lastRunAt: job?.lastRunAt || null, lastStatus: job?.lastStatus ?? 'none',
      lastError: job?.lastError || null, lastResult: job?.lastResult ?? null,
      lastDelivery: job?.lastDelivery ?? null, runtimeStatus: job?.runtimeStatus || null,
      duplicateJobIds: [],
    };
  }

  async function setEnabledForJob(nativeJobId, enabled) {
    const job = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    if (!job) return { ok: false, reason: 'native_job_missing' };
    await run(['cron', enabled ? 'enable' : 'disable', job.id, '--json']);
    const after = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    return { ok: Boolean(after) && after.enabled === Boolean(enabled), job: after };
  }

  async function runNowForJob(nativeJobId) {
    const job = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    if (!job) return { ok: false, reason: 'native_job_missing' };
    await run(['cron', 'run', job.id, '--json']);
    return { ok: true, jobId: job.id };
  }

  /** Registration is an Orbit-side record. Unregistering must therefore delete
   *  nothing: the schedule is the person's and keeps running exactly as before. */
  async function unregister({ nativeJobId }) {
    const job = (await listJobs()).find((j) => j.id === String(nativeJobId)) || null;
    return {
      removed: false, unregistered: true, nativeJobPreserved: Boolean(job),
      jobId: job?.id || null, removedJobIds: [], writes: 0,
    };
  }

  return { kind: 'openclaw', listJobs, findOwned, findOwnedAll, scanConflicts, verify, ensure, setEnabled, remove, runNow, describeNative, adopt, verifyAdopted, setEnabledForJob, runNowForJob, unregister };
}

// ------------------------------------------------------------------ hermes ---

function hermesRoot(env = process.env, home = homedir()) {
  return env.HERMES_HOME || join(home, '.hermes');
}

function hermesJobsPath(env = process.env, home = homedir()) {
  return env.HERMES_JOBS_PATH || join(hermesRoot(env, home), 'cron', 'jobs.json');
}

function readHermesJobs(file) {
  if (!existsSync(file)) return [];
  const parsed = jsonFrom(readFileSync(file, 'utf8'));
  return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
}

// ---------------------------------------------------- scheduler readiness ---

/** Mirrors Hermes' own `cron status` liveness rules (cron/jobs.py,
 *  hermes_cli/cron.py, gateway/status.py) so Orbit can tell "a job row exists"
 *  apart from "the scheduler will actually fire it". Both are read from local
 *  files instead of spawning `hermes cron status`: a spawn on a fresh root would
 *  itself trigger the first-run provisioning this module is trying to measure.
 *
 *  Tri-state: true = proven live, false = nothing serves this profile (including
 *  a root with no scheduler store yet), null = the probe itself failed. Never
 *  guesses "not scheduled" from an unknown. */
const HERMES_TICKER_INTERVAL_SECONDS = 60; // cron/jobs.py TICKER_INTERVAL_SECONDS
const HERMES_HEARTBEAT_FRESH_SECONDS = HERMES_TICKER_INTERVAL_SECONDS * 3 + 20;

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export function hermesSchedulerReadiness(root) {
  const cronDir = join(root, 'cron');
  const storePresent = existsSync(join(cronDir, 'jobs.json'))
    || existsSync(join(cronDir, 'ticker_heartbeat'))
    || existsSync(join(root, 'cron', 'jobs.db'));
  const evidence = [];

  // 1) The ticker heartbeat the scheduler loop writes: "<epoch> <pid>". Hermes
  //    treats a fresh stamp as proof only when the writer process is still
  //    running (a killed ticker's stamp stays fresh for ~3 minutes).
  try {
    const fields = readFileSync(join(cronDir, 'ticker_heartbeat'), 'utf8').trim().split(/\s+/);
    const stamp = Number(fields[0]);
    if (Number.isFinite(stamp)) {
      const age = Math.max(0, Date.now() / 1000 - stamp);
      const pid = fields[1] ? Number(fields[1]) : null;
      const fresh = age <= HERMES_HEARTBEAT_FRESH_SECONDS;
      evidence.push(`ticker heartbeat ${Math.round(age)}s ago${pid ? ` (writer pid ${pid}${processAlive(pid) ? ' alive' : ' not running'})` : ' (no writer pid)'}`);
      if (fresh && pid && processAlive(pid)) {
        return { ready: true, evidence: evidence.join('; ') };
      }
    }
  } catch { /* no heartbeat */ }

  // 2) The gateway runtime lock is held for exactly the gateway's lifetime.
  try {
    const raw = readFileSync(join(root, 'gateway.lock'), 'utf8').trim();
    const record = jsonFrom(raw);
    const pid = Number(record?.pid ?? raw);
    if (processAlive(pid)) {
      evidence.push(`gateway lock held by pid ${pid}`);
      return { ready: true, evidence: evidence.join('; ') };
    }
  } catch { /* no lock */ }

  if (!storePresent) {
    evidence.push('no cron store and no live scheduler has served this profile yet');
    return { ready: false, evidence: evidence.join('; ') };
  }
  evidence.push('no gateway serves this profile and no fresh ticker heartbeat');
  return { ready: false, evidence: evidence.join('; ') };
}

let sqliteModule;
function sqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = globalThis.__ORBIT_SQLITE__ || requireFromHere('node:sqlite');
  } catch {
    sqliteModule = null; // Node 20: the ledgers are simply not consulted.
  }
  return sqliteModule;
}

/** The durable execution and delivery ledgers Hermes writes beside jobs.json.
 *  Read read-only and defensively: an older layout degrades to "unknown"
 *  rather than failing verification. */
function readHermesLedgers(root, opts = {}) {
  const out = { executions: [], deliveries: [] };
  const mod = opts.sqlite || sqlite();
  if (!mod?.DatabaseSync) return out;
  const openReadOnly = (file, table) => {
    if (!existsSync(file)) return [];
    let db;
    try {
      db = new mod.DatabaseSync(file, { readOnly: true });
      return db.prepare(`SELECT * FROM ${table}`).all();
    } catch {
      return [];
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  };
  out.executions = openReadOnly(join(root, 'cron', 'executions.db'), 'executions');
  out.deliveries = openReadOnly(join(root, 'cron', 'deliveries.db'), 'deliveries');
  return out;
}

function latestRunFor(jobId, ledgers) {
  const rows = ledgers.executions.filter((e) => String(e.job_id) === String(jobId));
  if (!rows.length) return null;
  rows.sort((a, b) => String(b.finished_at || b.claimed_at || '').localeCompare(String(a.finished_at || a.claimed_at || '')));
  return rows[0];
}

function deliveryFor(executionId, ledgers) {
  if (!executionId) return null;
  return ledgers.deliveries.find((d) => String(d.execution_id) === String(executionId)) || null;
}

function normalizeHermesJob(job, ledgers = { executions: [], deliveries: [] }) {
  const sched = job?.schedule && typeof job.schedule === 'object' ? job.schedule : {};
  const execution = latestRunFor(job?.id, ledgers);
  const delivery = deliveryFor(execution?.id, ledgers);
  const explicitLastRun = isoString(job?.last_run_at);
  const hasRun = Boolean(explicitLastRun) || Boolean(execution);
  const status = String(job?.last_status || execution?.status || '');
  const silent = job?.last_run_silent === true;
  const deliveryStatus = String(
    delivery?.status
    || (job?.last_delivery_error ? 'failed' : '')
    || (job?.deliver === 'local' ? 'not-requested' : '')
    || '',
  );
  return {
    id: String(job?.id || ''),
    name: String(job?.name || ''),
    prompt: String(job?.prompt || ''),
    skills: Array.isArray(job?.skills) ? job.skills.map(String) : [],
    enabled: Boolean(job?.enabled) && String(job?.state || '') !== 'paused',
    createdAt: isoString(job?.created_at),
    schedule: {
      kind: String(sched.kind || 'cron'),
      expr: String(sched.expr || job?.schedule_display || ''),
      timezone: String(job?.timezone || sched.timezone || ''),
    },
    nextRunAt: isoString(job?.next_run_at),
    lastRunAt: explicitLastRun || isoString(execution?.finished_at),
    ...classifyRun({
      status: hasRun ? status : '',
      deliveryStatus,
      silent,
      hasOutput: hasRun && !silent ? true : hasRun ? false : undefined,
    }),
    lastError: String(job?.last_error || execution?.error || job?.last_delivery_error || '') || null,
    runtimeStatus: String(job?.state || '') || null,
    deliver: job?.deliver || null,
    executionStatus: execution?.status || null,
  };
}

export function hermesAdapter(opts = {}) {
  const bin = opts.bin || 'hermes';
  const rawRun = opts.run || ((args, timeoutMs) => defaultRun(bin, args, opts.env, timeoutMs));
  const run = async (args, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) => {
    try { return await rawRun(args, timeoutMs); } catch (err) { throw asRuntimeUnavailable(err, args); }
  };
  const env = opts.env || process.env;
  const home = opts.home || homedir();
  const root = hermesRoot(env, home);
  const jobsPath = opts.jobsPath || hermesJobsPath(env, home);
  const readJobs = opts.readJobs || (() => readHermesJobs(jobsPath));
  const readLedgers = opts.readLedgers || (() => readHermesLedgers(root, { sqlite: opts.sqlite }));

  function findOwnedAll(jobs, installationId, ledgers) {
    const marker = markerFor(installationId);
    const led = ledgers || readLedgers();
    return jobs.map((j) => normalizeHermesJob(j, led))
      .filter((j) => j.prompt.includes(marker) || j.name.includes(marker));
  }

  function findOwned(jobs, installationId) {
    const owned = findOwnedAll(jobs, installationId);
    if (!owned.length) return null;
    return owned.slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)))[0];
  }

  function markersOf(job) {
    const out = [];
    for (const text of [job.prompt, job.name]) {
      for (const m of String(text || '').matchAll(/orbit-installation:([A-Za-z0-9_.:-]+)/g)) out.push(markerFor(m[1]));
    }
    return [...new Set(out)];
  }

  function foreignJobs(rawJobs, ledgers) {
    const led = ledgers || readLedgers();
    return rawJobs.map((raw) => {
      const job = normalizeHermesJob(raw, led);
      return {
        id: job.id,
        name: job.name,
        enabled: job.enabled,
        schedule: job.schedule,
        text: [job.name, job.prompt].filter(Boolean).join(' '),
        markers: markersOf(job),
      };
    });
  }

  async function scanConflicts(spec = {}) {
    const raw = spec.jobs || readJobs();
    const jobs = foreignJobs(raw);
    return { runtimeKind: 'hermes', ...scanForConflicts({ ...spec, jobs }) };
  }

  async function verify({ installationId, skill }) {
    const installed = findSkill(skill, skillRoots('hermes', env, home));
    const ledgers = readLedgers();
    const jobs = readJobs();
    const owned = jobs.map((j) => normalizeHermesJob(j, ledgers))
      .filter((j) => j.prompt.includes(markerFor(installationId)) || j.name.includes(markerFor(installationId)));
    const job = owned[0] || null;
    const skillBound = Boolean(job && skill && job.skills.includes(skill));
    // "A job row exists" is not the same as "the scheduler will fire it": a
    // fresh root can hold jobs.json with no gateway/ticker serving the profile.
    const readiness = hermesSchedulerReadiness(root);
    return {
      adapterVersion: ADAPTER_VERSION,
      evidenceAt: new Date().toISOString(),
      runtimeKind: 'hermes',
      observedFrom: 'runtime_store',
      transport: { ok: true, code: null, message: null },
      diagnosis: !installed ? 'skill_package_missing'
        : owned.length > 1 ? 'schedule_duplicate'
          : job && !skillBound ? 'skill_not_bound' : null,
      skillPresent: Boolean(installed),
      skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
      skillBoundToJob: skillBound,
      schedulePresent: Boolean(job),
      scheduleEnabled: Boolean(job?.enabled),
      scheduleCron: job?.schedule.expr || null,
      // Tri-state proof that a live scheduler will actually fire this job.
      schedulerReady: readiness.ready,
      schedulerEvidence: readiness.evidence,
      // Omitted job timezone means "inherit the profile timezone"; the adapter
      // runs on the same host, so its zone is the honest observed value.
      scheduleTimezone: job?.schedule.timezone || (job ? hostTimezone() : null),
      runtimeJobId: job?.id || null,
      // Hermes keeps the stored next run while a job is paused; a paused job has
      // no upcoming execution, so the product-facing value is null and the
      // stored one is still passed along.
      nextRunAt: job?.enabled ? (job?.nextRunAt || null) : null,
      runtimeNextRunAt: job?.nextRunAt || null,
      lastRunAt: job?.lastRunAt || null,
      lastStatus: job?.lastStatus ?? 'none',
      lastError: job?.lastError || null,
      lastResult: job?.lastResult ?? null,
      lastDelivery: job?.lastDelivery ?? null,
      runtimeStatus: job?.runtimeStatus || null,
      duplicateJobIds: owned.length > 1 ? owned.slice(1).map((j) => j.id) : [],
    };
  }

  async function ensure({
    installationId, skill, label, prompt, cron, timezone, paused = false,
    conflictDecision, topics = [], adopted = false,
  }) {
    if (adopted) return { created: false, adopted: true, refused: 'adopted_workflow_is_never_installed', duplicatesRemoved: 0, job: null };
    if (!installationId || !cron || !timezone) throw new Error('installationId, cron and timezone are required');
    // A store that does not exist yet means this call will also make the runtime
    // do its one-time first-run provisioning. Give that call the provisioning
    // budget instead of the ordinary deadline, or the install fails on day one
    // and only the retry succeeds.
    const firstRun = !existsSync(jobsPath);
    const budget = firstRun ? FIRST_RUN_COMMAND_TIMEOUT_MS : DEFAULT_COMMAND_TIMEOUT_MS;
    const marker = markerFor(installationId);
    const markedPrompt = `${prompt}\n\n[${marker}]`;
    const name = `${label || skill} (Orbit)`;
    let duplicatesRemoved = 0;

    let jobs = readJobs();
    let owned = findOwnedAll(jobs, installationId);
    const conflictSpec = { installationId, skill, label, prompt, cron, timezone, topics };
    const scan = scanForConflicts({ ...conflictSpec, jobs: foreignJobs(jobs) });
    const decision = resolveConflictDecision(conflictDecision);

    if (!owned.length && scan.needsDecision && !decision) {
      return {
        created: false,
        skillMissing: false,
        needsDecision: true,
        duplicatesRemoved: 0,
        job: null,
        conflicts: scan.conflicts,
        question: scan.question,
        defaultDecision: scan.defaultDecision,
        scanned: scan.scanned,
      };
    }

    const skillInfo = installSkillIfMissing({ skill, runtime: 'hermes', env, home });
    if (!skillInfo) {
      return {
        created: false, skillMissing: true, duplicatesRemoved: 0, job: null,
        conflicts: scan.conflicts, scanned: scan.scanned,
      };
    }
    if (owned.length > 1) {
      const keep = findOwned(jobs, installationId);
      for (const extra of owned.filter((j) => j.id !== keep.id)) {
        await run(['cron', 'remove', extra.id]);
        duplicatesRemoved += 1;
      }
      jobs = readJobs();
      owned = findOwnedAll(jobs, installationId);
    }

    let job = owned[0] || null;
    if (job) {
      await run(['cron', 'edit', job.id,
        '--schedule', cron, '--timezone', timezone, '--prompt', markedPrompt,
        '--name', name, '--skill', skill]);
    } else {
      // `--skill` binds the job to the installed package in the scheduler's own
      // record, so verification can prove the pairing rather than infer it from
      // prompt text.
      await run(['cron', 'create', cron, markedPrompt,
        '--name', name, '--timezone', timezone, '--skill', skill, '--deliver', 'local'], budget);
      job = findOwned(readJobs(), installationId);
      if (!job) throw new Error('hermes accepted the job but it was not found by its stable marker');
    }
    if (paused && job.enabled) await run(['cron', 'pause', job.id]);
    else if (!paused && !job.enabled) await run(['cron', 'resume', job.id]);
    job = findOwned(readJobs(), installationId);

    // `replace` disables, never deletes: a personal job is the person's record,
    // and `hermes cron resume <id>` restores it without a reinstall.
    let replaced = [];
    const replacementFailed = [];
    if (decision === 'replace') {
      for (const conflict of scan.conflicts.filter((c) => c.ownership === 'personal')) {
        const target = readJobs().map((j) => normalizeHermesJob(j, readLedgers())).find((j) => j.id === conflict.jobId);
        if (!target) continue;
        if (!target.enabled) { replaced.push({ jobId: target.id, name: target.name, action: 'already-disabled' }); continue; }
        try {
          await run(['cron', 'pause', target.id]);
          const after = readJobs().map((j) => normalizeHermesJob(j, readLedgers())).find((j) => j.id === target.id);
          if (after && after.enabled === false) replaced.push({ jobId: target.id, name: target.name, action: 'paused' });
          else replacementFailed.push({ jobId: target.id, name: target.name, reason: 'still_enabled' });
        } catch (err) {
          replacementFailed.push({ jobId: target.id, name: target.name, reason: err.message });
        }
      }
    }
    return {
      created: true, skillMissing: false, duplicatesRemoved, job,
      scanned: scan.scanned,
      conflicts: scan.conflicts,
      informational: scan.informational,
      decision: decision || (scan.needsDecision ? 'keep-both' : null),
      defaultDecision: scan.defaultDecision,
      replaced,
      replacementFailed,
      question: scan.needsDecision ? scan.question : null,
    };
  }

  async function setEnabled(installationId, enabled) {
    const job = findOwned(readJobs(), installationId);
    if (!job) return { ok: false, reason: 'not_installed' };
    await run(['cron', enabled ? 'resume' : 'pause', job.id]);
    const after = findOwned(readJobs(), installationId);
    return { ok: Boolean(after) && after.enabled === Boolean(enabled), job: after };
  }

  async function remove(installationId) {
    const owned = findOwnedAll(readJobs(), installationId);
    if (!owned.length) return { removed: true, alreadyGone: true, jobId: null, removedJobIds: [] };
    for (const job of owned) await run(['cron', 'remove', job.id]);
    return {
      removed: !findOwnedAll(readJobs(), installationId).length,
      alreadyGone: false,
      jobId: owned[0].id,
      removedJobIds: owned.map((j) => j.id),
    };
  }

  async function runNow(installationId) {
    const job = findOwned(readJobs(), installationId);
    if (!job) return { ok: false, reason: 'not_installed' };
    await run(['cron', 'run', job.id]);
    return { ok: true, jobId: job.id };
  }

  // --- adoption: read the person's own job, never write to it -----------------

  function nativeById(nativeJobId) {
    const ledgers = readLedgers();
    const raw = readJobs().find((j) => String(j.id) === String(nativeJobId)) || null;
    return raw ? normalizeHermesJob(raw, ledgers) : null;
  }

  async function describeNative(nativeJobId) {
    const job = nativeById(nativeJobId);
    return { found: Boolean(job), job, fingerprint: job ? adoptionFingerprint(job) : null };
  }

  async function adopt({ nativeJobId, fingerprint, skill }) {
    const job = nativeById(nativeJobId);
    if (!job) return { adopted: false, reason: 'native_job_not_found', writes: 0 };
    const current = adoptionFingerprint(job);
    if (fingerprint && current !== fingerprint) {
      return { adopted: false, reason: 'native_job_changed', currentFingerprint: current, writes: 0 };
    }
    const installed = skill ? findSkill(skill, skillRoots('hermes', env, home)) : null;
    return {
      adopted: true, writes: 0, adoptionSchema: ADOPTION_SCHEMA,
      nativeJobId: job.id, fingerprint: current, jobName: job.name, jobEnabled: job.enabled,
      schedule: job.schedule,
      skillPresent: Boolean(installed), skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
    };
  }

  async function verifyAdopted({ nativeJobId, fingerprint, skill }) {
    const installed = skill ? findSkill(skill, skillRoots('hermes', env, home)) : null;
    const job = nativeById(nativeJobId);
    const drift = adoptionDrift(job, fingerprint);
    return {
      adapterVersion: ADAPTER_VERSION, evidenceAt: new Date().toISOString(),
      runtimeKind: 'hermes', observedFrom: 'runtime_store',
      transport: { ok: true, code: null, message: null },
      adopted: true, adoptionSchema: ADOPTION_SCHEMA, adoptionDrift: drift,
      nativeJobId: String(nativeJobId),
      jobFingerprint: job ? adoptionFingerprint(job) : null,
      diagnosis: drift === 'job_missing' ? 'native_job_missing'
        : drift === 'job_changed' ? 'native_job_changed' : null,
      skillPresent: Boolean(installed),
      skillVersion: installed?.version || null,
      skillContentHash: installed?.contentHash || null,
      skillBoundToJob: Boolean(job && installed && job.skills.includes(skill)),
      schedulePresent: Boolean(job), scheduleEnabled: Boolean(job?.enabled),
      scheduleCron: job?.schedule.expr || null,
      scheduleTimezone: job?.schedule.timezone || (job ? hostTimezone() : null),
      runtimeJobId: job?.id || null,
      nextRunAt: job?.enabled ? (job?.nextRunAt || null) : null,
      runtimeNextRunAt: job?.nextRunAt || null,
      lastRunAt: job?.lastRunAt || null, lastStatus: job?.lastStatus ?? 'none',
      lastError: job?.lastError || null, lastResult: job?.lastResult ?? null,
      lastDelivery: job?.lastDelivery ?? null, runtimeStatus: job?.runtimeStatus || null,
      duplicateJobIds: [],
    };
  }

  async function setEnabledForJob(nativeJobId, enabled) {
    const job = nativeById(nativeJobId);
    if (!job) return { ok: false, reason: 'native_job_missing' };
    await run(['cron', enabled ? 'resume' : 'pause', job.id]);
    const after = nativeById(nativeJobId);
    return { ok: Boolean(after) && after.enabled === Boolean(enabled), job: after };
  }

  async function runNowForJob(nativeJobId) {
    const job = nativeById(nativeJobId);
    if (!job) return { ok: false, reason: 'native_job_missing' };
    await run(['cron', 'run', job.id]);
    return { ok: true, jobId: job.id };
  }

  async function unregister({ nativeJobId }) {
    const job = nativeById(nativeJobId);
    return {
      removed: false, unregistered: true, nativeJobPreserved: Boolean(job),
      jobId: job?.id || null, removedJobIds: [], writes: 0,
    };
  }

  return {
    kind: 'hermes', root, jobsPath,
    listJobs: async () => readJobs().map((j) => normalizeHermesJob(j, readLedgers())),
    findOwned, findOwnedAll, scanConflicts, verify, ensure, setEnabled, remove, runNow,
    describeNative, adopt, verifyAdopted, setEnabledForJob, runNowForJob, unregister,
  };
}

export function adapterFor(kind, opts = {}) {
  return kind === 'hermes' ? hermesAdapter(opts) : openclawAdapter(opts);
}

export function inferRuntime(env = process.env) {
  const explicit = String(env.ORBIT_WORKFLOW_RUNTIME || '').toLowerCase();
  if (explicit === 'hermes' || explicit === 'openclaw') return explicit;
  const cmd = String(env.ORBIT_AGENT_CMD || '').toLowerCase();
  if (cmd.includes('hermes')) return 'hermes';
  return 'openclaw';
}

// ------------------------------------------------------------ reconcile ---

/** The native cron expression for a desired configuration. Orbit reports this
 *  as the request; the runtime's reported next run remains authoritative. */
export function cronForDesired(desired = {}) {
  if (desired.cron) return String(desired.cron);
  const time = String(desired.time || '07:30');
  const [h, m] = time.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  if (desired.frequency === 'weekly') return `${m} ${h} * * ${Number(desired.weekday ?? 1)}`;
  return `${m} ${h} * * *`;
}

/** Desired (Orbit) vs observed (runtime). Same codes the product surface uses,
 *  so a divergence the adapter reports and a divergence the product shows
 *  cannot drift apart. `verify` is the authority; this is for repair decisions
 *  and for the operator CLI. */
export function reconcile({ desired = {}, observed = {} } = {}) {
  const reasons = [];
  const add = (code, message) => reasons.push({ code, message });
  const scheduleKnown = observed.schedulePresent !== null && observed.schedulePresent !== undefined;

  if (observed.diagnosis === 'runtime_unreachable') {
    add('agent_runtime_unreachable', 'The agent could not reach its own scheduler.');
    return { status: 'pending', reasons };
  }
  if (observed.diagnosis === 'runtime_timeout') {
    add('agent_runtime_timeout', 'The agent’s scheduler did not answer in time.');
    return { status: 'pending', reasons };
  }
  if (observed.diagnosis === 'runtime_unauthorized') {
    add('agent_credentials_rejected', 'The agent could not authenticate to its scheduler.');
    return { status: 'pending', reasons };
  }
  if (!observed.skillPresent) add('skill_missing', 'The workflow skill is not installed on your agent.');

  if (!scheduleKnown) {
    if (observed.skillPresent) add('schedule_unconfirmed', 'The agent could not report its native scheduler state.');
    return { status: 'pending', reasons };
  }
  if (!observed.schedulePresent) {
    add('schedule_missing', 'No matching schedule exists in your agent’s native scheduler.');
    return { status: reasons.length ? 'diverged' : 'pending', reasons };
  }

  const wanted = cronForDesired(desired);
  const wantTz = desired.timezone || null;
  if (desired.paused) {
    if (observed.scheduleEnabled !== false) add('pause_not_applied', 'The native schedule is still enabled.');
    return { status: reasons.length ? 'diverged' : 'paused', reasons };
  }
  if (observed.scheduleEnabled === false) add('schedule_disabled', 'The native schedule exists but is disabled.');
  if (!observed.scheduleCron) add('schedule_unconfirmed', 'Your agent did not report the schedule expression it installed.');
  else if (wanted && observed.scheduleCron !== wanted) add('schedule_mismatch', `Native schedule is ${observed.scheduleCron}, Orbit asks for ${wanted}.`);
  if (!observed.scheduleTimezone) add('timezone_unconfirmed', 'Your agent did not report the schedule timezone.');
  else if (wantTz && observed.scheduleTimezone !== wantTz) add('timezone_mismatch', `Native timezone is ${observed.scheduleTimezone}, Orbit asks for ${wantTz}.`);
  if (reasons.length) return { status: 'diverged', reasons };

  // A job row the scheduler will not fire is not "active". Hermes reports this
  // tri-state: false = the store exists but no gateway/ticker serves the
  // profile. Orbit holds at pending and says why rather than claiming success.
  if (observed.schedulerReady === false) {
    add('scheduler_not_running', 'Your agent’s scheduler is not running, so this schedule will not fire yet.');
    return { status: 'pending', reasons };
  }

  if (observed.lastStatus === 'error') {
    add('last_run_failed', observed.lastError || 'The last execution failed.');
    if (observed.lastDelivery === 'failed') add('delivery_failed', 'The last run produced output, but Orbit did not receive it.');
    return { status: 'failed', reasons };
  }
  if (observed.lastDelivery === 'failed') {
    add('delivery_failed', 'The last run produced output, but Orbit did not receive it.');
    return { status: 'failed', reasons };
  }
  return { status: 'active', reasons };
}
