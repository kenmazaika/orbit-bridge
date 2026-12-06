// Real Hermes scheduler, disposable data root.
//
// Everything here talks to the actual `hermes cron` CLI in a throwaway
// HERMES_HOME: the scheduler computes the next run, the scheduler executes the
// job, and the adapter reads back what the scheduler recorded. No fixture stands
// between the adapter and the runtime.
//
// Scope note: managed workflow jobs are agent jobs, and this environment has no
// model provider inside the disposable profile, so the *execution* cases use the
// scheduler's own script mode (`--no-agent --script`) — still a real scheduled
// run whose outcome the scheduler records in the same store the adapter reads.
// The install/edit/pause/remove cases exercise the agent-job path the product
// actually uses.
//
// Run: node --test tests/native-hermes-live.test.mjs
// Skip: ORBIT_LIVE_NATIVE_TESTS=0, or no `hermes` on PATH.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter, installSkillIfMissing } from '../lib/native-schedule.mjs';

const HERMES = process.env.ORBIT_HERMES_BIN || 'hermes';
const ENABLED = process.env.ORBIT_LIVE_NATIVE_TESTS !== '0';

function hermesAvailable() {
  try {
    execFileSync(HERMES, ['cron', '--help'], { stdio: 'ignore', env: process.env });
    return true;
  } catch { return false; }
}

const SKIP = !ENABLED ? 'ORBIT_LIVE_NATIVE_TESTS=0'
  : !hermesAvailable() ? `no ${HERMES} on PATH`
    : false;

// ---- the scheduler's next run, derived rather than pinned -------------------
// Hermes stores the next run as a zone-local wall clock plus its UTC offset
// (e.g. 2026-12-07T09:00:00-08:00). Derive the expectation from the moment the
// job was created so the assertion keeps working tomorrow and across DST,
// instead of freezing the date the test was written.

const ZONE = 'America/Los_Angeles';

function zoneParts(instantMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ZONE,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const part = (type) => Number(parts.find((p) => p.type === type).value);
  return {
    year: part('year'), month: part('month'), day: part('day'),
    hour: part('hour'), minute: part('minute'), second: part('second'),
  };
}

/** Offset of the zone at an instant, in minutes (negative west of UTC). */
function zoneOffsetMinutes(instantMs) {
  const p = zoneParts(instantMs);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wallAsUtc - instantMs) / 60_000);
}

/** The UTC instant of a zone-local wall clock time (DST-safe via iteration). */
function zoneInstant(year, month, day, hour) {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, 0, 0);
  let guess = wallAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const next = wallAsUtc - zoneOffsetMinutes(guess) * 60_000;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** Next `hour`:00 in the zone strictly after `afterMs`, formatted the way the
 *  scheduler stores it: local wall clock + that instant's offset. */
function expectedNextRun(afterMs, hour = 9) {
  const local = zoneParts(afterMs);
  for (let add = 0; add < 3; add += 1) {
    const day = new Date(Date.UTC(local.year, local.month - 1, local.day + add));
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const instant = zoneInstant(year, month, date, hour);
    if (instant <= afterMs) continue;
    const offset = zoneOffsetMinutes(instant);
    const sign = offset < 0 ? '-' : '+';
    const abs = Math.abs(offset);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`
      + `T${String(hour).padStart(2, '0')}:00:00${sign}`
      + `${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  }
  throw new Error(`no ${hour}:00 in ${ZONE} within three days of ${new Date(afterMs).toISOString()}`);
}

test('expected next run follows the zone across DST boundaries', () => {
  // Spring forward: 2027-03-14 02:00 PST -> 03:00 PDT. The 09:00 that day is PDT.
  assert.equal(expectedNextRun(Date.parse('2027-03-13T12:00:00-08:00')), '2027-03-14T09:00:00-07:00');
  assert.equal(Date.parse('2027-03-14T09:00:00-07:00'), Date.parse('2027-03-14T16:00:00Z'));
  // Fall back: 2027-11-07 02:00 PDT -> 01:00 PST. The 09:00 that day is PST.
  assert.equal(expectedNextRun(Date.parse('2027-11-06T12:00:00-07:00')), '2027-11-07T09:00:00-08:00');
  assert.equal(Date.parse('2027-11-07T09:00:00-08:00'), Date.parse('2027-11-07T17:00:00Z'));
  // "Next" is strictly after the anchor, even one second past the hour.
  assert.equal(expectedNextRun(Date.parse('2027-03-14T09:00:01-07:00')), '2027-03-15T09:00:00-07:00');
  assert.equal(expectedNextRun(Date.parse('2027-07-01T23:59:00-07:00')), '2027-07-02T09:00:00-07:00');
});

const SPEC = {
  installationId: 'wfinst_live0000000000000000000000000',
  skill: 'quick-wins',
  label: 'Quick Wins',
  cron: '0 9 * * *',
  timezone: 'America/Los_Angeles',
  prompt: 'Run the Quick Wins workflow. Load the quick-wins skill and follow it.',
};

/** One disposable data root for the whole file: bootstrapping a Hermes data
 *  root costs a few seconds and every case may share it. */
function liveRoot() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-live-hermes-'));
  const home = join(root, 'home');
  const hermesHome = join(root, 'hermes');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(hermesHome, 'skills'), { recursive: true });
  mkdirSync(join(hermesHome, 'scripts'), { recursive: true });
  // A package to install, exactly like the bundled workflow skill.
  const source = join(root, 'source', 'quick-wins');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), [
    '---',
    'name: quick-wins',
    'description: Find one small improvement worth shipping today.',
    'version: 1.0.0',
    '---',
    '',
    '# Quick Wins',
    '',
  ].join('\n'));
  const env = {
    ...process.env,
    HOME: home,
    HERMES_HOME: hermesHome,
    ORBIT_SKILL_SOURCE_DIRS: join(root, 'source'),
  };
  const cli = (args) => execFileSync(HERMES, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cliOut = (args) => {
    try {
      return execFileSync(HERMES, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      err.message += `\n  stdout: ${String(err.stdout || '')}\n  stderr: ${String(err.stderr || '')}`;
      throw err;
    }
  };
  const adapter = hermesAdapter({ env, home, run: async (args) => cli(args) });
  return { root, home, hermesHome, env, cli, cliOut, adapter };
}

test('real hermes scheduler: install, execute, report, edit, pause, remove', { skip: SKIP, timeout: 300_000 }, async () => {
  const sb = liveRoot();
  const jobsFile = join(sb.hermesHome, 'cron', 'jobs.json');
  const jobs = () => JSON.parse(readFileSync(jobsFile, 'utf8')).jobs;

  // ---- install: skill package + native schedule, verified from the runtime
  const created = await sb.adapter.ensure(SPEC);
  assert.equal(created.created, true);
  assert.ok(existsSync(join(sb.hermesHome, 'skills', 'quick-wins', 'SKILL.md')), 'skill installed into the live data root');

  const installed = await sb.adapter.verify(SPEC);
  assert.equal(installed.transport.ok, true);
  assert.equal(installed.schedulePresent, true);
  assert.equal(installed.scheduleEnabled, true);
  assert.equal(installed.scheduleCron, '0 9 * * *');
  assert.equal(installed.scheduleTimezone, 'America/Los_Angeles');
  assert.equal(installed.skillBoundToJob, true, 'the native job carries the skill binding');
  assert.ok(installed.runtimeJobId, 'a real scheduler job id');

  // The reported next execution is the scheduler's, not one Orbit computed.
  const stored = jobs().find((j) => j.id === installed.runtimeJobId);
  assert.equal(Date.parse(installed.nextRunAt), Date.parse(stored.next_run_at));
  // The scheduler stores a zone-local wall clock with its offset. Anchor the
  // expectation on the scheduler's own creation record, so it is still right
  // tomorrow and across a DST transition.
  const createdAtMs = Date.parse(created.job.createdAt);
  assert.ok(Number.isFinite(createdAtMs), `scheduler recorded when the job was created: ${created.job.createdAt}`);
  assert.equal(stored.next_run_at, expectedNextRun(createdAtMs),
    'wall clock + zone offset as the scheduler stored it');

  // ---- idempotent: a repeated setup edits the same job
  const again = await sb.adapter.ensure(SPEC);
  assert.equal(again.duplicatesRemoved, 0);
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].id, installed.runtimeJobId);

  // ---- a real scheduled run, executed by the scheduler
  writeFileSync(join(sb.hermesHome, 'scripts', 'work.sh'), '#!/bin/sh\necho "a real finding"\n');
  chmodSync(join(sb.hermesHome, 'scripts', 'work.sh'), 0o755);
  const okId = sb.cliOut(['cron', 'create', '0 6 * * *',
    'Run the quick-wins workflow. [orbit-installation:wfinst_live_exec_ok]',
    '--name', 'live ok', '--no-agent', '--script', 'work.sh', '--timezone', 'America/Los_Angeles'])
    .match(/Created job: (\w+)/)[1];
  sb.cliOut(['cron', 'run', okId]);
  sb.cliOut(['cron', 'tick']);

  const okEvidence = await sb.adapter.verify({ installationId: 'wfinst_live_exec_ok', skill: 'quick-wins' });
  assert.equal(okEvidence.lastStatus, 'ok');
  assert.ok(okEvidence.lastRunAt, 'the scheduler recorded when it ran');
  assert.equal(okEvidence.lastResult, 'other', 'ran and produced output; whether Orbit received it is Orbit’s evidence');

  // ---- a failing run is a failure, with the scheduler's own reason
  writeFileSync(join(sb.hermesHome, 'scripts', 'fail.sh'), '#!/bin/sh\nexit 3\n');
  chmodSync(join(sb.hermesHome, 'scripts', 'fail.sh'), 0o755);
  const failId = sb.cliOut(['cron', 'create', '0 6 * * *',
    'Run the quick-wins workflow. [orbit-installation:wfinst_live_exec_fail]',
    '--name', 'live fail', '--no-agent', '--script', 'fail.sh'])
    .match(/Created job: (\w+)/)[1];
  // `cron run` executes a no-agent job immediately and exits non-zero when that
  // run failed. The non-zero exit IS the failure, not a test fault.
  let runStatus = 0;
  try { sb.cliOut(['cron', 'run', failId]); } catch (err) { runStatus = Number(err.status || 1); }
  const failEvidence = await sb.adapter.verify({ installationId: 'wfinst_live_exec_fail', skill: 'quick-wins' });
  assert.equal(failEvidence.lastStatus, 'error');
  assert.equal(failEvidence.lastResult, 'other');
  assert.notEqual(runStatus, 0, 'the scheduler reported the failed run to its caller too');
  assert.match(String(failEvidence.lastError), /3/, `scheduler reported its own error: ${failEvidence.lastError}`);

  // ---- an intentionally silent run is abstention, not failure
  writeFileSync(join(sb.hermesHome, 'scripts', 'quiet.sh'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(sb.hermesHome, 'scripts', 'quiet.sh'), 0o755);
  const quietId = sb.cliOut(['cron', 'create', '0 6 * * *',
    'Run the quick-wins workflow. [orbit-installation:wfinst_live_exec_quiet]',
    '--name', 'live quiet', '--no-agent', '--script', 'quiet.sh'])
    .match(/Created job: (\w+)/)[1];
  sb.cliOut(['cron', 'run', quietId]);
  sb.cliOut(['cron', 'tick']);
  const quietEvidence = await sb.adapter.verify({ installationId: 'wfinst_live_exec_quiet', skill: 'quick-wins' });
  assert.equal(quietEvidence.lastStatus, 'ok');
  assert.equal(quietEvidence.lastResult, 'abstained');

  // ---- a schedule edit replaces the native job; it never leaves the old one
  const edited = { ...SPEC, cron: '15 7 * * 1', timezone: 'Europe/Berlin' };
  await sb.adapter.ensure(edited);
  const mine = jobs().filter((j) => String(j.prompt).includes(SPEC.installationId));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, installed.runtimeJobId);
  assert.equal(mine[0].schedule.expr, '15 7 * * 1');
  assert.equal(mine[0].timezone, 'Europe/Berlin');
  const afterEdit = await sb.adapter.verify(edited);
  assert.equal(afterEdit.scheduleTimezone, 'Europe/Berlin');
  assert.match(jobs().find((j) => j.id === installed.runtimeJobId).next_run_at, /\+01:00$/, 'Berlin winter offset');

  // ---- pause clears the next execution; resume restores it
  await sb.adapter.setEnabled(SPEC.installationId, false);
  const paused = await sb.adapter.verify(edited);
  assert.equal(paused.scheduleEnabled, false);
  assert.equal(paused.nextRunAt, null, 'a paused schedule has no next execution');
  assert.ok(paused.runtimeNextRunAt, 'the stored value is still reported, not hidden');
  const storedWhilePaused = jobs().find((j) => j.id === installed.runtimeJobId);
  assert.equal(storedWhilePaused.state, 'paused');
  assert.equal(storedWhilePaused.enabled, false);

  await sb.adapter.setEnabled(SPEC.installationId, true);
  const resumed = await sb.adapter.verify(edited);
  assert.equal(resumed.scheduleEnabled, true);
  assert.ok(resumed.nextRunAt);

  // ---- a duplicate planted outside Orbit is collapsed, not double-scheduled
  const planted = { ...jobs().find((j) => j.id === installed.runtimeJobId) };
  delete planted.id;
  const plantedId = sb.cliOut(['cron', 'create', '15 7 * * 1',
    `duplicate ${planted.prompt}`, '--name', 'planted duplicate', '--timezone', 'Europe/Berlin'])
    .match(/Created job: (\w+)/)[1];
  assert.equal(jobs().filter((j) => String(j.prompt).includes(SPEC.installationId)).length, 2, 'red: two jobs carry the marker');
  const healed = await sb.adapter.ensure(edited);
  assert.equal(healed.duplicatesRemoved, 1, 'green: the extra job is removed');
  assert.equal(jobs().filter((j) => String(j.prompt).includes(SPEC.installationId)).length, 1);
  assert.equal(jobs().find((j) => j.id === installed.runtimeJobId).id, installed.runtimeJobId, 'the original survives');
  assert.ok(!jobs().some((j) => j.id === plantedId), 'the planted duplicate is gone');

  // ---- removal affects only this workflow's schedule
  const unrelatedId = sb.cliOut(['cron', 'create', '0 5 * * *', 'my own daily report',
    '--name', 'unrelated personal job']).match(/Created job: (\w+)/)[1];
  const removed = await sb.adapter.remove(SPEC.installationId);
  assert.equal(removed.removed, true);
  assert.ok(!jobs().some((j) => String(j.prompt).includes(SPEC.installationId)));
  assert.ok(jobs().some((j) => j.id === unrelatedId), 'an unrelated native schedule survives');
  const gone = await sb.adapter.verify(edited);
  assert.equal(gone.schedulePresent, false);
  assert.equal(gone.scheduleEnabled, false);
});
