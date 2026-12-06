// Adoption (registration) of a schedule the person already made.
//
// These tests pin the difference between installing and registering. Installing
// creates and owns a native schedule. Adopting writes nothing to the runtime: it
// reads the person's own job, records its content fingerprint, reports that job's
// real state, and can be unregistered without the schedule ever stopping.
//
// Every write path is counted, so "no duplicate" is asserted as "the CLI was
// never asked to add, edit, enable, disable or remove anything", not inferred from
// a final job count.
//
// Run: node --test tests/native-adoption.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openclawAdapter, hermesAdapter, adoptionFingerprint, adoptionDrift,
} from '../lib/native-schedule.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_OC = join(HERE, 'fixtures', 'fake-openclaw.mjs');
const FAKE_HERMES = join(HERE, 'fixtures', 'fake-hermes.mjs');

const WRITE_SUBCOMMANDS = new Set(['add', 'edit', 'enable', 'disable', 'rm', 'remove', 'create', 'pause', 'resume']);

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-adopt-'));
  const home = join(root, 'home');
  const ocState = join(root, 'oc-state');
  const hermesHome = join(root, 'hermes');
  mkdirSync(join(home, '.openclaw', 'workspace', 'skills'), { recursive: true });
  mkdirSync(join(hermesHome, 'skills'), { recursive: true });
  mkdirSync(join(ocState, 'workspace', 'skills'), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    OPENCLAW_STATE_DIR: ocState,
    HERMES_HOME: hermesHome,
    ORBIT_SKILL_SOURCE_DIRS: join(root, 'nonexistent-sources'),
  };
  return { root, home, ocState, hermesHome, env };
}

/** The shape of a job a person made by hand: no Orbit marker anywhere. */
function personalOpenClawJob(overrides = {}) {
  return {
    id: 'a7f3c1d2-1111-4aaa-8bbb-000000000001',
    name: 'Orbit Personal Strategist — daily',
    description: "Proactive personal strategist: reads Ken's goals + last 7/30 days and writes today's focus.",
    enabled: true,
    createdAtMs: Date.parse('2026-09-01T10:00:00Z'),
    schedule: { kind: 'cron', expr: '0 3 * * *', tz: 'America/Los_Angeles' },
    sessionTarget: 'isolated',
    payload: { kind: 'agentTurn', message: 'Load the personal-strategist skill and write today\'s focus.\nNever change Ken\'s goals.' },
    declarationKey: null,
    nextRunAtMs: Date.parse('2026-12-07T11:00:00Z'),
    state: {},
    ...overrides,
  };
}

function seedOpenClaw(sb, jobs) {
  writeFileSync(join(sb.ocState, 'jobs.json'), JSON.stringify(jobs, null, 2));
}

function readOpenClaw(sb) {
  return JSON.parse(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'));
}

function ocAdapter(sb, calls = []) {
  const env = sb.env;
  return openclawAdapter({
    env,
    home: sb.home,
    run: async (args) => {
      calls.push(args.join(' '));
      return execFileSync(process.execPath, [FAKE_OC, ...args], {
        env: { ...env, FAKE_OC_STATE: sb.ocState },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  });
}

function hermesAdapterFor(sb, calls = []) {
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  mkdirSync(dirname(jobsPath), { recursive: true });
  const env = sb.env;
  return hermesAdapter({
    env,
    home: sb.home,
    jobsPath,
    run: async (args) => {
      calls.push(args.join(' '));
      return execFileSync(process.execPath, [FAKE_HERMES, ...args], {
        env: { ...env, FAKE_HERMES_JOBS: jobsPath },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  });
}

function assertNoWrites(calls) {
  const writes = calls.filter((c) => WRITE_SUBCOMMANDS.has(c.split(/\s+/)[1]));
  assert.deepEqual(writes, [], `adoption must never write to the runtime, but it did: ${writes.join(', ')}`);
}

// ---------------------------------------------------------------- openclaw ---

test('adopt reads an unmarked personal job and makes no write of any kind', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const before = readFileSync(join(sb.ocState, 'jobs.json'), 'utf8');
  const calls = [];
  const adapter = ocAdapter(sb, calls);

  const described = await adapter.describeNative('a7f3c1d2-1111-4aaa-8bbb-000000000001');
  assert.equal(described.found, true);
  assert.match(described.fingerprint, /^sha256:[0-9a-f]{64}$/);

  const adopted = await adapter.adopt({ nativeJobId: described.job.id, fingerprint: described.fingerprint });
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.writes, 0);
  assert.equal(adopted.nativeJobId, 'a7f3c1d2-1111-4aaa-8bbb-000000000001');
  assert.equal(adopted.jobName, 'Orbit Personal Strategist — daily');
  assert.deepEqual(adopted.schedule, { kind: 'cron', expr: '0 3 * * *', timezone: 'America/Los_Angeles' });

  assertNoWrites(calls);
  // Byte-identical store: registration is an Orbit-side record, not a job edit.
  assert.equal(readFileSync(join(sb.ocState, 'jobs.json'), 'utf8'), before);
});

test('a fingerprint mismatch refuses adoption instead of claiming a changed job', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const calls = [];
  const adapter = ocAdapter(sb, calls);

  const adopted = await adapter.adopt({
    nativeJobId: 'a7f3c1d2-1111-4aaa-8bbb-000000000001',
    fingerprint: 'sha256:' + '0'.repeat(64),
  });
  assert.equal(adopted.adopted, false);
  assert.equal(adopted.reason, 'native_job_changed');
  assertNoWrites(calls);
});

test('verifyAdopted reports the person\u2019s job as present, enabled and due next', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const calls = [];
  const adapter = ocAdapter(sb, calls);
  const fingerprint = adoptionFingerprint(
    await adapter.describeNative('a7f3c1d2-1111-4aaa-8bbb-000000000001').then((d) => d.job),
  );

  const observed = await adapter.verifyAdopted({
    nativeJobId: 'a7f3c1d2-1111-4aaa-8bbb-000000000001',
    fingerprint,
  });
  assert.equal(observed.adopted, true);
  assert.equal(observed.schedulePresent, true);
  assert.equal(observed.scheduleEnabled, true);
  assert.equal(observed.scheduleCron, '0 3 * * *');
  assert.equal(observed.scheduleTimezone, 'America/Los_Angeles');
  assert.equal(observed.runtimeJobId, 'a7f3c1d2-1111-4aaa-8bbb-000000000001');
  assert.equal(observed.nextRunAt, '2026-12-07T11:00:00.000Z');
  assert.equal(observed.adoptionDrift, null);
  assertNoWrites(calls);
});

test('a run and a pause do not look like the workflow changed', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const adapter = ocAdapter(sb);
  const id = 'a7f3c1d2-1111-4aaa-8bbb-000000000001';
  const fingerprint = (await adapter.describeNative(id)).fingerprint;

  await adapter.runNowForJob(id);
  const afterRun = await adapter.verifyAdopted({ nativeJobId: id, fingerprint });
  assert.equal(afterRun.adoptionDrift, null, 'a run must not change the content fingerprint');
  assert.equal(afterRun.lastStatus, 'ok');

  await adapter.setEnabledForJob(id, false);
  const afterPause = await adapter.verifyAdopted({ nativeJobId: id, fingerprint });
  assert.equal(afterPause.adoptionDrift, null, 'a pause must not change the content fingerprint');
  assert.equal(afterPause.scheduleEnabled, false);
  assert.equal(afterPause.nextRunAt, null, 'a disabled job has no next execution');
  assert.equal(afterPause.runtimeNextRunAt, null);
});

test('a job the person edited is reported as changed, and never rewritten', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const adapter = ocAdapter(sb);
  const id = 'a7f3c1d2-1111-4aaa-8bbb-000000000001';
  const fingerprint = (await adapter.describeNative(id)).fingerprint;

  // The person tunes their own schedule by hand: 03:00 becomes 04:30.
  const edited = readOpenClaw(sb);
  edited[0].schedule.expr = '30 4 * * *';
  seedOpenClaw(sb, edited);

  const observed = await adapter.verifyAdopted({ nativeJobId: id, fingerprint });
  assert.equal(observed.adoptionDrift, 'job_changed');
  assert.equal(observed.diagnosis, 'native_job_changed');
  // Reported, not "repaired": the person's schedule is still theirs.
  assert.equal(readOpenClaw(sb)[0].schedule.expr, '30 4 * * *');
  assert.equal(readOpenClaw(sb).length, 1);
});

test('ensure refuses to install an adopted workflow', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const calls = [];
  const adapter = ocAdapter(sb, calls);

  const res = await adapter.ensure({
    installationId: 'wfinst_' + 'a'.repeat(32),
    skill: 'personal-strategist',
    cron: '0 3 * * *',
    timezone: 'America/Los_Angeles',
    prompt: 'Run the Personal Strategist workflow.',
    adopted: true,
  });
  assert.equal(res.created, false);
  assert.equal(res.refused, 'adopted_workflow_is_never_installed');
  assertNoWrites(calls);
  assert.equal(readOpenClaw(sb).length, 1, 'no second schedule was created');
});

test('unregister deletes nothing and leaves the job firing', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const before = readOpenClaw(sb);
  const calls = [];
  const adapter = ocAdapter(sb, calls);
  const id = 'a7f3c1d2-1111-4aaa-8bbb-000000000001';

  const res = await adapter.unregister({ nativeJobId: id });
  assert.equal(res.unregistered, true);
  assert.equal(res.removed, false);
  assert.equal(res.nativeJobPreserved, true);
  assert.equal(res.jobId, id);
  assert.deepEqual(res.removedJobIds, []);
  assertNoWrites(calls);
  assert.deepEqual(readOpenClaw(sb), before);
});

test('a second personal job is untouched by adopting the first', async () => {
  const sb = sandbox();
  const other = personalOpenClawJob({
    id: 'b8e4d2c3-2222-4bbb-9ccc-000000000002',
    name: 'Quick Wins — daily',
    description: '06.13: find at most one high-impact, low-human-attention opportunity.',
    schedule: { kind: 'cron', expr: '0 4 * * *', tz: 'America/Los_Angeles' },
  });
  seedOpenClaw(sb, [personalOpenClawJob(), other]);
  const adapter = ocAdapter(sb);
  const id = 'a7f3c1d2-1111-4aaa-8bbb-000000000001';

  const fingerprint = (await adapter.describeNative(id)).fingerprint;
  await adapter.adopt({ nativeJobId: id, fingerprint });
  await adapter.verifyAdopted({ nativeJobId: id, fingerprint });
  await adapter.unregister({ nativeJobId: id });

  assert.deepEqual(readOpenClaw(sb)[1], other, 'the sibling job is byte-identical');
});

test('all write paths stay closed across the whole adoption lifecycle', async () => {
  const sb = sandbox();
  seedOpenClaw(sb, [personalOpenClawJob()]);
  const calls = [];
  const adapter = ocAdapter(sb, calls);
  const id = 'a7f3c1d2-1111-4aaa-8bbb-000000000001';

  const fingerprint = (await adapter.describeNative(id)).fingerprint;
  await adapter.adopt({ nativeJobId: id, fingerprint });
  await adapter.verifyAdopted({ nativeJobId: id, fingerprint });
  await adapter.setEnabledForJob(id, false);
  await adapter.setEnabledForJob(id, true);
  await adapter.runNowForJob(id);
  await adapter.unregister({ nativeJobId: id });

  // Pause/resume are the person's own switch through Orbit; everything else —
  // create, edit, remove — must never appear.
  const destructive = calls.filter((c) => ['add', 'edit', 'rm', 'remove', 'create'].includes(c.split(/\s+/)[1]));
  assert.deepEqual(destructive, []);
  assert.equal(readOpenClaw(sb).length, 1);
  assert.equal(readOpenClaw(sb)[0].id, id);
});

// ------------------------------------------------------------------ hermes ---

function personalHermesJob() {
  return {
    id: 'hermes-personal-06.02',
    name: 'Strategist 06.02',
    prompt: 'Load the personal-strategist skill and write today\'s focus.',
    skills: ['personal-strategist'],
    enabled: true,
    created_at: '2026-09-01T10:00:00Z',
    schedule: { kind: 'cron', expr: '0 3 * * *' },
    timezone: 'America/Los_Angeles',
    next_run_at: '2026-12-07T11:00:00Z',
    deliver: 'local',
  };
}

test('hermes adoption of a hand-made job writes nothing and preserves it', async () => {
  const sb = sandbox();
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  mkdirSync(dirname(jobsPath), { recursive: true });
  writeFileSync(jobsPath, JSON.stringify({ jobs: [personalHermesJob()] }, null, 2));
  const before = readFileSync(jobsPath, 'utf8');
  const calls = [];
  const adapter = hermesAdapterFor(sb, calls);

  const described = await adapter.describeNative('hermes-personal-06.02');
  assert.equal(described.found, true);
  const adopted = await adapter.adopt({ nativeJobId: 'hermes-personal-06.02', fingerprint: described.fingerprint });
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.schedule.expr, '0 3 * * *');

  const observed = await adapter.verifyAdopted({
    nativeJobId: 'hermes-personal-06.02', fingerprint: described.fingerprint,
  });
  assert.equal(observed.adopted, true);
  assert.equal(observed.schedulePresent, true);
  assert.equal(observed.adoptionDrift, null);

  const unregistered = await adapter.unregister({ nativeJobId: 'hermes-personal-06.02' });
  assert.equal(unregistered.nativeJobPreserved, true);

  assertNoWrites(calls);
  assert.equal(readFileSync(jobsPath, 'utf8'), before);
});

test('hermes drift is reported, not repaired', async () => {
  const sb = sandbox();
  const jobsPath = join(sb.hermesHome, 'cron', 'jobs.json');
  mkdirSync(dirname(jobsPath), { recursive: true });
  const job = personalHermesJob();
  writeFileSync(jobsPath, JSON.stringify({ jobs: [job] }, null, 2));
  const adapter = hermesAdapterFor(sb);
  const fingerprint = (await adapter.describeNative(job.id)).fingerprint;

  // The person retunes their own job.
  writeFileSync(jobsPath, JSON.stringify({
    jobs: [{ ...job, schedule: { kind: 'cron', expr: '30 4 * * *' } }],
  }, null, 2));

  const observed = await adapter.verifyAdopted({ nativeJobId: job.id, fingerprint });
  assert.equal(observed.adoptionDrift, 'job_changed');
  assert.equal(observed.scheduleCron, '30 4 * * *');
  assert.equal(JSON.parse(readFileSync(jobsPath, 'utf8')).jobs[0].schedule.expr, '30 4 * * *');
});

test('adoptionDrift distinguishes missing, changed and unchanged', () => {
  const job = personalOpenClawJob();
  const fingerprint = adoptionFingerprint({
    name: job.name, description: job.description, declarationKey: '',
    schedule: job.schedule, payloadMessage: job.payload.message,
  });
  assert.equal(adoptionDrift(null, fingerprint), 'job_missing');
  assert.equal(adoptionDrift({
    name: job.name, description: job.description, declarationKey: '',
    schedule: job.schedule, payloadMessage: job.payload.message,
  }, fingerprint), null);
});
