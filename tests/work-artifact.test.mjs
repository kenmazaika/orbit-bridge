// Regression for D38: "put the section and the note into an artifact here" produced a
// promise ("I'll get it into Orbit") and a completed turn, but Artifacts stayed empty.
// The server has the seam (POST /objects with work_session_id creates the artifact and
// links it to the session); no client called it. These tests hold the bridge to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-artifact-'));
// The bridge reads ORBIT_AGENT_CMD once, at import, exactly as the installed service
// does. So the stand-in agent is one script that prints whatever payload the test
// wrote last — the command itself never changes.
const payloadFile = join(dir, 'payload.json');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));\n`);
const says = (payload) => writeFileSync(payloadFile, JSON.stringify(payload));
says({ reply: 'ok' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
const { saveWorkArtifact, workArtifactId, workAction, workPrompt } = await import('../bridge.mjs');

const WORK = { id: 'act_1', action: 'work.execute', work_id: 'work_abc123', mode: 'execute' };

function stubApi(handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method: init.method || 'GET', url: String(url), body };
    calls.push(call);
    const out = handler(call);
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status || 200, headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const sessionBody = {
  work: { title: 'Supported versions', goal: 'Decide 3.9', mode: 'guided', state: 'exploring' },
  messages: [{ role: 'user', text: 'put it in an artifact', kind: 'feedback' }],
};

test('the artifact id is derived from the session, so a revision is a new version', () => {
  assert.equal(workArtifactId(WORK), 'work-work_abc123');
  assert.equal(workArtifactId({ work_id: 'work/../etc passwd' }), 'work-work-etc-passwd');
  assert.equal(workArtifactId({}), '');
});

test('the prompt offers the artifact field and forbids the promise-instead', () => {
  const p = workPrompt(WORK, { state: sessionBody });
  assert.match(p, /"artifact":\{"title"/, 'the envelope must name the field');
  assert.match(p, /Does that in this turn|Do that in this turn/, 'it must happen in the turn that was asked');
  assert.match(p, /never say you will put it in Orbit later/i);
  assert.match(p, /if it is not in this object, it does not exist/i);
  const explore = workPrompt({ ...WORK, action: 'work.explore' }, { state: sessionBody });
  assert.match(explore, /"artifact":\{"title"/, 'asking in an explore thread is still a request for the document');
  assert.doesNotMatch(explore, /No plan, no artifact/, 'the blanket ban is what made the request impossible');
});

test('an artifact is created through the objects seam, then given its text', async () => {
  const api = stubApi((c) => {
    if (c.url.endsWith('/objects')) return { status: 201, body: { object: { id: 'work-work_abc123', externalId: 'work-work_abc123', title: 'Supported versions' } } };
    if (c.url.includes('/revisions')) return { status: 201, body: { revision: { id: 'rev_1' } } };
    return { body: {} };
  });
  try {
    const saved = await saveWorkArtifact(WORK, { title: 'Supported versions', markdown: '# Drop 3.9\n\nReason.' });
    assert.equal(saved.id, 'work-work_abc123');
    const create = api.calls[0];
    assert.equal(create.method, 'POST');
    assert.equal(create.url, 'https://orbit.example.com/api/v1/objects');
    assert.equal(create.body.kind, 'orbit.artifact');
    assert.equal(create.body.work_session_id, 'work_abc123', 'the session link is the whole point');
    assert.equal(create.body.externalId, 'work-work_abc123', 'a stable id, so the next turn is a version');
    const rev = api.calls[1];
    assert.equal(rev.url, 'https://orbit.example.com/api/v1/objects/work-work_abc123/revisions');
    assert.equal(rev.body.content, '# Drop 3.9\n\nReason.');
    assert.equal(rev.body.source, 'agent');
  } finally { api.restore(); }
});

test('an empty artifact is refused instead of shipping a blank draft', async () => {
  await assert.rejects(() => saveWorkArtifact(WORK, { title: 'Supported versions', markdown: '   ' }), /no text/);
  await assert.rejects(() => saveWorkArtifact(WORK, { markdown: 'text' }), /no title/);
  await assert.rejects(() => saveWorkArtifact({ action: 'work.execute' }, { title: 't', markdown: 'm' }), /no work session/);
});

test('a turn that returns the document finishes with the artifact already saved', async () => {
  says({
    reply: 'Drafted it — two placeholders need your cadence.',
    artifact: { title: 'Supported versions', markdown: '# Drop 3.9\n\n<effective date>.' },
    state: 'awaiting_feedback',
  });
  const api = stubApi((c) => {
    if (c.url.endsWith('/work/work_abc123')) return { body: sessionBody };
    if (c.url.endsWith('/objects')) return { status: 201, body: { object: { id: 'work-work_abc123', externalId: 'work-work_abc123' } } };
    if (c.url.includes('/revisions')) return { status: 201, body: { revision: { id: 'rev_1' } } };
    if (c.url.includes('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  });
  try {
    await workAction(WORK);
    const order = api.calls.map((c) => `${c.method} ${c.url.replace('https://orbit.example.com/api/v1', '')}`);
    const created = order.findIndex((o) => o === 'POST /objects');
    const completed = order.findIndex((o) => o.startsWith('POST /work/work_abc123/agent-result'));
    assert.ok(created > -1 && completed > created, `artifact must exist before the turn is reported done: ${order.join(' | ')}`);
    const done = api.calls.find((c) => c.url.includes('/agent-result'));
    assert.match(done.body.reply, /Drafted it/);
    assert.equal(done.body.result.links.at(-1).url, 'https://orbit.example.com/artifacts/work-work_abc123');
    assert.equal(done.body.result.links.at(-1).label, 'Supported versions');
  } finally { api.restore(); }
});

test('a failed create is reported as a failure, not as a delivered document', async () => {
  says({
    reply: 'Drafted it.',
    artifact: { title: 'Supported versions', markdown: '# Drop 3.9' },
    state: 'awaiting_feedback',
  });
  const api = stubApi((c) => {
    if (c.url.endsWith('/work/work_abc123')) return { body: sessionBody };
    if (c.url.endsWith('/objects')) return { status: 500, body: { error: 'boom' } };
    if (c.url.includes('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  });
  try {
    await workAction(WORK);
    const done = api.calls.find((c) => c.url.includes('/agent-result'));
    assert.match(done.body.reply, /could not be created/i);
    assert.match(done.body.reply, /only copy/);
    assert.equal(done.body.result, null, 'no link may claim an artifact that does not exist');
  } finally { api.restore(); }
});
