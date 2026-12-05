// The incident: a 19,158-byte revision became current, then ~13 seconds later an
// automatic Work-result publish (a 20-byte transport value, no expected base) made
// itself current. The fix is a contract, not a placeholder blacklist:
//
//   * one publication path is authoritative per turn;
//   * the automatic path sends the base it read BEFORE the agent ran, so an explicit
//     revision makes it a 409 that preserves the newer revision;
//   * file content is resolved and validated, or the publish fails by name;
//   * the automatic publish is idempotent per action.
//
// These exercise the real bridge module with an injected HTTP API and a stand-in agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-authority-'));
const workspace = join(dir, 'workspace');
mkdirSync(workspace, { recursive: true });
const payloadFile = join(dir, 'payload.json');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));\n`);
const says = (payload) => writeFileSync(payloadFile, JSON.stringify(payload));
says({ reply: 'ok' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
process.env.ORBIT_ARTIFACT_ROOT = workspace;
delete process.env.ORBIT_HERMES_WORKSPACE;
delete process.env.ORBIT_OPENCLAW_WORKSPACE;

const { saveWorkArtifact, workAction, workPrompt, resolveArtifactFile, readArtifactSource } =
  await import('../bridge.mjs');

const WORK = { id: 'act_1', action: 'work.execute', work_id: 'work_abc123', mode: 'execute' };
const ARTIFACT = 'work-work_abc123';
const sessionBody = {
  work: { title: 'Module 4 facilitator guide', goal: 'Revise it', mode: 'execute', state: 'working' },
  messages: [{ role: 'user', text: 'tighten the guide', kind: 'feedback' }],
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
  return { calls, restore: () => { globalThis.fetch = real; } };
}

// The API shape the bridge talks to. `base` is the artifact the turn started on;
// `revision` decides whether the automatic publish is accepted or conflicts.
function workApi({ base = null, revisionStatus = 201, revisionBody, createStatus = 201 } = {}) {
  return stubApi((c) => {
    if (c.method === 'GET' && c.url.endsWith(`/objects/${ARTIFACT}`)) {
      return base
        ? { body: { object: { id: ARTIFACT, externalId: ARTIFACT, title: base.title || 'Module 4 facilitator guide', currentRevisionId: base.revisionId } } }
        : { status: 404, body: { error: 'not_found' } };
    }
    if (c.method === 'GET' && c.url.endsWith('/work/work_abc123')) return { body: sessionBody };
    if (c.method === 'POST' && c.url.endsWith('/objects')) {
      return { status: createStatus, body: { object: { id: ARTIFACT, externalId: ARTIFACT, title: 'Module 4 facilitator guide' } } };
    }
    if (c.method === 'POST' && c.url.includes(`/objects/${ARTIFACT}/revisions`)) {
      return revisionBody || { status: revisionStatus, body: { revision: { id: 'rev_auto', number: 2 } } };
    }
    if (c.method === 'POST' && c.url.includes('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  });
}

const revisionPosts = (api) => api.calls.filter((c) => c.method === 'POST' && c.url.includes('/revisions'));
const agentResult = (api) => api.calls.find((c) => c.url.includes('/agent-result'));

test('inline publication sends the document and an explicit base (null when there was none)', async () => {
  const api = workApi({ base: null });
  try {
    const saved = await saveWorkArtifact(WORK, { title: 'Module 4 facilitator guide', markdown: '# Guide\n\nBody.' }, {
      baseRevisionId: null, revisionId: 'revision_work_act_1',
    });
    assert.equal(saved.id, ARTIFACT);
    assert.equal(saved.chars, '# Guide\n\nBody.'.length);
    const [rev] = revisionPosts(api);
    assert.equal(rev.body.content, '# Guide\n\nBody.');
    assert.equal(rev.body.source, 'agent');
    assert.equal(rev.body.id, 'revision_work_act_1', 'the automatic publish must be idempotent per action');
    assert.ok(Object.hasOwn(rev.body, 'expectedRevisionId'), 'the base must never be omitted');
    assert.equal(rev.body.expectedRevisionId, null);
  } finally { api.restore(); }
});

test('file-based publication reads and publishes the file contents', async () => {
  const draft = join(workspace, 'module-4.md');
  writeFileSync(draft, '# Module 4 facilitator guide\n\nSubstantive content, not a pointer.\n');
  const api = workApi({ base: null });
  try {
    const saved = await saveWorkArtifact(WORK, { title: 'Module 4 facilitator guide', file: 'module-4.md' }, {
      baseRevisionId: null, revisionId: 'revision_work_act_1',
    });
    assert.equal(saved.file, resolveArtifactFile('module-4.md'));
    const [rev] = revisionPosts(api);
    assert.equal(rev.body.content, '# Module 4 facilitator guide\n\nSubstantive content, not a pointer.\n');
  } finally { api.restore(); }
});

test('a missing or empty file fails by name, before any write', async () => {
  for (const [name, setup, pattern] of [
    ['missing.md', () => {}, /artifact_file_unresolved: missing\.md/],
    ['empty.md', (p) => writeFileSync(p, '   \n'), /artifact_file_empty: empty\.md/],
  ]) {
    setup(join(workspace, name));
    const api = workApi({ base: null });
    try {
      await assert.rejects(
        () => saveWorkArtifact(WORK, { title: 'Module 4 facilitator guide', file: name }, { baseRevisionId: null }),
        pattern,
      );
      assert.equal(api.calls.length, 0, 'an unresolved file must not create or revise anything');
    } finally { api.restore(); }
  }
});

test('a file outside the allowed roots is refused rather than read', async () => {
  assert.throws(() => resolveArtifactFile('/etc/passwd'), /artifact_file_unresolved: \/etc\/passwd/);
  assert.throws(() => resolveArtifactFile('..'), /artifact_file_unresolved/);
  assert.throws(() => resolveArtifactFile(workspace), /artifact_file_unresolved/);
});

test('two content sources in one artifact field are ambiguous and refused', async () => {
  const draft = join(workspace, 'both.md');
  writeFileSync(draft, 'file body');
  assert.throws(
    () => readArtifactSource({ markdown: 'inline body', file: 'both.md' }),
    /artifact_source_ambiguous/,
  );
  const api = workApi({ base: null });
  try {
    await assert.rejects(
      () => saveWorkArtifact(WORK, { title: 'x', markdown: 'inline', file: 'both.md' }),
      /artifact_source_ambiguous/,
    );
    assert.equal(api.calls.length, 0);
  } finally { api.restore(); }
});

test('a legitimate short revision is published (no arbitrary minimum length)', async () => {
  const api = workApi({ base: null });
  try {
    await saveWorkArtifact(WORK, { title: 'Note', markdown: 'OK' }, { baseRevisionId: null });
    assert.equal(revisionPosts(api)[0].body.content, 'OK');
  } finally { api.restore(); }
});

// The exact incident sequence: the agent published a substantive revision during the
// turn (the stub reports a 409 because the base it read is no longer current), and the
// automatic result must yield instead of overwriting it.
test('explicit publication followed by Work completion keeps the explicit revision current', async () => {
  says({
    reply: 'Revised the guide — the facilitator notes now cover both editions.',
    artifact: { title: 'Module 4 facilitator guide', markdown: 'PLACEHOLDER_SEE_FILE' },
    state: 'awaiting_feedback',
  });
  const api = workApi({
    base: { revisionId: 'rev_v1', title: 'Module 4 facilitator guide' },
    revisionBody: { status: 409, body: { error: 'conflict', currentRevisionId: 'rev_explicit' } },
  });
  try {
    await workAction(WORK);
    const posts = revisionPosts(api);
    assert.equal(posts.length, 1, 'a 409 must not be retried');
    assert.equal(posts[0].body.expectedRevisionId, 'rev_v1', 'the base read before the agent ran must be sent');
    assert.equal(posts[0].body.id, 'revision_work_act_1');
    const done = agentResult(api);
    assert.match(done.body.reply, /newer revision was published/i);
    assert.match(done.body.reply, /kept it current/i);
    assert.match(done.body.reply, /Revised the guide/, 'the agent reply survives');
    assert.doesNotMatch(done.body.reply, /could not be created/);
    assert.equal(done.body.result.links.at(-1).url, 'https://orbit.example.com/artifacts/work-work_abc123');
    assert.equal(done.body.state, 'awaiting_feedback');
  } finally { api.restore(); }
});

test('a duplicate completion reuses the same revision id and adds no second version', async () => {
  says({ reply: 'Delivered.', artifact: { title: 'Guide', markdown: '# Guide\n\nBody.' }, state: 'awaiting_feedback' });
  let duplicate = false;
  const api = stubApi((c) => {
    if (c.method === 'GET' && c.url.endsWith(`/objects/${ARTIFACT}`)) {
      return duplicate
        ? { body: { object: { id: ARTIFACT, externalId: ARTIFACT, currentRevisionId: 'revision_work_act_1' } } }
        : { status: 404, body: { error: 'not_found' } };
    }
    if (c.method === 'GET' && c.url.endsWith('/work/work_abc123')) return { body: sessionBody };
    if (c.method === 'POST' && c.url.endsWith('/objects')) return { body: { object: { id: ARTIFACT, externalId: ARTIFACT, title: 'Guide' } } };
    if (c.method === 'POST' && c.url.includes('/revisions')) {
      const second = duplicate;
      duplicate = true;
      return second
        ? { status: 201, body: { duplicate: true, revision: { id: 'revision_work_act_1', number: 2 } } }
        : { status: 201, body: { duplicate: false, revision: { id: 'revision_work_act_1', number: 2 } } };
    }
    if (c.method === 'POST' && c.url.includes('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  });
  try {
    await workAction(WORK);
    await workAction(WORK);
    const posts = revisionPosts(api);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body.id, posts[1].body.id, 'a retried completion must resolve to the same revision id');
    assert.equal(posts[0].body.id, 'revision_work_act_1');
    const done = agentResult(api);
    assert.equal(done.body.result.links.at(-1).url, 'https://orbit.example.com/artifacts/work-work_abc123');
  } finally { api.restore(); }
});

test('a failed publication after a revision preserves it and says so', async () => {
  says({ reply: 'Tried to revise.', artifact: { title: 'Module 4 facilitator guide', file: 'gone.md' }, state: 'awaiting_feedback' });
  const api = workApi({ base: { revisionId: 'rev_v2', title: 'Module 4 facilitator guide' } });
  try {
    await workAction(WORK);
    assert.equal(revisionPosts(api).length, 0, 'an unreadable file must not publish');
    const done = agentResult(api);
    assert.match(done.body.reply, /artifact_file_unresolved: gone\.md/);
    assert.match(done.body.reply, /previous version is still current/i);
    assert.doesNotMatch(done.body.reply, /only copy/, 'the earlier revision still exists');
    assert.equal(done.body.result.links.at(-1).url, 'https://orbit.example.com/artifacts/work-work_abc123',
      'the existing artifact stays reachable');
  } finally { api.restore(); }
});

test('a first-turn failure still says nothing was saved', async () => {
  says({ reply: 'Tried.', artifact: { title: 'Module 4 facilitator guide', file: 'gone.md' }, state: 'awaiting_feedback' });
  const api = workApi({ base: null });
  try {
    await workAction(WORK);
    assert.equal(revisionPosts(api).length, 0);
    const done = agentResult(api);
    assert.match(done.body.reply, /could not be created/i);
    assert.match(done.body.reply, /only copy/);
    assert.equal(done.body.result, null);
  } finally { api.restore(); }
});

test('a stale base (concurrent writer moved current) is refused, not retried', async () => {
  says({ reply: 'Second writer.', artifact: { title: 'Guide', markdown: '# stale' }, state: 'awaiting_feedback' });
  const api = workApi({
    base: { revisionId: 'rev_v1', title: 'Guide' },
    revisionBody: { status: 409, body: { error: 'conflict', currentRevisionId: 'rev_other_writer' } },
  });
  try {
    await workAction(WORK);
    const posts = revisionPosts(api);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.expectedRevisionId, 'rev_v1');
    assert.match(agentResult(api).body.reply, /kept it current/i);
  } finally { api.restore(); }
});

test('the prompt names one publication path and forbids a pointer body', () => {
  const p = workPrompt(WORK, { state: sessionBody });
  assert.match(p, /"artifact":\{"title":"<short title>","markdown"/);
  assert.match(p, /ONE way per turn/);
  assert.match(p, /Never both, and never put a pointer/);
  assert.match(p, /orbit artifact revise/);
  assert.match(p, /will not overwrite what you published/);
  assert.match(p, /previous version stays current/);
});
