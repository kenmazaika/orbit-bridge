// An API call succeeding is not the same thing as the agent having executed.
//
// The v2 failure: the bridge's own HTTP posts all returned 200 while the thing
// posted was the runtime's transport envelope instead of the person's answer, so
// Orbit stored "success" and the chat pane showed `{"reply":"…`. These tests drive
// the real `workAction` handler with the real captured runtime output and a stub
// API, and assert the boundary: a readable answer is posted as a result; an
// unreadable one fails the turn and posts nothing. The parser itself is covered by
// tests/agent-payload.test.mjs; this is the contract that uses it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

const dir = mkdtempSync(join(tmpdir(), 'orbit-work-exec-'));
// The bridge reads ORBIT_AGENT_CMD once, at import. One script prints whatever the
// control file holds, so each case can change only the runtime's output.
const controlFile = join(dir, 'agent-output.json');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, `
import { readFileSync } from 'node:fs';
const c = JSON.parse(readFileSync(${JSON.stringify(controlFile)}, 'utf8'));
if (c.err) process.stderr.write(c.err);
if (c.out) process.stdout.write(c.out);
process.exit(c.code || 0);
`);
const says = (control) => writeFileSync(controlFile, JSON.stringify(control));
says({ out: '{"reply":"ok"}' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
const { workAction } = await import('../bridge.mjs');

const WORK = { id: 'act_1', action: 'work.execute', work_id: 'work_abc123', mode: 'execute' };
const SESSION = {
  work: { title: 'Turn the hiring plan into a one-page brief', goal: 'Produce the brief', mode: 'guided', state: 'working' },
  messages: [{ role: 'user', text: 'Turn the plan we worked on into a brief.' }],
};

function stubApi(handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method: init.method || 'GET', url: String(url), body };
    calls.push(call);
    const out = handler(call) || {};
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status || 200, headers: { 'content-type': 'application/json' },
    });
  };
  return {
    calls,
    posted: (suffix) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(suffix)),
    restore: () => { globalThis.fetch = real; },
  };
}

const baseRoutes = (c) => {
  if (c.url.endsWith('/work/work_abc123') && c.method === 'GET') return { body: SESSION };
  if (c.url.includes('/agent/actions/') && c.url.endsWith('/progress')) return { body: { ok: true } };
  if (c.url.includes('/agent/actions/') && c.url.endsWith('/fail')) return { body: { ok: true } };
  if (c.url.endsWith('/work/work_abc123/agent-result')) return { body: { ok: true } };
  return { body: {} };
};

test('a transport envelope is never posted as the answer', async () => {
  // The exact stored message from v2: a fenced contract, one brace short.
  says({ out: fixture('obs-01-partial-fenced-envelope.txt') });
  const api = stubApi(baseRoutes);
  try {
    await workAction(WORK);
    const results = api.posted('/work/work_abc123/agent-result');
    assert.equal(results.length, 1, `expected exactly one reported result, saw ${results.length}`);
    const { reply } = results[0].body;
    assert.ok(reply.startsWith('Read the brief and checked it end to end.'),
      `the human reply was not recovered: ${JSON.stringify(reply.slice(0, 120))}`);
    assert.ok(reply.length > 500, 'the reply was truncated to a stub');
    assert.ok(!reply.includes('```'), 'a code fence reached the conversation');
    assert.ok(!/"reply"\s*:/.test(reply), 'the contract wrapper reached the conversation');
    assert.ok(!/"payloads"|"usage"|"costUsd"/.test(reply), 'transport fields reached the conversation');
    assert.equal(results[0].body.state, 'awaiting_feedback', 'the turn did not return the ball to the person');
  } finally { api.restore(); }
});

test('a runtime that answers with an error envelope fails the turn, posts no result, and leaks nothing', async () => {
  says({ out: fixture('real-openclaw-error-envelope.json') });
  const api = stubApi(baseRoutes);
  try {
    let error;
    try { await workAction(WORK); } catch (e) { error = e; }
    assert.ok(error, 'an unreadable answer was reported as a completed turn');
    assert.match(error.message, /could not be read/i, `unexpected failure: ${error.message}`);
    assert.equal(api.posted('/work/work_abc123/agent-result').length, 0,
      'an unreadable answer was still posted to Orbit');
    assert.ok(!/api\.openai\.com|cf-ray|req_0b1d/.test(error.message),
      'the failure message leaks the provider diagnostic');
    // The claim was marked working first, so the poller's failure path can settle it.
    assert.ok(api.posted('/agent/actions/act_1/progress').length >= 1,
      'the action was never marked started');
  } finally { api.restore(); }
});

test('a readable runtime envelope is posted as the person’s answer', async () => {
  says({ out: fixture('real-openclaw-exec-envelope.json') });
  const api = stubApi(baseRoutes);
  try {
    await workAction(WORK);
    const results = api.posted('/work/work_abc123/agent-result');
    assert.equal(results.length, 1);
    assert.equal(results[0].body.reply, 'ready');
    assert.equal(results[0].body.result, null, 'a result was invented from a bare reply');
    assert.equal(api.posted('/agent/actions/act_1/fail').length, 0);
  } finally { api.restore(); }
});

test('a nonzero exit is a typed failure with the diagnostic redacted, not an empty success', async () => {
  says({ code: 3, err: 'Authorization: Bearer orb_live_secret_should_not_leak\nprovider exited 3' });
  const api = stubApi(baseRoutes);
  try {
    let error;
    try { await workAction(WORK); } catch (e) { error = e; }
    assert.ok(error, 'a crashed runtime was reported as a completed turn');
    assert.match(error.message, /agent exited 3/i);
    assert.ok(!error.message.includes('orb_live_secret_should_not_leak'), 'the token leaked into the failure message');
    assert.equal(api.posted('/work/work_abc123/agent-result').length, 0);
  } finally { api.restore(); }
});
