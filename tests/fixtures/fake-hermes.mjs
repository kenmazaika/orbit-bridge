#!/usr/bin/env node
// Disposable Hermes CLI double for adapter tests.
//
// Mutates the same jobs.json shape the real scheduler owns ($FAKE_HERMES_JOBS):
// `skills` (native skill binding), `timezone`, `state`, `next_run_at`,
// `last_run_silent`, `last_delivery_error`. It computes the next run from the
// requested IANA zone with real Intl rules so timezone/DST assertions test
// behaviour rather than a canned string.
//
// Environment:
//   FAKE_HERMES_JOBS   jobs.json path (required)
//   FAKE_HERMES_NOW    ISO instant to compute the next run from
//   FAKE_HERMES_MODE   fail-create | fail-edit | fail-remove

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const file = process.env.FAKE_HERMES_JOBS;
if (!file) { console.error('FAKE_HERMES_JOBS is required'); process.exit(2); }
mkdirSync(dirname(file), { recursive: true });

const mode = String(process.env.FAKE_HERMES_MODE || '');
const read = () => existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).jobs || []) : [];
const write = (jobs) => writeFileSync(file, JSON.stringify({ jobs, updated_at: new Date().toISOString() }, null, 2));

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

function nextCronInstant(expr, tz, fromMs) {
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

/** The real CLI prints next_run_at as an offset-bearing local ISO string. */
function localIso(ms, tz) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz || 'UTC', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  // Derive the offset by formatting the same instant as UTC and diffing.
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  const offsetMin = Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${hh}:${mm}`;
}

function nextRun(expr, tz) {
  const from = process.env.FAKE_HERMES_NOW ? Date.parse(process.env.FAKE_HERMES_NOW) : Date.now();
  const ms = nextCronInstant(expr, tz, Number.isFinite(from) ? from : Date.now());
  return ms === null ? new Date(Date.now() + 3_600_000).toISOString() : localIso(ms, tz);
}

function skillsFrom(value) {
  if (value === true || value === undefined || value === null || value === '') return [];
  return String(value).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

if (sub === 'create' || sub === 'add') {
  if (mode === 'fail-create') { console.error('create refused'); process.exit(1); }
  const schedule = positional[0];
  const prompt = positional[1] || '';
  if (!schedule) { console.error('schedule required'); process.exit(2); }
  const timezone = f.timezone ? String(f.timezone) : '';
  const job = {
    id: `hjob_${jobs.length + 1}_${Math.random().toString(16).slice(2, 8)}`,
    name: String(f.name || 'job'),
    prompt,
    skills: skillsFrom(f.skill),
    skill: skillsFrom(f.skill)[0] || null,
    script: f.script ? String(f.script) : null,
    no_agent: f['no-agent'] === true,
    schedule: { kind: 'cron', expr: schedule, display: schedule },
    schedule_display: schedule,
    timezone,
    enabled: f.paused ? false : true,
    state: f.paused ? 'paused' : 'scheduled',
    deliver: String(f.deliver || 'origin'),
    created_at: new Date().toISOString(),
    next_run_at: f.paused ? null : nextRun(schedule, timezone),
    last_run_at: null,
    last_status: null,
    last_error: null,
    last_delivery_error: null,
    last_run_silent: null,
  };
  jobs.push(job);
  write(jobs);
  process.stdout.write(`Created ${job.id}\n  Next run: ${job.next_run_at}\n`);
  process.exit(0);
}

if (sub === 'edit') {
  if (mode === 'fail-edit') { console.error('edit refused'); process.exit(1); }
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  if (f.schedule) { job.schedule = { kind: 'cron', expr: String(f.schedule), display: String(f.schedule) }; job.schedule_display = String(f.schedule); }
  if (f.timezone !== undefined) job.timezone = String(f.timezone);
  if (f.prompt) job.prompt = String(f.prompt);
  if (f.name) job.name = String(f.name);
  if (f.skill !== undefined) { job.skills = skillsFrom(f.skill); job.skill = job.skills[0] || null; }
  if (job.enabled) job.next_run_at = nextRun(job.schedule.expr, job.timezone);
  write(jobs);
  process.stdout.write('Updated\n');
  process.exit(0);
}

if (sub === 'pause' || sub === 'resume') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  job.enabled = sub === 'resume';
  job.state = sub === 'resume' ? 'scheduled' : 'paused';
  job.next_run_at = job.enabled ? nextRun(job.schedule.expr, job.timezone) : null;
  write(jobs);
  process.stdout.write(`${sub}d\n`);
  process.exit(0);
}

if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
  if (mode === 'fail-remove') { console.error('remove refused'); process.exit(1); }
  const idx = jobs.findIndex((j) => j.id === positional[0]);
  if (idx < 0) { console.error('not found'); process.exit(1); }
  jobs.splice(idx, 1);
  write(jobs);
  process.stdout.write('Removed\n');
  process.exit(0);
}

if (sub === 'run') {
  const job = jobs.find((j) => j.id === positional[0]);
  if (!job) { console.error('not found'); process.exit(1); }
  // The real `cron run` only arms the job; the tick executes it. The fixture
  // records the outcome immediately so a single test can assert the mapping.
  const status = process.env.FAKE_HERMES_RUN_STATUS || 'ok';
  job.last_run_at = new Date().toISOString();
  job.last_status = status;
  job.last_error = status === 'error' ? (process.env.FAKE_HERMES_RUN_ERROR || 'Script exited with code 3') : null;
  job.last_run_silent = process.env.FAKE_HERMES_RUN_SILENT === '1';
  job.last_delivery_error = process.env.FAKE_HERMES_DELIVERY_ERROR || null;
  write(jobs);
  process.stdout.write('Triggered\n');
  process.exit(0);
}

if (sub === 'list') {
  process.stdout.write(JSON.stringify({ jobs }));
  process.exit(0);
}

console.error(`unsupported hermes cron subcommand ${sub}`);
process.exit(2);
