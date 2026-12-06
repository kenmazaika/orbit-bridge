// Native scheduling adapters — fixture-driven tests against disposable CLIs.
//
// These prove the mechanism behind the setup/management UI: install, verify,
// pause/resume, edit and remove operate on the runtime's own scheduler, are
// idempotent, return the runtime's reported next execution, distinguish an
// unobservable runtime from an empty one, and never touch a job that does not
// carry this installation's stable identity.
//
// The fixtures implement the real CLI's write shapes (jobs.json for Hermes,
// the Gateway's cron_jobs JSON for OpenClaw) and compute next runs with the
// host timezone database, so the DST cases below test behaviour.
//
// Run: node --test tests/native-schedule.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openclawAdapter, hermesAdapter, findSkill, skillContentHash, installSkillIfMissing,
  classifyRun, reconcile, cronForDesired, scanForConflicts, cadenceMatch, parseCron,
  resolveConflictDecision, describeCron, conflictObservation,
} from '../lib/native-schedule.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_OC = join(HERE, 'fixtures', 'fake-openclaw.mjs');
const FAKE_HERMES = join(HERE, 'fixtures', 'fake-hermes.mjs');

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-'));
  const home = join(root, 'home');
  const ocState = join(root, 'oc-state');
  const hermesHome = join(root, 'hermes');
  const source = join(root, 'source');
  mkdirSync(join(home, '.openclaw', 'workspace', 'skills'), { recursive: true });
  mkdirSync(join(hermesHome, 'skills'), { recursive: true });
  mkdirSync(join(ocState, 'workspace', 'skills'), { recursive: true });
  mkdirSync(join(source, 'quick-wins'), { recursive: true });
  writeFileSync(join(source, 'quick-wins', 'SKILL.md'), [
    '---',
    'name: quick-wins',
    'description: Find one small improvement worth shipping today.',
    'version: 1.0.0',
    '---',
    '',
    '# Quick Wins',
    '',
    'Find one improvement.',
    '',
  ].join('\n'));
  const env = {
    ...process.env,
    HOME: home,
    OPENCLAW_STATE_DIR: ocState,
    HERMES_HOME: hermesHome,
    ORBIT_SKILL_SOURCE_DIRS: source,
  };
  return { root, home, ocState, hermesHome, source, env };
}

function ocAdapter(sb, extraEnv = {}) {
  const env = { ...sb.env, ...extraEnv };
  return openclawAdapter({
    env,
    home: sb.home,
    run: async (args) => execFileSync(process.execPath, [FAKE_OC, ...args], {
      env: { ...env, FAKE_OC_STATE: sb.ocState },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  });
}

function hermesAdapterFor(sb, extraEnv = {}) {
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  const env = { ...sb.env, ...extraEnv };
  return hermesAdapter({
    env,
    home: sb.home,
    jobsPath,
    run: async (args) => execFileSync(process.execPath, [FAKE_HERMES, ...args], {
      env: { ...env, FAKE_HERMES_JOBS: jobsPath },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  });
}

const SPEC = {
  installationId: 'wfinst_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  skill: 'quick-wins',
  label: 'Quick Wins',
  cron: '0 9 * * *',
  timezone: 'America/Los_Angeles',
  prompt: 'Run the Quick Wins workflow. Load the quick-wins skill and follow it.',
};

const OTHER = { ...SPEC, installationId: 'wfinst_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', label: 'Papercut Finder', cron: '0 8 * * 1' };

// ---------------------------------------------------------------- openclaw ---

test('openclaw install is idempotent and reports the runtime next execution', async () => {
  const sb = sandbox();
  const nextMs = Date.parse('2027-03-14T09:00:00.000-07:00'); // US DST start day
  const adapter = ocAdapter(sb, { FAKE_OC_NEXT_MS: String(nextMs) });

  const first = await adapter.ensure(SPEC);
  assert.equal(first.created, true);
  assert.equal(first.skillMissing, false);
  assert.equal(first.duplicatesRemoved, 0);
  assert.ok(existsSync(join(sb.ocState, 'workspace', 'skills', 'quick-wins', 'SKILL.md')), 'skill installed into the runtime root');

  const second = await adapter.ensure(SPEC);
  assert.equal(second.created, true);
  const jobs = await adapter.listJobs();
  assert.equal(jobs.length, 1, 'a repeated install edits the same job instead of adding a second');
  assert.equal(jobs[0].declarationKey, SPEC.installationId, 'the native declaration key is this installation');
  assert.match(jobs[0].description, /orbit-installation:wfinst_aaaaaaaa/);
  assert.equal(jobs[0].schedule.expr, '0 9 * * *');
  assert.equal(jobs[0].schedule.timezone, 'America/Los_Angeles');

  const observed = await adapter.verify(SPEC);
  assert.equal(observed.transport.ok, true);
  assert.equal(observed.skillPresent, true);
  assert.equal(observed.schedulePresent, true);
  assert.equal(observed.scheduleEnabled, true);
  assert.equal(observed.scheduleCron, '0 9 * * *');
  assert.equal(observed.scheduleTimezone, 'America/Los_Angeles');
  assert.equal(observed.nextRunAt, new Date(nextMs).toISOString(), 'next run comes from the runtime, never from Orbit');
  assert.equal(observed.runtimeKind, 'openclaw');
  assert.equal(observed.adapterVersion, '2');
});

test('editing an installation replaces its own schedule and leaves friends alone', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);
  await adapter.ensure(OTHER);

  const edited = { ...SPEC, cron: '45 18 * * 3', timezone: 'Europe/Berlin' };
  await adapter.ensure(edited);
  let jobs = await adapter.listJobs();
  assert.equal(jobs.length, 2, 'two installations, two jobs — never four');
  const mine = jobs.find((j) => j.description.includes(SPEC.installationId));
  const theirs = jobs.find((j) => j.description.includes(OTHER.installationId));
  assert.equal(mine.schedule.expr, '45 18 * * 3');
  assert.equal(mine.schedule.timezone, 'Europe/Berlin');
  assert.equal(theirs.schedule.expr, '0 8 * * 1', 'the neighbour keeps its own schedule');

  const removed = await adapter.remove(SPEC.installationId);
  assert.equal(removed.removed, true);
  jobs = await adapter.listJobs();
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].description.includes(OTHER.installationId));
});

test('removal never touches a job without the exact marker', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);

  const unrelated = await adapter.remove('wfinst_ffffffffffffffffffffffffffffffff');
  assert.equal(unrelated.removed, true);
  assert.equal(unrelated.alreadyGone, true);
  const jobs = await adapter.listJobs();
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].description.includes(SPEC.installationId));
});

test('pause and resume move the real native job', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);

  const paused = await adapter.setEnabled(SPEC.installationId, false);
  assert.equal(paused.ok, true);
  let observed = await adapter.verify(SPEC);
  assert.equal(observed.schedulePresent, true);
  assert.equal(observed.scheduleEnabled, false);
  assert.equal(observed.nextRunAt, null, 'a paused job has no next execution');

  const resumed = await adapter.setEnabled(SPEC.installationId, true);
  assert.equal(resumed.ok, true);
  observed = await adapter.verify(SPEC);
  assert.equal(observed.scheduleEnabled, true);
  assert.ok(observed.nextRunAt, 'resuming restores a runtime-computed next run');
});

test('a schedule edited outside Orbit shows up as divergence, and reconcile names it', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);
  // Another tool changes the native job. Orbit still wants 09:00.
  const jobs = JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'));
  jobs[0].schedule.expr = '30 7 * * *';
  writeFileSync(join(sb.ocState, 'jobs.json'), JSON.stringify(jobs));

  const observed = await adapter.verify(SPEC);
  assert.equal(observed.scheduleCron, '30 7 * * *');
  assert.notEqual(observed.scheduleCron, SPEC.cron);

  const decision = reconcile({ desired: { ...SPEC, cron: SPEC.cron }, observed });
  assert.equal(decision.status, 'diverged');
  assert.ok(decision.reasons.some((r) => r.code === 'schedule_mismatch'));

  // Repair converges on the desired configuration without adding a job.
  await adapter.ensure(SPEC);
  const after = await adapter.verify(SPEC);
  assert.equal(after.scheduleCron, SPEC.cron);
  assert.equal(after.runtimeJobId, observed.runtimeJobId, 'repair edited the same native job');
});

test('a missing skill does not create a schedule that cannot run', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  const result = await adapter.ensure({ ...SPEC, skill: 'not-a-real-skill' });
  assert.equal(result.created, false);
  assert.equal(result.skillMissing, true);
  assert.equal((await adapter.listJobs()).length, 0);
  const observed = await adapter.verify({ ...SPEC, skill: 'not-a-real-skill' });
  assert.equal(observed.skillPresent, false);
  assert.equal(observed.schedulePresent, false);
  assert.equal(observed.diagnosis, 'skill_package_missing');
});

test('an existing skill package is never overwritten by setup', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);
  const installed = join(sb.ocState, 'workspace', 'skills', 'quick-wins');
  const before = skillContentHash(installed);
  writeFileSync(join(installed, 'LOCAL-NOTE.md'), 'my own edit');
  const after = skillContentHash(installed);
  assert.notEqual(before, after);

  const again = installSkillIfMissing({ skill: 'quick-wins', runtime: 'openclaw', env: sb.env, home: sb.home });
  assert.equal(again.installedNow, false);
  assert.equal(skillContentHash(installed), after, 'a local edit survives a repeated setup');
});

// ------------------------------------------------------------ duplicates ---

test('duplicate jobs left by a crash are collapsed to one, not scheduled twice', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  await adapter.ensure(SPEC);
  const first = (await adapter.listJobs())[0];

  // Simulate a retry that raced before the declaration key was honoured: a
  // second job carrying the same installation marker.
  const jobs = JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'));
  jobs.push({ ...jobs[0], id: 'job_duplicate', declarationKey: null, createdAtMs: first.createdAtMs + 1000 });
  writeFileSync(join(sb.ocState, 'jobs.json'), JSON.stringify(jobs));
  assert.equal((await adapter.listJobs()).length, 2, 'red: two native jobs carry this installation');

  const healed = await adapter.ensure(SPEC);
  assert.equal(healed.duplicatesRemoved, 1);
  const after = await adapter.listJobs();
  assert.equal(after.length, 1, 'green: one native job remains');
  assert.equal(after[0].id, first.id, 'the oldest job (and its runtime id) is kept');

  const observed = await adapter.verify(SPEC);
  assert.equal(observed.diagnosis, null);
  assert.deepEqual(observed.duplicateJobIds, []);
});

test('a retried add after an interrupted install adopts the existing job', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb);
  // The job exists but Orbit never learned it: the process died between `add`
  // and the follow-up read.
  const seeded = await adapter.ensure(SPEC);
  const jobId = seeded.job.id;
  const before = await adapter.listJobs();
  assert.equal(before.length, 1);

  const retry = await adapter.ensure(SPEC); // idempotent retry
  assert.equal(retry.created, true);
  assert.equal(retry.duplicatesRemoved, 0);
  const after = await adapter.listJobs();
  assert.equal(after.length, 1);
  assert.equal(after[0].id, jobId, 'the retry adopted the job rather than creating a second one');
});

// -------------------------------------------------------------- transport ---

test('an unreachable runtime is reported as unknown, never as "no schedule"', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb, { FAKE_OC_MODE: 'unreachable' });
  // The skill is a local fact and is still reported honestly even when the
  // scheduler cannot be reached.
  installSkillIfMissing({ skill: 'quick-wins', runtime: 'openclaw', env: sb.env, home: sb.home });
  const observed = await adapter.verify(SPEC);
  assert.equal(observed.transport.ok, false);
  assert.equal(observed.transport.code, 'runtime_unreachable');
  assert.equal(observed.schedulePresent, null, 'unknown, not absent');
  assert.equal(observed.diagnosis, 'runtime_unreachable');
  assert.equal(observed.runtimeStatus, 'unreachable');
  assert.equal(observed.skillPresent, true);

  const decision = reconcile({ desired: { ...SPEC }, observed });
  assert.equal(decision.status, 'pending');
  assert.ok(decision.reasons.some((r) => r.code === 'agent_runtime_unreachable'));
  assert.ok(!decision.reasons.some((r) => r.code === 'schedule_missing'), 'must not claim the schedule is gone');
});

test('a rejected credential is classified apart from an unreachable runtime', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb, { FAKE_OC_MODE: 'unauthorized' });
  const observed = await adapter.verify(SPEC);
  assert.equal(observed.transport.ok, false);
  assert.equal(observed.transport.code, 'runtime_unauthorized');
  assert.equal(observed.diagnosis, 'runtime_unauthorized');
  const decision = reconcile({ desired: { ...SPEC }, observed });
  assert.equal(decision.status, 'pending');
  assert.ok(decision.reasons.some((r) => r.code === 'agent_credentials_rejected'));
});

test('a scheduler that never answers is a timeout, not an absent schedule', async () => {
  const sb = sandbox();
  // execFile kills a command that exceeds its deadline; the adapter must say so
  // rather than reporting the schedule as missing.
  const adapter = openclawAdapter({
    env: sb.env,
    home: sb.home,
    run: async () => { const e = new Error('Command failed: openclaw cron list'); e.killed = true; e.signal = 'SIGTERM'; throw e; },
  });
  const observed = await adapter.verify(SPEC);
  assert.equal(observed.transport.ok, false);
  assert.equal(observed.transport.code, 'runtime_timeout');
  assert.equal(observed.schedulePresent, null);
  const decision = reconcile({ desired: { ...SPEC }, observed });
  assert.equal(decision.status, 'pending');
  assert.ok(decision.reasons.some((r) => r.code === 'agent_runtime_timeout'));
  assert.ok(!decision.reasons.some((r) => r.code === 'schedule_missing'));
});

// ------------------------------------------------------------------- DST ---

test('a daily 09:00 schedule stays at 09:00 local across the DST boundary', async () => {
  const sb = sandbox();
  const laHour = (iso) => new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit',
  }).format(new Date(iso));

  // 2027-03-14 is the US spring-forward day.
  const beforeDst = ocAdapter(sb, { FAKE_OC_NOW: '2027-03-12T20:00:00Z' });
  await beforeDst.ensure(SPEC);
  const winter = await beforeDst.verify(SPEC);
  // Measured with the same zone rules the scheduler used.
  const afterDst = ocAdapter(sb, { FAKE_OC_NOW: '2027-03-13T20:00:00Z' });
  await afterDst.ensure(SPEC);
  const summer = await afterDst.verify(SPEC);

  assert.equal(laHour(winter.nextRunAt), '09');
  assert.equal(laHour(summer.nextRunAt), '09', 'wall-clock time is preserved across the change');
  assert.equal(new Date(winter.nextRunAt).getUTCHours(), 17, '09:00 PST is 17:00Z');
  assert.equal(new Date(summer.nextRunAt).getUTCHours(), 16, '09:00 PDT is 16:00Z');
});

test('a timezone edit recomputes the runtime next run in the new zone', async () => {
  const sb = sandbox();
  const adapter = ocAdapter(sb, { FAKE_OC_NOW: '2026-12-05T20:00:00Z' });
  const created = await adapter.ensure(SPEC);
  const la = await adapter.verify(SPEC);
  assert.equal(new Date(la.nextRunAt).toISOString(), '2026-12-06T17:00:00.000Z', '09:00 America/Los_Angeles in December');

  const edited = { ...SPEC, timezone: 'Europe/Berlin' };
  await adapter.ensure(edited);
  const berlin = await adapter.verify(edited);
  assert.equal(new Date(berlin.nextRunAt).toISOString(), '2026-12-06T08:00:00.000Z', '09:00 Europe/Berlin in December');
  assert.equal(berlin.scheduleTimezone, 'Europe/Berlin');
  assert.equal((await adapter.listJobs()).length, 1, 'the old schedule is replaced, not left running');
  assert.equal(created.job.id, berlin.runtimeJobId);
});

// ----------------------------------------------------------------- hermes ---

test('hermes install binds the skill, edits in place, pauses, resumes and removes', async () => {
  const sb = sandbox();
  const adapter = hermesAdapterFor(sb);
  const spec = { ...SPEC, installationId: 'wfinst_cccccccccccccccccccccccccccccccc' };

  const created = await adapter.ensure(spec);
  assert.equal(created.created, true);
  assert.ok(created.job, 'job found by stable marker after create');
  assert.ok(existsSync(join(sb.hermesHome, 'skills', 'quick-wins', 'SKILL.md')));

  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  const raw = () => JSON.parse(readFileSync(jobsPath, 'utf8')).jobs;
  assert.deepEqual(raw()[0].skills, ['quick-wins'], 'the native job is bound to the skill, not just to prompt text');

  const second = await adapter.ensure(spec);
  assert.equal(second.created, true);
  assert.equal(raw().length, 1);
  assert.match(raw()[0].prompt, /orbit-installation:wfinst_cccc/);
  assert.equal(raw()[0].schedule.expr, '0 9 * * *');
  assert.equal(raw()[0].timezone, 'America/Los_Angeles');

  let observed = await adapter.verify(spec);
  assert.equal(observed.scheduleEnabled, true);
  assert.ok(observed.nextRunAt);
  assert.equal(observed.skillBoundToJob, true);
  assert.equal(observed.diagnosis, null);

  const edited = { ...spec, cron: '15 7 * * 1', timezone: 'America/New_York' };
  await adapter.ensure(edited);
  assert.equal(raw().length, 1, 'an edit never leaves the old schedule behind');
  assert.equal(raw()[0].schedule.expr, '15 7 * * 1');
  assert.equal(raw()[0].timezone, 'America/New_York');
  observed = await adapter.verify(edited);
  assert.equal(observed.scheduleCron, '15 7 * * 1');

  await adapter.setEnabled(spec.installationId, false);
  observed = await adapter.verify(spec);
  assert.equal(observed.scheduleEnabled, false);
  assert.equal(observed.nextRunAt, null);

  await adapter.setEnabled(spec.installationId, true);
  observed = await adapter.verify(spec);
  assert.equal(observed.scheduleEnabled, true);

  const removed = await adapter.remove(spec.installationId);
  assert.equal(removed.removed, true);
  assert.equal((await adapter.listJobs()).length, 0);
});

test('hermes removal leaves an independently configured schedule intact', async () => {
  const sb = sandbox();
  const adapter = hermesAdapterFor(sb);
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  mkdirSync(dirname(jobsPath), { recursive: true });
  writeFileSync(jobsPath, JSON.stringify({ jobs: [{
    id: 'foreign', name: 'Daily report — 5am', prompt: 'unrelated',
    schedule: { kind: 'cron', expr: '0 5 * * *' }, enabled: true, state: 'scheduled',
    next_run_at: new Date(Date.now() + 3600_000).toISOString(),
  }], updated_at: new Date().toISOString() }));

  await adapter.ensure({ ...SPEC, installationId: 'wfinst_dddddddddddddddddddddddddddddddd' });
  await adapter.remove('wfinst_dddddddddddddddddddddddddddddddd');
  const jobs = JSON.parse(readFileSync(jobsPath, 'utf8')).jobs;
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, 'foreign');
  assert.equal(jobs[0].schedule.expr, '0 5 * * *');
});

test('hermes duplicate jobs are collapsed and the survivor keeps the marker', async () => {
  const sb = sandbox();
  const adapter = hermesAdapterFor(sb);
  const spec = { ...SPEC, installationId: 'wfinst_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' };
  await adapter.ensure(spec);
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  const jobs = JSON.parse(readFileSync(jobsPath, 'utf8')).jobs;
  jobs.push({ ...jobs[0], id: 'hjob_dup' });
  writeFileSync(jobsPath, JSON.stringify({ jobs }));
  assert.equal((await adapter.listJobs()).length, 2);

  const healed = await adapter.ensure(spec);
  assert.equal(healed.duplicatesRemoved, 1);
  const after = JSON.parse(readFileSync(jobsPath, 'utf8')).jobs;
  assert.equal(after.length, 1);
  assert.match(after[0].prompt, /wfinst_eeee/);
});

test('hermes next run is computed by the scheduler in the requested zone', async () => {
  const sb = sandbox();
  const adapter = hermesAdapterFor(sb, { FAKE_HERMES_NOW: '2027-03-13T20:00:00Z' });
  const spec = { ...SPEC, installationId: 'wfinst_12121212121212121212121212121212' };
  await adapter.ensure(spec);
  // The scheduler's own stored value keeps the wall clock and the zone offset;
  // the adapter normalises it to an instant but never re-derives it.
  const raw = JSON.parse(readFileSync(join(sb.hermesHome, 'cron', 'jobs.json'), 'utf8')).jobs[0];
  assert.equal(raw.next_run_at, '2027-03-14T09:00:00-07:00');
  const observed = await adapter.verify(spec);
  assert.equal(observed.nextRunAt, '2027-03-14T16:00:00.000Z');
});

// ------------------------------------------------- run-outcome vocabulary ---

test('run outcome maps the runtime facts onto distinct product meanings', () => {
  // Table: the runtime's own evidence -> the only verdicts we are entitled to.
  const cases = [
    [{ status: 'ok', deliveryStatus: 'delivered', silent: false, hasOutput: true }, { lastStatus: 'ok', lastResult: 'other', lastDelivery: 'delivered' }],
    [{ status: 'ok', deliveryStatus: 'not-requested', silent: true, hasOutput: false }, { lastStatus: 'ok', lastResult: 'abstained', lastDelivery: 'not_requested' }],
    [{ status: 'ok', deliveryStatus: 'suppressed', silent: true, hasOutput: false }, { lastStatus: 'ok', lastResult: 'abstained', lastDelivery: 'not_requested' }],
    [{ status: 'completed', silent: false, hasOutput: false }, { lastStatus: 'ok', lastResult: 'no_output', lastDelivery: 'unknown' }],
    [{ status: 'error', deliveryStatus: 'failed', hasOutput: true }, { lastStatus: 'error', lastResult: 'other', lastDelivery: 'failed' }],
    [{ status: 'blocked_config' }, { lastStatus: 'error', lastResult: 'other', lastDelivery: 'unknown' }],
    [{ ran: false }, { lastStatus: 'none', lastResult: null, lastDelivery: null }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(classifyRun(input), expected, JSON.stringify(input));

  // The runtime never claims "published": that is Orbit's evidence alone.
  for (const [input] of cases) assert.notEqual(classifyRun(input).lastResult, 'published');
});

test('a failed run and a failed delivery are different product states', () => {
  const base = { skillPresent: true, schedulePresent: true, scheduleEnabled: true, scheduleCron: '0 9 * * *', scheduleTimezone: 'America/Los_Angeles', transport: { ok: true } };
  const desired = { ...SPEC };
  assert.equal(reconcile({ desired, observed: { ...base, lastStatus: 'ok', lastDelivery: 'failed' } }).status, 'failed');
  assert.equal(reconcile({ desired, observed: { ...base, lastStatus: 'error', lastError: 'boom', lastDelivery: 'not_requested' } }).status, 'failed');
  assert.equal(reconcile({ desired, observed: { ...base, lastStatus: 'ok', lastDelivery: 'not_requested', lastResult: 'abstained' } }).status, 'active');
});

test('reconcile distinguishes every divergence the product can show', () => {
  const desired = { ...SPEC };
  const base = { skillPresent: true, schedulePresent: true, scheduleEnabled: true, scheduleCron: '0 9 * * *', scheduleTimezone: 'America/Los_Angeles', transport: { ok: true } };
  const codes = (observed) => reconcile({ desired, observed }).reasons.map((r) => r.code);

  assert.deepEqual(codes({ ...base }), []);
  assert.ok(codes({ ...base, skillPresent: false }).includes('skill_missing'));
  assert.ok(codes({ ...base, schedulePresent: false }).includes('schedule_missing'));
  assert.ok(codes({ ...base, scheduleEnabled: false }).includes('schedule_disabled'));
  assert.ok(codes({ ...base, scheduleCron: '0 8 * * *' }).includes('schedule_mismatch'));
  assert.ok(codes({ ...base, scheduleTimezone: 'UTC' }).includes('timezone_mismatch'));
  assert.ok(codes({ ...base, scheduleCron: null }).includes('schedule_unconfirmed'));
  assert.ok(codes({ ...base, schedulePresent: null }).includes('schedule_unconfirmed'));
  assert.equal(reconcile({ desired: { ...desired, paused: true }, observed: { ...base, scheduleEnabled: false } }).status, 'paused');
  assert.deepEqual(codes({ ...base }), [], 'a matching, healthy installation has no reasons');

  // Cron expression construction matches the server's rule for the four shapes.
  assert.equal(cronForDesired({ frequency: 'daily', time: '09:00' }), '0 9 * * *');
  assert.equal(cronForDesired({ frequency: 'weekly', time: '08:30', weekday: 1 }), '30 8 * * 1');
});

test('skill discovery finds a package by declared name, not folder spelling', () => {
  const sb = sandbox();
  const renamed = join(sb.source, 'different-folder');
  mkdirSync(renamed, { recursive: true });
  writeFileSync(join(renamed, 'SKILL.md'), '---\nname: curiosity-loop\ndescription: x\n---\n');
  const found = findSkill('curiosity-loop', [sb.source]);
  assert.equal(found?.path, renamed);
});

test('the canonical hash ignores caches an imported guard script would leave', () => {
  const sb = sandbox();
  const pkg = join(sb.source, 'quick-wins');
  const before = skillContentHash(pkg);
  mkdirSync(join(pkg, '__pycache__'), { recursive: true });
  writeFileSync(join(pkg, '__pycache__', 'guard.cpython-312.pyc'), 'bytecode');
  writeFileSync(join(pkg, '.guard.log'), 'noise');
  assert.equal(skillContentHash(pkg), before, 'a cache cannot look like a new package version');
  // A real file still counts.
  writeFileSync(join(pkg, 'guard.py'), 'print(1)');
  assert.notEqual(skillContentHash(pkg), before);
});

test('the adapter never shells out to the system crontab', async () => {
  const sb = sandbox();
  const calls = [];
  const oc = openclawAdapter({
    env: sb.env, home: sb.home,
    run: async (args) => { calls.push(args); return execFileSync(process.execPath, [FAKE_OC, ...args], { env: { ...sb.env, FAKE_OC_STATE: sb.ocState }, encoding: 'utf8' }); },
  });
  const hm = hermesAdapter({
    env: sb.env, home: sb.home, jobsPath: join(sb.hermesHome, 'cron', 'jobs.json'),
    run: async (args) => { calls.push(args); return execFileSync(process.execPath, [FAKE_HERMES, ...args], { env: { ...sb.env, FAKE_HERMES_JOBS: join(sb.hermesHome, 'cron', 'jobs.json') }, encoding: 'utf8' }); },
  });
  await oc.ensure(SPEC);
  await oc.remove(SPEC.installationId);
  await hm.ensure({ ...SPEC, installationId: 'wfinst_99999999999999999999999999999999' });
  await hm.remove('wfinst_99999999999999999999999999999999');
  assert.ok(calls.length >= 8);
  for (const args of calls) {
    assert.equal(args[0], 'cron', 'every native call goes through the runtime cron surface');
    assert.ok(!args.includes('crontab'), 'the operator crontab is never touched');
  }
});

// ------------------------------------------- pre-existing (non-Orbit) loops ---
//
// D5: duplicate prevention used to be marker-scoped, so a loop the person
// already ran by hand was invisible and a second loop was installed on the same
// cadence without asking. These tests pin the scan, the decision gate, and both
// outcomes. Nothing here may edit or delete an unmarked job.

function seedHermesPersonal(sb, job = {}) {
  const file = join(sb.hermesHome, 'cron', 'jobs.json');
  mkdirSync(join(sb.hermesHome, 'cron'), { recursive: true });
  const seeded = {
    id: 'hjob_personal_1',
    name: 'Thursday client follow-ups',
    prompt: 'Check the shared inbox for anything that needs a reply today.',
    skills: [],
    schedule: { kind: 'cron', expr: '0 9 * * *', display: '0 9 * * *' },
    schedule_display: '0 9 * * *',
    timezone: 'America/Los_Angeles',
    enabled: true,
    state: 'scheduled',
    deliver: 'origin',
    created_at: '2026-11-02T16:00:00.000Z',
    next_run_at: '2026-12-07T17:00:00.000Z',
    last_run_at: null,
    last_status: null,
    last_error: null,
    last_delivery_error: null,
    last_run_silent: null,
    ...job,
  };
  writeFileSync(file, JSON.stringify({ jobs: [seeded] }, null, 2));
  return seeded;
}

function hermesJobs(sb) {
  return JSON.parse(readFileSync(join(sb.hermesHome, 'cron', 'jobs.json'), 'utf8')).jobs;
}

test('the scan sees a pre-existing non-Orbit loop on the same cadence', async () => {
  const sb = sandbox();
  seedHermesPersonal(sb);
  const adapter = hermesAdapterFor(sb);
  const scan = await adapter.scanConflicts(SPEC);
  assert.equal(scan.runtimeKind, 'hermes');
  assert.equal(scan.scanned, 1);
  assert.equal(scan.needsDecision, true);
  assert.equal(scan.conflicts.length, 1);
  assert.equal(scan.conflicts[0].jobId, 'hjob_personal_1');
  assert.equal(scan.conflicts[0].ownership, 'personal');
  assert.deepEqual(scan.conflicts[0].classes, ['same_cadence']);
  assert.match(scan.question, /Thursday client follow-ups/);
  assert.match(scan.question, /Keep both \(default\) or replace/);
  assert.equal(scan.defaultDecision, 'keep-both');
});

test('an unrelated job is not reported, and an Orbit job needs no decision', async () => {
  const sb = sandbox();
  const adapter = hermesAdapterFor(sb);
  // 18:45 daily, unrelated topic.
  seedHermesPersonal(sb, {
    id: 'hjob_unrelated', name: 'Rotate the backup keys', prompt: 'Backups only.',
    schedule: { kind: 'cron', expr: '45 18 * * *' }, schedule_display: '45 18 * * *',
  });
  // Another Orbit installation, same cadence — Orbit-owned, not the person's loop.
  await adapter.ensure({ ...OTHER, installationId: 'wfinst_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', cron: '0 9 * * *' });
  const scan = await adapter.scanConflicts(SPEC);
  assert.equal(scan.needsDecision, false, 'only a non-Orbit job can block an install');
  assert.equal(scan.conflicts.length, 0);
  assert.equal(scan.informational.length, 1);
  assert.equal(scan.informational[0].ownership, 'orbit');
});

test('install without a decision writes nothing at all', async () => {
  const sb = sandbox();
  seedHermesPersonal(sb);
  const adapter = hermesAdapterFor(sb);
  const before = readFileSync(join(sb.hermesHome, 'cron', 'jobs.json'), 'utf8');
  const res = await adapter.ensure(SPEC);
  assert.equal(res.created, false);
  assert.equal(res.needsDecision, true);
  assert.equal(res.defaultDecision, 'keep-both');
  assert.equal(res.job, null);
  assert.equal(readFileSync(join(sb.hermesHome, 'cron', 'jobs.json'), 'utf8'), before, 'no native write');
  assert.equal(hermesJobs(sb).length, 1, 'no duplicate cron');
  assert.equal(existsSync(join(sb.hermesHome, 'skills', 'quick-wins')), false, 'not even the skill is installed before the decision');
});

test('keep-both installs one Orbit job and leaves the personal job enabled', async () => {
  const sb = sandbox();
  seedHermesPersonal(sb);
  const adapter = hermesAdapterFor(sb);
  const res = await adapter.ensure({ ...SPEC, conflictDecision: 'keep-both' });
  assert.equal(res.created, true);
  assert.equal(res.decision, 'keep-both');
  assert.equal(res.replaced.length, 0);
  assert.equal(res.conflicts.length, 1);
  const jobs = hermesJobs(sb);
  assert.equal(jobs.length, 2, 'both loops, no duplicate of either');
  assert.equal(jobs.filter((j) => j.prompt.includes('orbit-installation:')).length, 1);
  const personal = jobs.find((j) => j.id === 'hjob_personal_1');
  assert.equal(personal.enabled, true, 'the person\'s loop is untouched');
  const orbit = jobs.find((j) => j.prompt.includes('orbit-installation:'));
  assert.equal(orbit.schedule.expr, '0 9 * * *');
  assert.equal(orbit.enabled, true);

  // A retried install converges on the same two jobs.
  await adapter.ensure({ ...SPEC, conflictDecision: 'keep-both' });
  assert.equal(hermesJobs(sb).length, 2);
});

test('replace disables the personal job and never deletes it', async () => {
  const sb = sandbox();
  seedHermesPersonal(sb);
  const adapter = hermesAdapterFor(sb);
  const res = await adapter.ensure({ ...SPEC, conflictDecision: 'replace' });
  assert.equal(res.created, true);
  assert.equal(res.decision, 'replace');
  assert.deepEqual(res.replaced.map((r) => [r.jobId, r.action]), [['hjob_personal_1', 'paused']]);
  const jobs = hermesJobs(sb);
  assert.equal(jobs.length, 2, 'the personal row still exists');
  assert.equal(jobs.find((j) => j.id === 'hjob_personal_1').enabled, false, 'disabled, not deleted');
  assert.equal(jobs.find((j) => j.prompt.includes('orbit-installation:')).enabled, true);

  // Idempotent: the second replace neither adds a job nor fails.
  const again = await adapter.ensure({ ...SPEC, conflictDecision: 'replace' });
  assert.equal(again.replaced[0].action, 'already-disabled');
  assert.equal(hermesJobs(sb).length, 2);

  // And the person can restore their loop from the runtime itself.
  execFileSync(process.execPath, [FAKE_HERMES, 'cron', 'resume', 'hjob_personal_1'], {
    env: { ...sb.env, FAKE_HERMES_JOBS: join(sb.hermesHome, 'cron', 'jobs.json') },
  });
  assert.equal(hermesJobs(sb).find((j) => j.id === 'hjob_personal_1').enabled, true);
});

test('the documented default is keep-both, never replace', async () => {
  const sb = sandbox();
  seedHermesPersonal(sb);
  const adapter = hermesAdapterFor(sb);
  const res = await adapter.ensure({ ...SPEC, conflictDecision: 'default' });
  assert.equal(res.created, true);
  assert.equal(res.decision, 'keep-both');
  assert.equal(hermesJobs(sb).find((j) => j.id === 'hjob_personal_1').enabled, true);
  assert.equal(resolveConflictDecision('KEEP_BOTH'), 'keep-both');
  assert.equal(resolveConflictDecision('replace'), 'replace');
  assert.equal(resolveConflictDecision('nuke'), null);
});

test('a topic collision with a different cadence still asks', async () => {
  const sb = sandbox();
  // Weekly, 08:00 Monday — not the same time, but plainly the same subject.
  seedHermesPersonal(sb, {
    id: 'hjob_topic', name: 'Weekly quick wins review', prompt: 'Pick one small win for the site.',
    schedule: { kind: 'cron', expr: '0 8 * * 1' }, schedule_display: '0 8 * * 1',
  });
  const adapter = hermesAdapterFor(sb);
  const scan = await adapter.scanConflicts(SPEC);
  assert.equal(scan.needsDecision, true);
  assert.deepEqual(scan.conflicts[0].classes, ['same_topic']);
});

test('openclaw scans and gates the same way', async () => {
  const sb = sandbox();
  const personal = {
    id: 'job_personal_1', name: 'Inbox triage', description: 'Personal, not Orbit.',
    enabled: true, createdAtMs: Date.parse('2026-11-01T12:00:00Z'),
    schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'America/Los_Angeles' },
    sessionTarget: 'isolated', payload: { kind: 'agentTurn', message: 'Triage the inbox.' },
    declarationKey: null, nextRunAtMs: Date.parse('2026-12-07T17:00:00Z'), state: {},
  };
  writeFileSync(join(sb.ocState, 'jobs.json'), JSON.stringify([personal], null, 2));
  const adapter = ocAdapter(sb);
  const scan = await adapter.scanConflicts(SPEC);
  assert.equal(scan.needsDecision, true);
  const blocked = await adapter.ensure(SPEC);
  assert.equal(blocked.needsDecision, true);
  assert.equal(JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8')).length, 1);

  const kept = await adapter.ensure({ ...SPEC, conflictDecision: 'keep-both' });
  assert.equal(kept.created, true);
  const jobs = JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'));
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find((j) => j.id === 'job_personal_1').enabled, true);

  const replaced = await adapter.ensure({ ...SPEC, conflictDecision: 'replace' });
  assert.equal(replaced.replaced[0].action, 'disabled');
  const after = JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'));
  assert.equal(after.length, 2, 'replace disables; it never deletes');
  assert.equal(after.find((j) => j.id === 'job_personal_1').enabled, false);
});

test('cadence comparison is explicit about what it cannot compare', () => {
  assert.equal(cadenceMatch({ cron: '0 9 * * *' }, { cron: '0 9 * * *' }).basis, 'identical');
  // 10 minutes apart, same local clock: a collision within the 15-minute window.
  assert.equal(cadenceMatch({ cron: '0 9 * * *' }, { cron: '10 9 * * *' }).match, true);
  // 30 minutes apart is not the same cadence.
  assert.equal(cadenceMatch({ cron: '0 9 * * *' }, { cron: '30 9 * * *' }).match, false);
  // Weekly jobs on different days are different cadences.
  assert.equal(cadenceMatch({ cron: '0 9 * * 1' }, { cron: '0 9 * * 4' }).match, false);
  // A weekly job at the same clock time as a daily job does overlap on its day.
  assert.equal(cadenceMatch({ cron: '0 9 * * 1' }, { cron: '0 9 * * *' }).match, true);
  // 09:00 in two different zones is not the same instant.
  assert.equal(cadenceMatch({ cron: '0 9 * * *', timezone: 'UTC' }, { cron: '0 9 * * *', timezone: 'America/Los_Angeles' }).match, false);
  // Unparseable expressions are "unconfirmed", never a silent no.
  const unknown = cadenceMatch({ cron: '0 9 * * *' }, { cron: 'every morning' });
  assert.equal(unknown.match, false);
  assert.equal(unknown.unconfirmed, true);
  assert.equal(parseCron('0 9 * * *').hours.has(9), true);
  assert.equal(parseCron('*/15 8-18 * * 1-5').minutes.size, 4);
  assert.equal(parseCron('@daily'), null);
  assert.match(describeCron('0 9 * * *', 'America/Los_Angeles'), /every day at 09:00 \(America\/Los_Angeles\)/);
});

test('the conflict observation asks a question and never claims a schedule', () => {
  const base = {
    adapterVersion: '2', runtimeKind: 'hermes', observedFrom: 'runtime_store',
    transport: { ok: true, code: null, message: null },
    diagnosis: 'skill_package_missing',
    skillPresent: false, schedulePresent: false, scheduleEnabled: false,
    runtimeJobId: null, duplicateJobIds: [],
  };
  const result = {
    needsDecision: true,
    question: 'Your agent already runs \u201cMorning inbox triage\u201d \u2026 Keep both (default) or replace?',
    defaultDecision: 'keep-both',
    conflicts: [{ jobId: 'b89579efa0b8' }, { jobId: 'other-personal-job' }],
  };
  const observed = conflictObservation(base, result);
  assert.equal(observed.diagnosis, 'schedule_conflict', 'the product must ask, not show a missing schedule');
  assert.equal(observed.conflictSummary, result.question);
  assert.equal(observed.conflictDefault, 'keep-both');
  assert.deepEqual(observed.conflictJobIds, ['b89579efa0b8', 'other-personal-job']);
  // Honest about what the runtime contains: nothing was scheduled for this install.
  assert.equal(observed.schedulePresent, false);
  assert.equal(observed.runtimeJobId, null);
  // The rest of the observation is preserved, not replaced by the diagnosis.
  assert.equal(observed.transport.ok, true);
  assert.equal(observed.observedFrom, 'runtime_store');

  // A missing default can only ever be keep-both; replace is never inferred.
  const bare = conflictObservation(base, { question: 'q' });
  assert.equal(bare.conflictDefault, 'keep-both');
  assert.deepEqual(bare.conflictJobIds, []);
});
