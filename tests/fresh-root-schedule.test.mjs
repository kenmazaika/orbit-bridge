// D1 regression: a first-ever scheduled install on a fresh Hermes root.
//
// The day-2 report's D1: a fresh Hermes root returns `scheduler_failed: ensure
// exited 3` while the installer records `status: installed`; a retry succeeds,
// so a new user is told the workflow is installed while nothing is scheduled.
//
// Two independent truths are pinned here:
//   1. The first CLI call on a root with no scheduler store provisions that
//      root (uv dependency sync); on the first such call in a disposable VM it
//      was still running when the 120 s ordinary deadline killed it. It must
//      get the first-run budget, not that deadline.
//   2. A job row is not a schedule: unless a live scheduler (gateway lock or a
//      fresh ticker heartbeat whose writer is still running) serves the
//      profile, the installation is pending — never active.
//
// Run: node --test tests/fresh-root-schedule.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hermesAdapter, reconcile, DEFAULT_COMMAND_TIMEOUT_MS, FIRST_RUN_COMMAND_TIMEOUT_MS,
  RuntimeUnavailable,
} from '../lib/native-schedule.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_HERMES = join(HERE, 'fixtures', 'fake-hermes.mjs');

const SPEC = {
  installationId: 'wfinst_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  skill: 'quick-wins',
  label: 'Quick Wins',
  cron: '0 9 * * *',
  timezone: 'America/Los_Angeles',
  prompt: 'Run the Quick Wins workflow. Load the quick-wins skill and follow it.',
};

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-d1-'));
  const home = join(root, 'home');
  const hermesHome = join(root, 'hermes');
  const source = join(root, 'source');
  mkdirSync(join(hermesHome, 'skills'), { recursive: true });
  mkdirSync(join(source, 'quick-wins'), { recursive: true });
  writeFileSync(join(source, 'quick-wins', 'SKILL.md'), [
    '---', 'name: quick-wins', 'description: Find one small improvement.', 'version: 1.0.0', '---', '',
    '# Quick Wins', '',
  ].join('\n'));
  const env = { ...process.env, HOME: home, HERMES_HOME: hermesHome, ORBIT_SKILL_SOURCE_DIRS: source };
  return { root, home, hermesHome, source, env, jobsPath: join(hermesHome, 'cron', 'jobs.json') };
}

/** Adapter over the fixture CLI that records the deadline each call was given. */
function instrumentedAdapter(sb, { failFirstCreate = null } = {}) {
  const calls = [];
  const adapter = hermesAdapter({
    env: sb.env,
    home: sb.home,
    jobsPath: sb.jobsPath,
    run: async (args, timeoutMs) => {
      calls.push({ args, timeoutMs });
      if (failFirstCreate && args[1] === 'create' && calls.filter((c) => c.args[1] === 'create').length === 1) {
        const err = new Error(failFirstCreate);
        if (/timed out/i.test(failFirstCreate)) { err.killed = true; err.signal = 'SIGTERM'; }
        throw err;
      }
      return execFileSync(process.execPath, [FAKE_HERMES, ...args], {
        env: { ...sb.env, FAKE_HERMES_JOBS: sb.jobsPath },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  });
  return { adapter, calls };
}

test('a first-ever install on a fresh root is given the provisioning budget, not the ordinary deadline', async () => {
  const sb = sandbox();
  const { adapter, calls } = instrumentedAdapter(sb);
  assert.equal(existsSync(sb.jobsPath), false, 'red: this root has never scheduled anything');

  const first = await adapter.ensure(SPEC);
  assert.equal(first.created, true);
  const create = calls.find((c) => c.args[1] === 'create');
  assert.equal(create.timeoutMs, FIRST_RUN_COMMAND_TIMEOUT_MS,
    'the call that makes the runtime provision itself gets the provisioning budget');
  assert.ok(FIRST_RUN_COMMAND_TIMEOUT_MS > DEFAULT_COMMAND_TIMEOUT_MS);

  // The store exists now: the ordinary deadline is back, so a hung scheduler
  // still fails fast instead of blocking for ten minutes.
  const { adapter: again, calls: later } = instrumentedAdapter(sb);
  await again.ensure(SPEC);
  const edit = later.find((c) => c.args[1] === 'edit');
  assert.equal(edit.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
});

test('a first-run timeout is an unobservable scheduler, never an absent schedule', async () => {
  const sb = sandbox();
  const { adapter } = instrumentedAdapter(sb, { failFirstCreate: 'Command timed out after 600000ms' });
  await assert.rejects(
    () => adapter.ensure(SPEC),
    (err) => err instanceof RuntimeUnavailable && err.code === 'runtime_timeout',
  );
  const observed = await adapter.verify(SPEC);
  assert.equal(observed.schedulePresent, false, 'the truth is "no native job", not "unknown"');
  assert.equal(observed.schedulerReady, false, 'nothing serves a fresh root that never started a gateway');
});

test('a job row with no live scheduler is pending, never active', async () => {
  const sb = sandbox();
  const { adapter } = instrumentedAdapter(sb);
  await adapter.ensure(SPEC);
  assert.equal(JSON.parse(readFileSync(sb.jobsPath, 'utf8')).jobs.length, 1, 'the row exists');

  const observed = await adapter.verify(SPEC);
  assert.equal(observed.schedulePresent, true);
  assert.equal(observed.scheduleEnabled, true);
  assert.equal(observed.schedulerReady, false, 'a fresh root has no gateway and no ticker heartbeat');

  const decision = reconcile({ desired: { ...SPEC }, observed });
  assert.equal(decision.status, 'pending');
  assert.ok(decision.reasons.some((r) => r.code === 'scheduler_not_running'),
    'the product must be told why it will not fire');
});

test('a fresh ticker heartbeat whose writer is alive proves the scheduler will fire', async () => {
  const sb = sandbox();
  const { adapter } = instrumentedAdapter(sb);
  await adapter.ensure(SPEC);
  mkdirSync(join(sb.hermesHome, 'cron'), { recursive: true });
  writeFileSync(join(sb.hermesHome, 'cron', 'ticker_heartbeat'),
    `${Date.now() / 1000} ${process.pid}\n`, 'utf8');

  const observed = await adapter.verify(SPEC);
  assert.equal(observed.schedulerReady, true, observed.schedulerEvidence);
  assert.match(observed.schedulerEvidence, /ticker heartbeat/);
  assert.equal(reconcile({ desired: { ...SPEC }, observed }).status, 'active');
});

test('a stale heartbeat or a dead writer is not proof of a scheduler', async () => {
  const sb = sandbox();
  const { adapter } = instrumentedAdapter(sb);
  await adapter.ensure(SPEC);
  mkdirSync(join(sb.hermesHome, 'cron'), { recursive: true });
  const heartbeat = join(sb.hermesHome, 'cron', 'ticker_heartbeat');

  // Fresh stamp, writer gone: Hermes refuses to call this proof as well.
  writeFileSync(heartbeat, `${Date.now() / 1000} 999999\n`, 'utf8');
  assert.equal((await adapter.verify(SPEC)).schedulerReady, false);

  // Live writer, stale stamp: the ticker stopped iterating.
  writeFileSync(heartbeat, `${(Date.now() - 10 * 60 * 1000) / 1000} ${process.pid}\n`, 'utf8');
  assert.equal((await adapter.verify(SPEC)).schedulerReady, false);
});

test('a gateway lock held by a live process is proof too', async () => {
  const sb = sandbox();
  const { adapter } = instrumentedAdapter(sb);
  await adapter.ensure(SPEC);
  writeFileSync(join(sb.hermesHome, 'gateway.lock'), JSON.stringify({ pid: process.pid }), 'utf8');
  const observed = await adapter.verify(SPEC);
  assert.equal(observed.schedulerReady, true, observed.schedulerEvidence);
  assert.match(observed.schedulerEvidence, /gateway lock/);
});
