// Repairs B (D2): the deliver-to contract chosen on an accepted plan is honoured
// by the public bridge — the prompt names the destination, an `artifact` field
// publishes onto the chosen artifact, and a CLI revision on that artifact is
// confirmed from the store even when the result only names it as a bare id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-repairs-b-'));
const payloadFile = join(dir, 'payload.json');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));\n`);
const says = (payload) => writeFileSync(payloadFile, JSON.stringify(payload));
says({ reply: 'ok' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
const { workAction, workPrompt, deliveryDestination } = await import('../bridge.mjs');

const WORK = { id: 'act_rb1', action: 'work.execute', work_id: 'work_abc123', mode: 'execute' };
const DEST = 'cr14-attachment-artifact';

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
    restore: () => { globalThis.fetch = real; },
  };
}

const resultPost = (api) => api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/work/work_abc123/agent-result'));

function stateWith(deliverTo, extra = {}) {
  return {
    work: {
      title: 'CR14 editorial', goal: 'Write a short piece.', mode: 'guided', state: 'working',
      genesis: { type: 'artifact', title: 'CR14 editorial', artifact_id: DEST, ref: DEST, snapshot: '' },
      ...extra.work,
    },
    messages: [{ role: 'user', text: 'Go ahead.', kind: 'feedback' }],
    plans: [],
    currentPlan: deliverTo ? { id: 'p1', revision: 1, status: 'accepted', goal: 'Write a short piece.', rationale: 'r', steps: [], skill: 'document-review', deliverTo } : null,
  };
}

function storeSession(state, { objectExists = true, currentRevisionId = 'rev_1', revisions = null } = {}) {
  const history = revisions || [{ id: currentRevisionId, number: 1, created_at: '2099-01-01T00:00:00.000Z', source: 'cli' }];
  return (c) => {
    if (c.url.endsWith('/work/work_abc123') && c.method === 'GET') return { body: state };
    if (c.url.endsWith(`/objects/${DEST}/revisions`) && c.method === 'GET') return { body: { revisions: history } };
    if (c.url.endsWith(`/objects/${DEST}`) && c.method === 'GET') {
      if (!objectExists) return { status: 404, body: { error: 'not_found' } };
      return { body: { object: { id: DEST, title: 'CR14 attachment analysis', currentRevisionId } } };
    }
    if (c.url.endsWith('/objects') && c.method === 'POST') {
      return { status: 201, body: { object: { id: DEST, externalId: DEST } } };
    }
    if (c.url.endsWith('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  };
}

test('D2: deliver-to prompt names the chosen artifact and the exact revise command', () => {
  const state = stateWith({ kind: 'artifact', mode: 'existing', artifact_id: DEST });
  const p = workPrompt(WORK, { state });
  assert.match(p, new RegExp(`DESTINATION — existing Orbit artifact ${DEST}`));
  assert.match(p, new RegExp(`orbit artifact revise ${DEST}`));
  assert.match(p, /--work-session work_abc123/);
  assert.match(p, /IS the delivery/);
});

test('D2: a session destination asks for no artifact', () => {
  const state = stateWith({ kind: 'session' });
  const p = workPrompt(WORK, { state });
  assert.match(p, /DESTINATION — this Work session/);
  assert.match(p, /do NOT create or revise an Orbit artifact/i);
  assert.equal(deliveryDestination(state).kind, 'session');
});

test('D2: an artifact field publishes onto the chosen existing artifact (no new object)', async () => {
  says({ reply: 'Revised it.', artifact: { title: 'CR14', markdown: '# Piece\n\nBody.' }, state: 'completed' });
  const api = stubApi(storeSession(stateWith({ kind: 'artifact', mode: 'existing', artifact_id: DEST })));
  try {
    await workAction(WORK);
    const created = api.calls.filter((c) => c.url.endsWith('/objects') && c.method === 'POST');
    assert.equal(created.length, 0, 'the chosen artifact is revised, not a new sibling created');
    const revisions = api.calls.filter((c) => c.url.endsWith(`/objects/${DEST}/revisions`) && c.method === 'POST');
    assert.equal(revisions.length, 1);
    const done = resultPost(api);
    assert.equal(done.body.result.delivery.confirmed, true);
    assert.equal(done.body.result.delivery.artifactId, DEST);
    assert.equal(done.body.result.artifactId, DEST);
  } finally { api.restore(); }
});

test('D2: a CLI revision on the chosen artifact is confirmed from a bare-id link', async () => {
  says({ reply: 'Published revision 1 of the editorial.', result: { summary: 'Published', links: [DEST, 'rev_1'], artifactId: null }, state: 'completed' });
  const api = stubApi(storeSession(stateWith({ kind: 'artifact', mode: 'existing', artifact_id: DEST })));
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.equal(done.body.result.delivery.confirmed, true, JSON.stringify(done.body));
    assert.equal(done.body.result.delivery.artifactId, DEST);
    assert.equal(done.body.result.delivery.revisionId, 'rev_1');
    assert.equal(done.body.result.artifactId, DEST);
  } finally { api.restore(); }
});

test('D2: a session destination never writes an artifact and confirms the session delivery', async () => {
  says({ reply: 'Here is the piece in the reply.', artifact: { title: 'Piece', markdown: '# Piece\n\nBody.' }, state: 'completed' });
  const api = stubApi(storeSession(stateWith({ kind: 'session' })));
  try {
    await workAction(WORK);
    const writes = api.calls.filter((c) => c.method === 'POST' && /\/objects/.test(c.url));
    assert.equal(writes.length, 0, 'no artifact is created or revised for a session destination');
    const done = resultPost(api);
    assert.deepEqual(done.body.result.delivery, { confirmed: true, destination: 'session' });
  } finally { api.restore(); }
});
