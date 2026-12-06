// Process-level recovery evidence for result delivery.
//
// This starts the REAL bridge process against a local HTTP server and interrupts it the
// way a machine does: the server receives a committed result and then the socket dies, or
// the result endpoint is unreachable until after a restart. It is process isolation, not a
// VM clean-room — the same host, a separate state directory and a separate process group —
// and every assertion is about what the server and the disk actually contain.
//
// The two failures this guards:
//   1. a result POST whose response was lost after the server committed it must not be
//      written twice (the action is the authority, not the wire);
//   2. a result that cannot be delivered at all must be spooled, survive a SIGKILL, and be
//      delivered exactly once by the next process — without re-running the agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

const bridgePath = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const WORK_ID = 'work_proc';
const ACTION_ID = 'act_proc';

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

/**
 * A minimal Orbit API. `resultMode` decides what the agent-result endpoint does:
 *   'accept'  — record the result and answer 200 (a repeat is flagged as a duplicate)
 *   'drop'    — record it, then destroy the socket: committed, unreplied
 *   'refuse'  — 503 for every attempt
 */
function fakeOrbit({ resultMode, onResult } = {}) {
  const state = {
    mode: resultMode,
    actions: [{ id: ACTION_ID, action: 'work.plan', work_id: WORK_ID, mode: 'plan' }],
    completed: false,
    posts: [],
    accepted: [],
    duplicates: 0,
    failures: [],
    readiness: 0,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (path === '/agent/actions' && req.method === 'GET') {
        return json(res, 200, { requests: state.completed ? [] : state.actions });
      }
      if (path === `/agent/actions/${ACTION_ID}/claim`) {
        return json(res, 200, { ok: true, claim_token: 'claim-token', token: 'claim-token', attempt: 1, maxAttempts: 3 });
      }
      if (path.endsWith('/progress') || path.endsWith('/heartbeat')) return json(res, 200, { ok: true });
      if (path === `/work/${WORK_ID}` && req.method === 'GET') {
        return json(res, 200, {
          work: { id: WORK_ID, title: 'Draft the hiring brief', state: state.completed ? 'completed' : 'working' },
          messages: [],
          ...(state.completed ? { lastAction: { id: ACTION_ID, status: 'completed' } } : {}),
        });
      }
      if (path.startsWith('/objects/')) return json(res, 200, { object: null });
      if (path === `/work/${WORK_ID}/agent-result`) {
        state.posts.push(body);
        onResult?.(body);
        if (state.mode === 'refuse') return json(res, 503, { error: 'temporarily_unavailable' });
        state.accepted.push(body);
        state.completed = true;
        if (state.accepted.length > 1) state.duplicates += 1;
        if (state.mode === 'drop') { req.socket.destroy(); return; }
        return json(res, 200, { ok: true, duplicate: state.duplicates > 0 });
      }
      if (path.endsWith('/fail')) { state.failures.push(body); return json(res, 200, { ok: true }); }
      if (path === '/workflows/sync' || path === '/connections/readiness') {
        if (path === '/connections/readiness') state.readiness += 1;
        return json(res, 200, { ok: true });
      }
      return json(res, 200, { ok: true });
    });
  });
  return { server, state };
}

function makeHarness(root) {
  // `cleanRoomEnv()` puts HOME at <root>/home, so the bridge's state and cache live
  // there. The paths below are what the process will actually write.
  const home = join(root, 'home');
  const state = join(home, '.local', 'state');
  const cache = join(home, '.cache');
  mkdirSync(state, { recursive: true });
  mkdirSync(cache, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const control = join(root, 'agent-output.json');
  const runs = join(root, 'agent-runs.log');
  const agent = join(root, 'agent.mjs');
  writeFileSync(control, JSON.stringify({
    reply: 'Plan ready: three steps.',
    plan: { steps: [{ title: 'Draft the brief' }, { title: 'Review' }] },
    state: 'planned',
  }));
  writeFileSync(agent, `
import { appendFileSync, readFileSync } from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  // Separate the startup self-check turn from the work turn: a delivery retry must not
  // add a work turn, and only a work turn is counted below.
  appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ work: prompt.includes('Draft the hiring brief') }) + '\\n');
  process.stdout.write(readFileSync(${JSON.stringify(control)}, 'utf8'));
});
`.trim());
  return { state, cache, runs, agent, outbox: join(state, 'orbit-bridge', 'processtest', 'outbox') };
}

function startBridge({ root, harness, port }) {
  // The bridge refuses to launch an agent when HOME was swapped without a declared
  // clean room. Build the child environment with the bridge's own helper: every runtime
  // path lands under this test's throwaway root, and no personal state is inherited.
  const env = cleanRoomEnv({
    root,
    identity: 'orbit-bridge-process-test',
    overrides: {
      ORBIT_BASE: `http://127.0.0.1:${port}`,
      ORBIT_ARTIFACT_BRIDGE_TOKEN: 'orb_process_test',
      ORBIT_AGENT_CMD: `${process.execPath} ${harness.agent}`,
      ORBIT_BRIDGE_ENVIRONMENT: 'processtest',
      ORBIT_BRIDGE_WORKER: 'processtest',
      ORBIT_BRIDGE_INTERVAL_MS: '80',
      ORBIT_BRIDGE_RESULT_ATTEMPTS: '2',
      ORBIT_BRIDGE_RESULT_HOLD_MS: '800',
      ORBIT_BRIDGE_RESULT_RETRY_BASE_MS: '20',
      ORBIT_BRIDGE_RESULT_TIMEOUT_MS: '250',
      ORBIT_BRIDGE_REQUEST_TIMEOUT_MS: '250',
    },
  });
  // The bridge itself runs from the checkout; only the agent gets the clean room's cwd.
  const child = spawn(process.execPath, [bridgePath], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(String(chunk)));
  child.stderr.on('data', (chunk) => output.push(String(chunk)));
  return { child, output };
}

async function waitFor(predicate, { timeoutMs = 20000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

const workRuns = (file) => (existsSync(file)
  ? readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('"work":true')).length
  : 0);

async function withServerAndBridge({ resultMode, body }) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-process-'));
  const harness = makeHarness(root);
  const { server, state } = fakeOrbit({ resultMode });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const bridge = startBridge({ root, harness, port });
  try {
    await waitFor(() => (resultMode === 'drop' ? state.posts.length >= 1 : state.posts.length >= 2 || state.failures.length >= 1),
      { label: 'the first delivery attempt' });
    await body({ root, harness, state, bridge, port, server });
  } finally {
    await stop(bridge.child);
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

test('a result whose response is lost after commit is reconciled, not posted twice', async () => {
  await withServerAndBridge({
    resultMode: 'drop',
    body: async ({ harness, state, bridge }) => {
      // The bridge reconciled: one POST, one logical result, no spool, no failure report,
      // and the agent ran once.
      await waitFor(() => state.readiness >= 1, { label: 'startup readiness' });
      await new Promise((resolve) => setTimeout(resolve, 750));
      assert.equal(state.posts.length, 1, 'the committed result was not re-posted');
      assert.equal(state.accepted.length, 1, 'exactly one Feed/Inbox object was created');
      assert.equal(state.failures.length, 0, 'a reconciled delivery is a success');
      assert.equal(existsSync(harness.outbox), false, 'nothing was spooled');
      assert.equal(workRuns(harness.runs), 1, 'the agent ran once');
    },
  });
});

test('an undeliverable result is spooled, survives SIGKILL, and is delivered exactly once after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-process-'));
  const harness = makeHarness(root);
  const failing = fakeOrbit({ resultMode: 'refuse' });
  await new Promise((resolve) => failing.server.listen(0, '127.0.0.1', resolve));
  const failingPort = failing.server.address().port;
  let bridge = startBridge({ root, harness, port: failingPort });
  let healthy = null;
  try {
    await waitFor(() => failing.state.failures.length >= 1, { label: 'the typed failure report' });
    // The failure says the result was deferred and where it is, not that the product failed.
    const failure = failing.state.failures[0];
    assert.equal(failure.retryable, true);
    assert.match(failure.error, /result_delivery_deferred/);
    assert.match(failure.error, /spooled at/);
    const files = readdirSync(harness.outbox).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 1, 'the completed result is on disk');
    const spooled = JSON.parse(readFileSync(join(harness.outbox, files[0]), 'utf8'));
    assert.equal(spooled.environment, 'processtest', 'the entry is stamped with its environment');
    assert.equal(spooled.body.reply, 'Plan ready: three steps.');
    assert.equal(workRuns(harness.runs), 1);

    // A hard kill: no graceful shutdown, no chance to flush anything on the way out.
    await stop(bridge.child);

    const healthyServer = fakeOrbit({ resultMode: 'accept' });
    healthy = healthyServer;
    await new Promise((resolve) => healthyServer.server.listen(0, '127.0.0.1', resolve));
    bridge = startBridge({ root, harness, port: healthyServer.server.address().port });
    await waitFor(() => healthyServer.state.accepted.length >= 1, { label: 'the spooled result to be re-posted' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(healthyServer.state.accepted.length, 1, 'delivered exactly once');
    assert.equal(healthyServer.state.duplicates, 0, 'no duplicate Feed/Inbox object');
    assert.equal(healthyServer.state.accepted[0].actionId, ACTION_ID);
    assert.equal(healthyServer.state.accepted[0].reply, 'Plan ready: three steps.');
    assert.equal(readdirSync(harness.outbox).filter((name) => name.endsWith('.json')).length, 0, 'the spool is drained');
    assert.equal(workRuns(harness.runs), 1, 'the restart did not re-run the agent');
  } finally {
    await stop(bridge.child);
    await new Promise((resolve) => failing.server.close(resolve));
    if (healthy) await new Promise((resolve) => healthy.server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
