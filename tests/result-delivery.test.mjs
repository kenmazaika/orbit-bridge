// Result delivery is the last mile of a Work run, and the public bridge used to have no
// last mile: the result POST had no deadline, no retry and no copy. A `fetch failed` after
// a completed plan dropped the answer on the floor and the person saw a failed step.
//
// These tests drive the real `workAction` through the public edition's own transport
// (`apiRequest`) and a stub API, so they cover the wiring, not just the shared module:
//   - a failed result POST is retried with the same completed payload;
//   - a hung POST has a deadline and is classified as a transport failure;
//   - a result that still cannot be delivered is spooled, and the failure is typed;
//   - a spooled result is re-posted after a restart, idempotently;
//   - a definitive refusal (409) is not retried or spooled;
//   - a spooled result from another environment is never drained by this one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-public-result-delivery-'));
const controlFile = join(dir, 'agent-output.json');
const agentScript = join(dir, 'agent.mjs');
const agentRuns = join(dir, 'agent-runs.log');
const says = (payload) => writeFileSync(controlFile, JSON.stringify(payload));
says({ reply: 'Plan ready: three steps.', plan: { steps: [{ title: 'Draft the brief' }, { title: 'Review' }] } });
// The stand-in agent appends one line per invocation, so "the agent is never re-run for a
// delivery retry" is a counted fact rather than a claim.
writeFileSync(agentScript, `
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(agentRuns)}, 'run\\n');
process.stdout.write(readFileSync(${JSON.stringify(controlFile)}, 'utf8'));
`);

process.env.ORBIT_BASE = 'https://orbit.example.com';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
process.env.ORBIT_BRIDGE_RESULT_ATTEMPTS = '3';
process.env.ORBIT_BRIDGE_RESULT_HOLD_MS = '5000';
process.env.ORBIT_BRIDGE_RESULT_RETRY_BASE_MS = '10';
process.env.ORBIT_BRIDGE_RESULT_TIMEOUT_MS = '40';
process.env.ORBIT_BRIDGE_REQUEST_TIMEOUT_MS = '40';

const bridge = await import('../bridge.mjs');
const delivery = await import('../result-delivery.mjs');

const WORK = { id: 'act_1', action: 'work.plan', work_id: 'work_1', mode: 'plan' };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
});
const session = { work: { id: 'work_1', title: 'Draft the hiring brief', state: 'working' }, messages: [] };

// A request that never settles until its AbortSignal fires: a hung connection, not a
// refused one, so the bridge must impose the deadline itself.
const hang = (signal) => new Promise((_, reject) => {
  const abort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  if (!signal) return;
  if (signal.aborted) return abort();
  signal.addEventListener('abort', abort, { once: true });
});

function fakeOrbit({ result, state = () => session } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname.replace(/^\/api\/v1/, '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method || 'GET', body });
    if (path === '/work/work_1') return json(state());
    if (path.startsWith('/objects/')) return json({ object: null });
    if (path.endsWith('/progress')) return json({ ok: true });
    if (path.endsWith('/heartbeat')) return json({ ok: true });
    if (path.endsWith('/agent-result')) return result(init);
    if (path.endsWith('/fail')) return json({ ok: true });
    return json({ ok: true });
  };
  return calls;
}

const resultCalls = (calls) => calls.filter((c) => c.path.endsWith('/agent-result'));
const failCalls = (calls) => calls.filter((c) => c.path.endsWith('/fail'));
const runCount = () => {
  try { return readFileSync(agentRuns, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
};

function workDir(name) {
  const d = mkdtempSync(join(dir, name));
  return d;
}

async function runWork(d, { environment = null } = {}) {
  const outbox = new delivery.ResultOutbox(join(d, 'outbox'), { environment });
  await bridge.workAction(WORK, 'claim-token', { outbox });
  return outbox;
}

test('a failed result POST is retried and the completed plan is delivered', async () => {
  const d = workDir('retry');
  const runsBefore = runCount();
  try {
    let attempts = 0;
    const calls = fakeOrbit({
      result: async () => {
        attempts += 1;
        if (attempts <= 2) throw new TypeError('fetch failed');
        return json({ ok: true });
      },
    });
    const outbox = await runWork(d);
    assert.equal(attempts, 3, 'the completed result was posted again, not re-run');
    assert.equal(resultCalls(calls).length, 3);
    assert.equal(failCalls(calls).length, 0, 'no failure is reported when a retry lands');
    assert.equal(existsSync(join(d, 'outbox')), false, 'nothing was spooled');
    const bodies = resultCalls(calls).map((c) => c.body);
    assert.deepEqual(bodies[0], bodies.at(-1), 'every retry posts the same completed body');
    assert.equal(bodies.at(-1).actionId, 'act_1');
    assert.equal(bodies.at(-1).token, 'claim-token');
    assert.equal(bodies.at(-1).state, 'awaiting_direction');
    assert.equal(runCount() - runsBefore, 1, 'the agent ran once; delivery is not an execution retry');
    assert.equal(outbox.entries().length, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a hung result POST hits the deadline, is retried, then spooled and named', async () => {
  const d = workDir('hung');
  const runsBefore = runCount();
  try {
    const calls = fakeOrbit({ result: async (init) => hang(init.signal) });
    const started = Date.now();
    await assert.rejects(runWork(d), (error) => {
      assert.equal(error.code, 'result_delivery_deferred');
      assert.equal(error.transport, true);
      assert.equal(error.retryable, true);
      assert.equal(error.attempts, 3, 'retries are bounded');
      assert.ok(error.spoolPath, 'the completed result is kept on disk');
      return true;
    });
    assert.ok(Date.now() - started < 3000, 'the wait is bounded, not a hung slot');
    assert.equal(resultCalls(calls).length, 3, 'one POST per attempt');
    const files = readdirSync(join(d, 'outbox')).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 1);
    assert.equal(statSync(join(d, 'outbox', files[0])).mode & 0o777, 0o600, 'the spooled body carries the claim token');
    const spooled = JSON.parse(readFileSync(join(d, 'outbox', files[0]), 'utf8'));
    assert.equal(spooled.body.actionId, 'act_1');
    assert.equal(spooled.body.reply, 'Plan ready: three steps.');
    assert.equal(spooled.environment, null);
    assert.equal(runCount() - runsBefore, 1, 'a delivery retry never re-runs the agent');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a committed result whose response stalled is reconciled without a second write', async () => {
  const d = workDir('reconcile');
  try {
    let committed = false;
    let attempts = 0;
    const calls = fakeOrbit({
      state: () => (committed ? { ...session, lastAction: { id: 'act_1', status: 'completed' } } : session),
      result: async (init) => {
        attempts += 1;
        committed = true;
        return hang(init.signal);
      },
    });
    await runWork(d);
    assert.equal(attempts, 1, 'the server already applied the result; do not post it again');
    assert.equal(resultCalls(calls).length, 1);
    assert.equal(failCalls(calls).length, 0, 'a reconciled result is a success');
    assert.ok(calls.filter((c) => c.path === '/work/work_1').length >= 2,
      'the bridge checked the action state before retrying');
    assert.equal(existsSync(join(d, 'outbox')), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a spooled result is re-posted after a restart, with the same body', async () => {
  const d = workDir('restart');
  try {
    fakeOrbit({ result: async (init) => hang(init.signal) });
    await assert.rejects(runWork(d), (error) => error.code === 'result_delivery_deferred');
    assert.equal(readdirSync(join(d, 'outbox')).filter((name) => name.endsWith('.json')).length, 1);

    // A new process: a fresh outbox handle over the same directory, a reachable API.
    const calls = fakeOrbit({ result: async () => json({ ok: true, duplicate: true }) });
    const outbox = new delivery.ResultOutbox(join(d, 'outbox'), { environment: null });
    const delivered = await delivery.flushResultOutbox(bridge.apiRequest, outbox);
    assert.deepEqual(delivered, ['act_1']);
    assert.equal(outbox.entries().length, 0, 'the spool entry is removed after delivery');
    const [replayed] = resultCalls(calls);
    assert.equal(replayed.body.actionId, 'act_1');
    assert.equal(replayed.body.reply, 'Plan ready: three steps.');
    assert.equal(replayed.method, 'POST');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a definitive refusal is not retried or spooled', async () => {
  const d = workDir('refused');
  try {
    const calls = fakeOrbit({ result: async () => json({ error: 'stale_action' }, 409) });
    await assert.rejects(runWork(d), (error) => {
      assert.equal(error.status, 409);
      assert.ok(!error.spoolPath, 'a refusal is not a delivery candidate');
      return true;
    });
    assert.equal(resultCalls(calls).length, 1, 'a 4xx is not retried');
    assert.equal(existsSync(join(d, 'outbox')), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a spooled result from another environment is never drained by this one', async () => {
  const d = workDir('cross-env');
  try {
    const shared = join(d, 'outbox');
    const staging = new delivery.ResultOutbox(shared, { environment: 'staging' });
    staging.put('act_staging', {
      path: '/work/work_1/agent-result',
      body: { actionId: 'act_staging', reply: 'staging answer' },
    });
    const calls = fakeOrbit({ result: async () => json({ ok: true }) });
    const production = new delivery.ResultOutbox(shared, { environment: null });
    const delivered = await delivery.flushResultOutbox(bridge.apiRequest, production);
    assert.deepEqual(delivered, [], 'a foreign entry is not posted');
    assert.equal(resultCalls(calls).length, 0);
    assert.equal(production.entries().length, 1, 'and it is not deleted either');
    assert.equal(staging.entries().length, 1);

    // The paths themselves are disjoint when the environment is named.
    const envDir = (environment) => bridge.resultOutboxDir({
      XDG_STATE_HOME: d, ORBIT_BRIDGE_ENVIRONMENT: environment,
    });
    assert.notEqual(envDir('production'), envDir('staging'));
    assert.notEqual(envDir('staging'), envDir(undefined));
    assert.ok(envDir('staging').endsWith(join('staging', 'outbox')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a session read that stalls the body is still bounded', async () => {
  globalThis.fetch = async () => new Response(new ReadableStream({ start() {} }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const started = Date.now();
  await assert.rejects(bridge.apiRequest('/work/work_1', { timeoutMs: 60 }), (error) => {
    assert.equal(error.code, 'transport_timeout');
    assert.equal(error.transport, true);
    assert.equal(error.retryable, true);
    return true;
  });
  assert.ok(Date.now() - started < 1000);
});

test('a fetch failure is a retryable transport failure, not an unknown product error', async () => {
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(bridge.apiRequest('/work/work_1'), (error) => {
    assert.equal(error.code, 'transport_failure');
    assert.equal(error.transport, true);
    assert.equal(error.retryable, true);
    return true;
  });
});

test('a non-JSON redirect is reported with its status, and a 5xx is retryable', async () => {
  globalThis.fetch = async () => new Response('<html>login</html>', {
    status: 200, headers: { 'content-type': 'text/html' },
  });
  await assert.rejects(bridge.apiRequest('/work/work_1'), (error) => {
    assert.match(error.message, /expected JSON/);
    assert.equal(error.status, 200);
    assert.equal(error.retryable, false, 'a login page is configuration, not a transient fault');
    return true;
  });
  globalThis.fetch = async () => new Response('<html>bad gateway</html>', {
    status: 502, headers: { 'content-type': 'text/html' },
  });
  await assert.rejects(bridge.apiRequest('/work/work_1'), (error) => {
    assert.equal(error.status, 502);
    assert.equal(error.retryable, true, 'a proxy 502 is transient');
    return true;
  });
});
