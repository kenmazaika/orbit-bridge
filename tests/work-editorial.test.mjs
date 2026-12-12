// Editorial Explore → draft: the bridge side of the hand-off.
//
// Three things are the bridge's responsibility, and all three are tested here:
//   1. the brief reaches the agent on every turn (not only the draft turn);
//   2. an editorial conversation is guided, not interrogated;
//   3. a draft step runs the chosen authoring skill — and refuses cleanly, without
//      running the agent at all, when that skill is no longer installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'orbit-editorial-'));
const payloadFile = join(dir, 'payload.json');
const agentMarker = join(dir, 'agent-ran');
const agentScript = join(dir, 'agent.mjs');
writeFileSync(agentScript, [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  `writeFileSync(${JSON.stringify(agentMarker)}, 'ran');`,
  `process.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));`,
].join('\n'));
const says = (payload) => writeFileSync(payloadFile, JSON.stringify(payload));
says({ reply: 'ok' });

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = `node ${agentScript}`;
const {
  workPrompt, workAction, readWorkflowSkill, setWorkflowCatalogForTest, workArtifactId,
} = await import('../bridge.mjs');

const BRIEF = {
  revision: 3,
  content: {
    working_thesis: 'Retries are a second delivery channel nobody is watching.',
    argument: 'Idempotency belongs at the delivery boundary.',
    angle: 'Follow one log line to the person who got two emails.',
    audience: 'Engineers who own a notification job.',
    tension: 'It looks like a duplicate, not a bug.',
    in_scope: ['One warning line'],
    out_of_scope: ['Other notification systems'],
    sources: ['synthetic bridge.log'],
    alternatives: ['Open on the apology email'],
    decisions: [{ text: 'Lead with the log', status: 'established' }],
  },
};

const editorial = {
  work: {
    title: 'Duplicate email piece', goal: 'Write about duplicate emails',
    mode: 'explore', state: 'exploring', playbook: 'editorial', workflow: 'editorial-explore',
  },
  brief: BRIEF,
  messages: [
    { role: 'user', text: 'I want to write about the duplicate-email thing.' },
    { role: 'agent', text: 'The log line is the story, not the apology email.' },
    { role: 'user', text: 'yes. but who is this for?' },
  ],
};

const ACTION = { id: 'act_1', action: 'work.explore', work_id: 'work_abc123', mode: 'explore' };

test('an editorial explore turn carries the brief and the guiding instructions', () => {
  const p = workPrompt(ACTION, { state: editorial });
  assert.match(p, /EDITORIAL EXPLORE/);
  assert.match(p, /Do not interrogate/i);
  assert.match(p, /Never re-ask what they already told you/i);
  assert.match(p, /CURRENT BRIEF \(revision 3/);
  assert.match(p, /Retries are a second delivery channel/);
  assert.match(p, /Audience: Engineers who own a notification job/);
  assert.match(p, /Argument: Idempotency belongs at the delivery boundary/);
  assert.match(p, /Out of scope:\n- Other notification systems/);
  assert.match(p, /Sources:\n- synthetic bridge\.log/);
  assert.match(p, /Do not write the article in this turn/);
  assert.match(p, /Create the draft action/);
});

test('a plain explore session is not turned into an editorial one', () => {
  const state = {
    ...editorial,
    work: { ...editorial.work, playbook: null, workflow: 'research-brief' },
  };
  const p = workPrompt(ACTION, { state });
  assert.doesNotMatch(p, /EDITORIAL EXPLORE/);
  assert.match(p, /CURRENT BRIEF/, 'the brief still reaches any explore turn that has one');
});

test('a draft turn states the brief, the chosen skill, and the draft-only rule', () => {
  const skill = {
    ok: true, skill: 'working-draft', label: 'Working Draft',
    text: '# Working Draft\n\nStart from the brief. Lead with the point.',
  };
  const p = workPrompt(
    { id: 'act_2', action: 'work.execute', work_id: 'work_abc123', mode: 'execute', input: { draft: true, brief_revision: 3 } },
    { state: { ...editorial, work: { ...editorial.work, mode: 'execute', state: 'working' } }, skill },
  );
  assert.match(p, /YOUR TASK — DRAFT/);
  assert.match(p, /AUTHORING SKILL — Working Draft \(working-draft\)/);
  assert.match(p, /Start from the brief\. Lead with the point\./);
  assert.match(p, /DRAFT ONLY\./);
  assert.match(p, /Do not publish, send, email, post, schedule/);
  // The brief is the only hand-off: nothing asks the person to restate it.
  assert.match(p, /Do not ask the person to restate any of it/);
  assert.match(p, /Audience: Engineers who own a notification job/);
  // The action input's brief payload is metadata, not the document.
  assert.doesNotMatch(p, /"brief"/, 'the raw brief payload is not dumped into the action input');
});

test('a workflow skill is read from disk, typed, and bounded', () => {
  const skillFile = join(dir, 'SKILL.md');
  writeFileSync(skillFile, '---\nname: working-draft\n---\n\n# Working Draft\n\nLead with the point.\n');
  setWorkflowCatalogForTest([
    { skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', path: skillFile },
    { skill: 'editorial-explore', workflow: 'explore', label: 'Editorial Explore', path: skillFile },
    { skill: 'no-path', workflow: 'artifact', label: 'No Path' },
    { skill: 'missing-file', workflow: 'artifact', label: 'Missing', path: join(dir, 'gone.md') },
  ]);

  const ok = readWorkflowSkill('working-draft', { type: 'artifact' });
  assert.equal(ok.ok, true);
  assert.equal(ok.label, 'Working Draft');
  assert.match(ok.text, /Lead with the point/);

  assert.equal(readWorkflowSkill('editorial-explore', { type: 'artifact' }).reason, 'authoring_skill_wrong_type');
  assert.equal(readWorkflowSkill('', { type: 'artifact' }).reason, 'authoring_skill_missing');
  assert.equal(readWorkflowSkill('no-path', { type: 'artifact' }).reason, 'authoring_skill_unreadable');
  assert.equal(readWorkflowSkill('missing-file', { type: 'artifact' }).reason, 'authoring_skill_unreadable');
  // Last: an unknown name makes the bridge rescan the machine, replacing the fixture.
  assert.equal(readWorkflowSkill('zzz-not-installed', { type: 'artifact' }).reason, 'authoring_skill_unavailable');
  setWorkflowCatalogForTest([]);
});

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

const sessionFor = (mode) => ({
  work: { title: 'Duplicate email piece', goal: 'Write about duplicate emails', mode, state: 'working', playbook: 'editorial' },
  brief: BRIEF,
  messages: [{ role: 'user', text: 'make the draft' }],
});

test('an uninstalled authoring skill is refused before the agent runs', async () => {
  setWorkflowCatalogForTest([]);
  const api = stubApi((c) => {
    if (c.url.endsWith('/work/work_abc123')) return { body: sessionFor('execute') };
    if (c.url.includes('/progress')) return { body: {} };
    return { body: {} };
  });
  let marker;
  try {
    marker = agentMarker;
    if (existsSync(marker)) throw new Error('agent ran in an earlier test');
    await assert.rejects(
      () => workAction(
        { id: 'act_draft', action: 'work.execute', work_id: 'work_abc123', mode: 'execute', workflow: 'zzz-not-installed', input: { draft: true } },
        'token_1',
      ),
      (e) => {
        assert.equal(e.status, 409);
        assert.equal(e.retryable, false, 'a missing skill is not a retryable transport failure');
        assert.match(e.message, /zzz-not-installed is not available/);
        return true;
      },
    );
    assert.equal(existsSync(marker), false, 'the agent must not run without its skill');
  } finally { api.restore(); }
});

test('a draft turn runs the skill, writes the artifact and reports the delivery', async () => {
  const skillFile = join(dir, 'draft-skill.md');
  writeFileSync(skillFile, '# Working Draft\n\nLead with the point.\n');
  setWorkflowCatalogForTest([{ skill: 'working-draft', workflow: 'artifact', label: 'Working Draft', path: skillFile }]);
  says({
    reply: 'Draft is in Artifacts.',
    artifact: { title: 'The second delivery channel', markdown: '# The second delivery channel\n\nBody.' },
    state: 'completed',
  });
  const artifactExternal = workArtifactId({ work_id: 'work_abc123' });
  // The store starts empty: the base read returns 404, then the artifact exists and
  // its current revision is the one this turn wrote.
  let exists = false;
  const api = stubApi((c) => {
    if (c.url.endsWith('/work/work_abc123')) return { body: sessionFor('execute') };
    if (c.url.includes('/progress') || c.url.includes('/heartbeat')) return { body: {} };
    if (c.method === 'POST' && c.url.endsWith('/objects')) {
      exists = true;
      return { body: { object: { id: 'art_ext', externalId: artifactExternal, title: 'The second delivery channel' } } };
    }
    if (c.method === 'POST' && /\/objects\/[^/]+\/revisions$/.test(c.url)) {
      return { body: { revision: { id: 'rev_1', number: 1 } } };
    }
    if (c.method === 'GET' && /\/objects\/[^/]+$/.test(c.url)) {
      return exists
        ? { body: { object: { id: 'art_ext', externalId: artifactExternal, title: 'The second delivery channel', currentRevisionId: 'rev_1' } } }
        : { status: 404, body: { error: 'not_found' } };
    }
    if (c.url.includes('/agent-result')) return { body: { ok: true } };
    return { body: {} };
  });
  try {
    await workAction(
      { id: 'act_draft_ok', action: 'work.execute', work_id: 'work_abc123', mode: 'execute', workflow: 'working-draft', input: { draft: true, brief_revision: 3 } },
      'token_1',
    );
  } finally { api.restore(); }

  if (process.env.EDITORIAL_DEBUG) console.log(JSON.stringify(api.calls.map(c=>`${c.method} ${c.url}`),null,1));
  const create = api.calls.find((c) => c.method === 'POST' && c.url.endsWith('/objects'));
  assert.ok(create, 'the artifact was created through the API');
  assert.equal(create.body.kind, 'orbit.artifact');
  assert.equal(create.body.work_session_id, 'work_abc123', 'the artifact is linked to the Work session');
  assert.equal(create.body.externalId, artifactExternal, 'the artifact id is derived from the session');

  const result = api.calls.find((c) => c.url.includes('/agent-result'));
  assert.ok(result, 'the turn reported its result');
  assert.equal(result.body.state, 'completed');
  assert.ok(result.body.result, `no result posted: ${JSON.stringify(result.body).slice(0, 400)}`);
  assert.equal(result.body.result.delivery.confirmed, true);
  assert.equal(result.body.result.delivery.artifactId, artifactExternal);
  assert.match(result.body.reply, /Draft is in Artifacts/);
});
