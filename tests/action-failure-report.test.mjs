// A failed action must record the real failure.
//
// The bridge claims an action, then runs the handler. When the handler refuses (a
// publish with publishing disabled, for example), the failure report is posted from
// the poll loop in `main` — a different scope from the claim. The server fences that
// update on the claim token: a report without one is answered 409 claim_lost, the row
// stays `claimed` until its lease sweeps, and the person is told the outcome is
// unknown instead of why the step refused.
//
// These tests start the REAL bridge process against a fake Orbit that enforces the
// same fence as the worker (`failAction`). Nothing here re-implements the bridge's
// reporting path: the assertion is about what the server actually recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

const bridgePath = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const ACTION_ID = 'act_publish';

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

/**
 * A fake Orbit that keeps one action row and fences `/fail` on the claim token
 * exactly the way `failAction` does:
 *   - a row that holds a claim only accepts a report carrying that same token;
 *   - a token-less report can never match, so the update is refused (409 claim_lost);
 *   - an accepted report moves the row to `failed` (no retry) or `stale` (retryable),
 *     records the error text, and releases the claim.
 */
function fakeOrbit() {
  const state = {
    row: { status: 'submitted', claim_token: null, error: null, attempts: 0, next_attempt_at: null },
    claims: 0,
    failPosts: [],
    rejections: [],
    claimsRefused: 0,
  };
  const live = ['claimed', 'working', 'needs_input', 'stale'];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (path === '/agent/actions' && req.method === 'GET') {
        const ready = state.row.status === 'submitted' || state.row.status === 'pending'
          || (state.row.status === 'stale'
            && (!state.row.next_attempt_at || state.row.next_attempt_at <= new Date().toISOString()));
        return json(res, 200, {
          requests: ready
            ? [{ id: ACTION_ID, action: 'artifact.publish', article_id: 'art_1', options: { confirm: true } }]
            : [],
        });
      }
      if (path === `/agent/actions/${ACTION_ID}/claim` && req.method === 'POST') {
        const ready = state.row.status === 'submitted' || state.row.status === 'pending'
          || state.row.status === 'stale';
        if (!ready) {
          state.claimsRefused += 1;
          return json(res, 409, { error: 'already_claimed' });
        }
        state.claims += 1;
        state.row.status = 'claimed';
        state.row.attempts += 1;
        state.row.claim_token = `ct-${state.claims}`;
        return json(res, 200, {
          ok: true, claim_token: state.row.claim_token, attempt: state.row.attempts, maxAttempts: 3,
        });
      }
      if (path === `/agent/actions/${ACTION_ID}/fail` && req.method === 'POST') {
        state.failPosts.push(body || {});
        const token = body && typeof body.token === 'string' ? body.token : undefined;
        // The fence. A live claim can only be settled by the process that took it.
        if (state.row.claim_token && token !== state.row.claim_token) {
          state.rejections.push({ reason: 'claim_lost', token: token ?? null, status: 409 });
          return json(res, 409, { error: 'claim_lost' });
        }
        if (!live.includes(state.row.status)) {
          state.rejections.push({ reason: 'invalid_transition', token: token ?? null, status: 409 });
          return json(res, 409, { error: 'invalid_transition', status: state.row.status });
        }
        const retryable = body?.retryable !== false;
        state.row.status = retryable ? 'stale' : 'failed';
        state.row.error = String(body?.error || '');
        state.row.claim_token = null;
        state.row.next_attempt_at = retryable
          ? new Date(Date.now() + 60000).toISOString()
          : null;
        return json(res, 200, { ok: true });
      }
      if (path.endsWith('/progress') || path.endsWith('/heartbeat')) return json(res, 200, { ok: true });
      if (path.startsWith('/work/')) return json(res, 200, { work: null, messages: [] });
      return json(res, 200, { ok: true });
    });
  });
  return { server, state };
}

function startBridge({ root, port }) {
  const home = join(root, 'home');
  mkdirSync(join(home, '.local', 'state'), { recursive: true });
  mkdirSync(join(home, '.cache'), { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const agent = join(root, 'agent.mjs');
  // Only the startup self-check turn reaches the agent: the publish handler refuses
  // before any turn starts, which is the real `publish_not_enabled` path.
  writeFileSync(agent, `
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ reply: 'ready', state: 'noop', prompt_seen: prompt.length > 0 }));
});
`.trim());
  const env = cleanRoomEnv({
    root,
    identity: 'orbit-bridge-action-failure-test',
    overrides: {
      ORBIT_BASE: `http://127.0.0.1:${port}`,
      ORBIT_ARTIFACT_BRIDGE_TOKEN: 'orb_action_failure_test',
      ORBIT_AGENT_CMD: `${process.execPath} ${agent}`,
      ORBIT_BRIDGE_ENVIRONMENT: 'actionfailuretest',
      ORBIT_BRIDGE_WORKER: 'actionfailuretest',
      ORBIT_BRIDGE_INTERVAL_MS: '60',
      ORBIT_BRIDGE_RESULT_ATTEMPTS: '2',
      ORBIT_BRIDGE_RESULT_RETRY_BASE_MS: '20',
      ORBIT_BRIDGE_RESULT_TIMEOUT_MS: '500',
      ORBIT_BRIDGE_REQUEST_TIMEOUT_MS: '500',
      // Publishing is deliberately not enabled: the handler refuses immediately,
      // which is the refusal the failure report must carry.
      ORBIT_PUBLISH_ENABLED: '0',
    },
  });
  const child = spawn(process.execPath, [bridgePath], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(String(chunk)));
  child.stderr.on('data', (chunk) => output.push(String(chunk)));
  return { child, output, agent };
}

async function waitFor(predicate, { timeoutMs = 20000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

// The clean room refuses a root inside the operator's own runtime state, and some
// runners point TMPDIR into it. Keep the disposable root outside any of that.
const TEST_TMP = process.env.ORBIT_BRIDGE_TEST_TMP || '/tmp';

async function withBridge(body) {
  const root = mkdtempSync(join(TEST_TMP, 'orbit-action-failure-'));
  const { server, state } = fakeOrbit();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const bridge = startBridge({ root, port });
  try {
    const claimed = await waitFor(() => state.claims >= 1, { label: 'the action to be claimed' });
    assert.equal(claimed, true, `the bridge never claimed the action:\n${bridge.output.join('')}`);
    await body({ state, bridge, root });
  } finally {
    await stop(bridge.child);
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

test('a refused action records its real error on the claimed row, not "outcome unknown"', async () => {
  await withBridge(async ({ state, bridge }) => {
    // Give the failure report every chance to land: the poll loop is 60 ms, the
    // report itself retries, and the server answers immediately.
    const settled = await waitFor(
      () => state.failPosts.length >= 1 && state.row.error !== null,
      { timeoutMs: 10000, label: 'the failure report' },
    );
    assert.equal(settled, true,
      `the failure report never settled the row:\n${bridge.output.join('')}`);
    // The report must carry the claim it is settling.
    assert.equal(state.failPosts[0].token, 'ct-1',
      'the failure report omitted the claim token, so the server could not fence on it');
    assert.equal(state.rejections.length, 0,
      `the server refused the report: ${JSON.stringify(state.rejections)}`);
    // The row records the refusal the handler raised, not a lease sweep.
    assert.match(state.row.error, /publish_not_enabled/,
      `the row lost the real error (got ${JSON.stringify(state.row.error)})`);
    assert.ok(['failed', 'stale'].includes(state.row.status),
      `the row stayed ${state.row.status}; the step never reported its failure`);
  });
});

test('a report for a claim the bridge does not hold is refused, and not retried as transport', async () => {
  // The fence is server-side and must keep working: a token that does not match the
  // live claim is refused, and a refusal is not retried (httpFailure marks it
  // non-retryable) — the loop must not hammer the endpoint.
  const { server, state } = fakeOrbit();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    // Claim as another process would, after the poller stopped holding it.
    state.row.status = 'claimed';
    state.row.claim_token = 'ct-other';
    const { reportActionFailure } = await import('../result-delivery.mjs');
    const api = async (path, { method, body }) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        const error = new Error(`${method} ${path} -> ${res.status} ${detail.error || ''}`.trim());
        error.status = res.status;
        error.retryable = res.status >= 500;
        throw error;
      }
      return res.json();
    };
    const reported = await reportActionFailure(api, ACTION_ID, 'stale claim report', 'ct-gone', {
      attempts: 3, retryDelayMs: 10, log: { error() {} },
    });
    assert.equal(reported, false, 'a refused report is not a delivery');
    assert.equal(state.failPosts.length, 1, 'a 409 must not be retried');
    assert.equal(state.row.status, 'claimed');
    assert.equal(state.row.error, null, 'the refused report must not write the row');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
