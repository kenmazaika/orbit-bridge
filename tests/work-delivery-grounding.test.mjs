// D38, second pass: a delivery claim must be grounded in the artifact store, not in
// a sentence inside the model's reply.
//
// The first pass (work-artifact.test.mjs) made the bridge publish an `artifact` field
// so a promised document actually exists. That is not enough: when the payload is
// truncated the field is dropped and only the reply survives, and a turn with no
// artifact field can still say "the review copy is in this session now". These tests
// drive the real `workAction` handler against a stub artifact store and assert that
// "delivered" is only reported when the store has the revision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-delivery-'));
const payloadFile = join(dir, 'payload.json');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));\n`);
const says = (payload) => writeFileSync(payloadFile, JSON.stringify(payload));
says({ reply: 'ok' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
const { workAction } = await import('../bridge.mjs');

const WORK = { id: 'act_1', action: 'work.execute', work_id: 'work_abc123', mode: 'execute' };
const ARTIFACT_ID = 'work-work_abc123';
const SESSION = {
  work: { title: 'Supported versions', goal: 'Decide 3.9', mode: 'guided', state: 'working' },
  messages: [{ role: 'user', text: 'Put the section into an artifact.', kind: 'feedback' }],
};
const now = () => new Date().toISOString();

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

const resultPost = (api) => api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/work/work_abc123/agent-result'));

// The store answers used by every case. `revisions` is the artifact's real history.
function store({ artifactExists = true, currentRevisionId = 'rev_1', revisions = null } = {}) {
  const history = revisions || (artifactExists && currentRevisionId
    ? [{ id: currentRevisionId, number: 1, created_at: now(), source: 'agent' }]
    : []);
  return (c) => {
    if (c.url.endsWith('/work/work_abc123') && c.method === 'GET') return { body: SESSION };
    if (c.url.endsWith('/objects') && c.method === 'POST') {
      return { status: 201, body: { object: { id: ARTIFACT_ID, externalId: ARTIFACT_ID } } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'POST') {
      const rev = { id: 'rev_1', number: 1 };
      return { status: 201, body: { duplicate: false, revision: rev } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'GET') {
      return { body: { revisions: history } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}`) && c.method === 'GET') {
      if (!artifactExists) return { status: 404, body: { error: 'not_found' } };
      return { body: { object: { id: ARTIFACT_ID, title: 'Supported versions', currentRevisionId } } };
    }
    if (c.url.includes('/objects/ghost') && c.method === 'GET') return { status: 404, body: { error: 'not_found' } };
    if (c.url.endsWith('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  };
}

test('a claim backed by a genuinely published revision is delivered', async () => {
  says({
    reply: 'Drafted it — the note is in the artifact now.',
    artifact: { title: 'Supported versions', markdown: '# Drop 3.9\n\nReason.' },
    state: 'completed',
  });
  const api = stubApi(store({}));
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.match(done.body.reply, /Drafted it/);
    assert.doesNotMatch(done.body.reply, /could not be confirmed/i);
    assert.equal(done.body.result.delivery.confirmed, true);
    assert.equal(done.body.result.delivery.revisionId, 'rev_1');
    assert.equal(done.body.result.links.at(-1).url, 'https://orbit.example.com/artifacts/work-work_abc123');
    assert.equal(done.body.state, 'completed', 'a delivered turn keeps the model state');
  } finally { api.restore(); }
});

test('a revision the agent published itself is confirmed from the store, not from the prose', async () => {
  says({
    reply: 'The section is now in this session as **Supported versions**.',
    state: 'awaiting_feedback',
  });
  const old = { id: 'rev_old', number: 1, created_at: '2026-01-01T00:00:00.000Z', source: 'agent' };
  // Resolved after the turn starts (the test's clock is real), so it belongs to the turn.
  const fresh = { id: 'rev_new', number: 2, created_at: '2099-01-01T00:00:00.000Z', source: 'agent' };
  let objectReads = 0;
  const api = stubApi((c) => {
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'GET') {
      return { body: { revisions: [old, fresh] } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}`) && c.method === 'GET') {
      objectReads += 1;
      // The base is captured before the turn; the agent publishes rev_new during it.
      const currentRevisionId = objectReads === 1 ? 'rev_old' : 'rev_new';
      return { body: { object: { id: ARTIFACT_ID, title: 'Supported versions', currentRevisionId } } };
    }
    return store({ currentRevisionId: 'rev_new', revisions: [old, fresh] })(c);
  });
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.equal(done.body.result.delivery.confirmed, true);
    assert.equal(done.body.result.delivery.revisionId, 'rev_new');
    assert.match(done.body.reply, /now in this session/);
    assert.doesNotMatch(done.body.reply, /could not be confirmed/i);
  } finally { api.restore(); }
});

test('a claim with no revision produced is not delivered, and is described accurately', async () => {
  says({
    reply: 'The note is now in this session as **Supported versions**.',
    state: 'completed',
  });
  const api = stubApi(store({ artifactExists: false }));
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.match(done.body.reply, /no artifact revision was published in this turn/i);
    assert.match(done.body.reply, /could not be confirmed/i);
    assert.equal(done.body.result.delivery.confirmed, false);
    assert.equal(done.body.state, 'awaiting_feedback', 'a claimed-but-unconfirmed delivery is not "completed"');
    const artifactLinks = (done.body.result.links || []).filter((l) => /\/artifacts\//.test(l.url || ''));
    assert.equal(artifactLinks.length, 0, 'no link may claim a document that does not exist');
  } finally { api.restore(); }
});

test('a claim that references a non-existent artifact is not delivered', async () => {
  says({
    reply: 'Saved the revision to the artifact.',
    result: { summary: 'Done', links: [{ label: 'Ghost', url: 'https://orbit.example.com/artifacts/ghost' }] },
    state: 'completed',
  });
  const api = stubApi(store({ artifactExists: false }));
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.equal(done.body.result.delivery.confirmed, false);
    assert.match(done.body.reply, /could not be confirmed/i);
    const ghost = (done.body.result.links || []).filter((l) => /ghost/.test(l.url || ''));
    assert.equal(ghost.length, 0, 'the unverified link must not survive as evidence');
    assert.equal(done.body.state, 'awaiting_feedback');
  } finally { api.restore(); }
});

test('a truncated payload with a delivery claim but no recoverable artifact is not delivered', async () => {
  // The exact shape of session work_e482d631a7cc: a complete reply, an outer object
  // one brace short, and no artifact object anywhere in the text.
  writeFileSync(payloadFile, '{"reply":"The review copy is in this session now, as **Onboarding Review**.","state":"completed"');
  const api = stubApi(store({ artifactExists: false }));
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.match(done.body.reply, /The review copy is in this session now/);
    assert.match(done.body.reply, /could not be confirmed/i);
    assert.equal(done.body.result.delivery.confirmed, false);
    assert.equal(done.body.state, 'awaiting_feedback');
  } finally { api.restore(); }
});

test('duplicate completion stays idempotent and still reports the one revision', async () => {
  says({
    reply: 'Drafted it.',
    artifact: { title: 'Supported versions', markdown: '# Drop 3.9' },
    state: 'awaiting_feedback',
  });
  const revisionPosts = [];
  const api = stubApi((c) => {
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'POST') {
      revisionPosts.push(c.body);
      return { status: 201, body: { duplicate: true, revision: { id: 'revision_work_act_1', number: 1 } } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'GET') {
      return { body: { revisions: [{ id: 'revision_work_act_1', number: 1, created_at: now(), source: 'agent' }] } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}`) && c.method === 'GET') {
      return { body: { object: { id: ARTIFACT_ID, title: 'Supported versions', currentRevisionId: 'revision_work_act_1' } } };
    }
    return store({})(c);
  });
  try {
    await workAction(WORK);
    await workAction(WORK);
    assert.equal(revisionPosts.length, 2, 'both attempts post the deterministic revision id');
    assert.deepEqual(revisionPosts.map((b) => b.id), ['revision_work_act_1', 'revision_work_act_1']);
    const results = api.calls.filter((c) => c.url.endsWith('/agent-result'));
    assert.ok(results.length >= 2);
    for (const r of results) assert.equal(r.body.result.delivery.confirmed, true);
  } finally { api.restore(); }
});

test('a legitimate one-character revision is still accepted', async () => {
  says({ reply: 'Saved.', artifact: { title: 'T', markdown: 'x' }, state: 'awaiting_feedback' });
  const api = stubApi((c) => {
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'POST') {
      assert.equal(c.body.content, 'x');
      return { status: 201, body: { revision: { id: 'rev_short', number: 1 } } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}/revisions`) && c.method === 'GET') {
      return { body: { revisions: [{ id: 'rev_short', number: 1, created_at: now(), source: 'agent' }] } };
    }
    if (c.url.endsWith(`/objects/${ARTIFACT_ID}`) && c.method === 'GET') {
      return { body: { object: { id: ARTIFACT_ID, title: 'T', currentRevisionId: 'rev_short' } } };
    }
    return store({})(c);
  });
  try {
    await workAction(WORK);
    const done = resultPost(api);
    assert.equal(done.body.result.delivery.confirmed, true, 'no arbitrary length floor');
  } finally { api.restore(); }
});
