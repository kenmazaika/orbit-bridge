#!/usr/bin/env node
// Disposable OpenClaw CLI double for adapter tests.
//
// It implements only the `cron` surface the adapter uses and persists jobs to
// $FAKE_OC_STATE/jobs.json in the shape the real Gateway returns: schedule
// `{kind,expr,tz}`, run facts under `state` (as the real cron_jobs.state_json
// does), a native `declarationKey`, and `nextRunAtMs`.
//
// Fidelity that matters for the tests below:
//   - `--declaration-key` deduplicates on add, exactly like the Gateway's
//     cron_jobs.declaration_key column.
//   - next run is computed from the requested IANA zone with real Intl rules,
//     so a zone/DST assertion is testing behaviour, not a canned string.
//   - FAKE_OC_MODE=unreachable|unauthorized reproduces the Gateway-down and
//     bad-credential answers the real CLI prints.
//
// Environment:
//   FAKE_OC_STATE        job store directory (required)
//   FAKE_OC_NOW          ISO instant to compute the next run from
//   FAKE_OC_NEXT_MS      force a fixed next run (bypasses computation)
//   FAKE_OC_MODE         unreachable | unauthorized | fail-rm | fail-add
//   FAKE_OC_FAIL         legacy: any truthy value fails every command

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const stateDir = process.env.FAKE_OC_STATE;
if (!stateDir) { console.error('FAKE_OC_STATE is required'); process.exit(2); }
const file = join(stateDir, 'jobs.json');
mkdirSync(stateDir, { recursive: true });

const mode = String(process.env.FAKE_OC_MODE || '');

function transportFailure(message) {
  // The real CLI prints this envelope on stdout and exits 1.
  process.stdout.write(JSON.stringify({
    ok: false,
    error: { type: 'cli_error', message },
  }) + '\n');
  process.stderr.write(message + '\n');
  process.exit(1);
}

if (mode === 'unreachable') {
  transportFailure('Gateway not reachable at ws://127.0.0.1:18789 (ECONNREFUSED).');
}
if (mode === 'unauthorized') {
  transportFailure('gateway rejected the request: 401 Unauthorized (invalid token).');
}
if (process.env.FAKE_OC_FAIL) { console.error('fake openclaw failure'); process.exit(1); }

const read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
const write = (jobs) => writeFileSync(file, JSON.stringify(jobs, null, 2));

const argv = process.argv.slice(2);
if (argv[0] !== 'cron') { console.error(`unsupported command ${argv[0]}`); process.exit(2); }
const sub = argv[1];
const rest = argv.slice(2);

function flags(args) {
  const out = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else positional.push(a);
  }
  return { flags: out, positional };
}

const { flags: f, positional } = flags(rest);
const jobs = read();

const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Next instant matching a 5-field cron expression in `tz`, using the host's
 *  real timezone database. Only fixed minute/hour and `*`/digit day fields are
 *  needed by these workflows; anything else returns null rather than a guess. */
export function nextCronInstant(expr, tz, fromMs) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minS, hourS, domS, monS, dowS] = parts;
  if (!/^\d{1,2}$/.test(minS) || !/^\d{1,2}$/.test(hourS)) return null;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC', hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  } catch { return null; }
  let t = Math.ceil(fromMs / 60_000) * 60_000;
  for (let i = 0; i < 60 * 24 * 370; i++, t += 60_000) {
    const p = {};
    for (const { type, value } of fmt.formatToParts(new Date(t))) p[type] = value;
    if (Number(p.minute) !== Number(minS)) continue;
    if (Number(p.hour) !== Number(hourS)) continue;
    if (domS !== '*' && Number(p.day) !== Number(domS)) continue;
    if (monS !== '*' && Number(p.month) !== Number(monS)) continue;
    if (dowS !== '*' && DOW[p.weekday] !== Number(dowS)) continue;
    return t;
  }
  return null;
}

function nextRun(cron, tz) {
  const forced = Number(process.env.FAKE_OC_NEXT_MS);
  if (Number.isFinite(forced) && forced > 0) return forced;
  const from = process.env.FAKE_OC_NOW ? Date.parse(process.env.FAKE_OC_NOW) : Date.now();
  return nextCronInstant(cron, tz, Number.isFinite(from) ? from : Date.now()) ?? Date.now() + 3_600_000;
}

if (sub === 'list') {
  const all = f.all === true;
  const visible = all ? jobs : jobs.filter((j) => j.enabled);
  process.stdout.write(JSON.stringify(visible));
  process.exit(0);
}

if (sub === 'get') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  process.stdout.write(JSON.stringify(job));
  process.exit(0);
}

if (sub === 'add') {
  if (mode === 'fail-add') { console.error('declaration rejected'); process.exit(1); }
  // Fidelity: the real CLI refuses a job whose delivery it cannot resolve. With
  // more than one channel configured it demands an explicit `--channel`, unless
  // the caller says delivery is best-effort. FAKE_OC_CHANNELS reproduces that
  // install shape (e.g. "discord,telegram").
  const channels = String(process.env.FAKE_OC_CHANNELS || '').split(',').map((c) => c.trim()).filter(Boolean);
  if (channels.length > 1 && f['best-effort-deliver'] !== true && !f.channel) {
    transportFailure(`invalid cron.add params: cron announce delivery requires an explicit channel when multiple channels are configured (${channels.join(', ')}): set --channel <id> or use --best-effort-deliver`);
  }
  const declarationKey = f['declaration-key'] ? String(f['declaration-key']) : null;
  // Native dedupe: the Gateway keys declarations, so a retried add returns the
  // job that already exists instead of creating a second one.
  const existing = declarationKey ? jobs.find((j) => j.declarationKey === declarationKey) : null;
  if (existing) {
    process.stdout.write(JSON.stringify({ job: existing, ok: true, deduplicated: true }));
    process.exit(0);
  }
  const id = `job_${jobs.length + 1}_${Math.random().toString(16).slice(2, 8)}`;
  const createdAtMs = Date.parse(process.env.FAKE_OC_NOW || '') || Date.now();
  const job = {
    id,
    name: String(f.name || 'job'),
    description: String(f.description || ''),
    enabled: f.disabled ? false : true,
    createdAtMs,
    schedule: { kind: 'cron', expr: String(f.cron || ''), tz: String(f.tz || '') },
    sessionTarget: String(f.session || 'isolated'),
    payload: { kind: 'agentTurn', message: String(f.message || '') },
    declarationKey,
    // The real store keeps run/next facts in state_json; `cron list --json`
    // exposes nextRunAtMs at the top level.
    nextRunAtMs: nextRun(f.cron, f.tz),
    state: {},
  };
  jobs.push(job);
  write(jobs);
  process.stdout.write(JSON.stringify({ job, ok: true }));
  process.exit(0);
}

if (sub === 'edit') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  if (f.name) job.name = String(f.name);
  if (f.description) job.description = String(f.description);
  if (f.cron) job.schedule.expr = String(f.cron);
  if (f.tz) job.schedule.tz = String(f.tz);
  if (f.message) job.payload.message = String(f.message);
  job.nextRunAtMs = nextRun(job.schedule.expr, job.schedule.tz);
  write(jobs);
  process.stdout.write(JSON.stringify({ job, ok: true }));
  process.exit(0);
}

if (sub === 'enable' || sub === 'disable') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  job.enabled = sub === 'enable';
  if (job.enabled) job.nextRunAtMs = nextRun(job.schedule.expr, job.schedule.tz);
  else delete job.nextRunAtMs;
  write(jobs);
  process.stdout.write(JSON.stringify({ ok: true, job }));
  process.exit(0);
}

if (sub === 'rm' || sub === 'remove') {
  if (mode === 'fail-rm') { console.error('removal refused'); process.exit(1); }
  const idx = jobs.findIndex((j) => j.id === positional[0]);
  if (idx < 0) { console.error('not found'); process.exit(1); }
  jobs.splice(idx, 1);
  write(jobs);
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}

if (sub === 'run') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  // A debug run records a receipt immediately: success unless the fixture is
  // told to simulate a failure or an intentional silence.
  job.state = {
    ...job.state,
    lastRunAtMs: Date.now(),
    lastRunStatus: process.env.FAKE_OC_RUN_STATUS || 'ok',
    lastStatus: process.env.FAKE_OC_RUN_STATUS || 'ok',
    lastError: process.env.FAKE_OC_RUN_ERROR || undefined,
    lastDeliveryStatus: process.env.FAKE_OC_DELIVERY || 'not-requested',
    lastRunSilent: process.env.FAKE_OC_RUN_SILENT === '1',
  };
  write(jobs);
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}

console.error(`unsupported cron subcommand ${sub}`);
process.exit(2);
