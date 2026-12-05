// Regression for D17: an installed bridge must hand the agent the session, not
// just the action. A follow-up question has to be answerable from the prompt.
import test from 'node:test';
import assert from 'node:assert/strict';

// bridge.mjs reads its configuration at import time and only starts a poller
// when it is the entry point, so importing it here is inert.
process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { workPrompt, workTranscript, workState } = await import('../bridge.mjs');

const state = {
  work: {
    title: 'Decide the papercut',
    goal: 'Decide whether to fix the duplicate-notification papercut',
    mode: 'guided',
    state: 'awaiting_feedback',
    genesis: {
      type: 'inbox_item',
      title: 'Your agent hit this twice this week',
      snapshot: 'The bridge logs a warning when the digest job runs twice.',
    },
  },
  currentPlan: {
    revision: 1, status: 'accepted', goal: 'Understand the papercut',
    rationale: 'Small enough to settle in one pass',
    steps: [
      { title: 'Read the log', status: 'done' },
      { title: 'Say whether to fix it', status: 'active' },
    ],
  },
  messages: [
    { role: 'system', text: 'Work started from an Inbox item.', kind: 'handoff' },
    { role: 'agent', text: 'Your digest job re-runs after a retry, so some people get two emails.', kind: 'result' },
    { role: 'user', text: 'ok. is that worth fixing or do i just live with it?', kind: 'feedback' },
  ],
};

test('the prompt carries the conversation, the goal and the plan', () => {
  const p = workPrompt({ action: 'work.execute', work_id: 'work_1', mode: 'execute', reason: 'feedback' }, { state });
  assert.match(p, /is that worth fixing or do i just live with it\?/, 'the human’s last line must reach the agent');
  assert.match(p, /re-runs after a retry/, 'the agent’s own earlier explanation must reach it');
  assert.match(p, /Decide whether to fix the duplicate-notification papercut/, 'the goal must reach it');
  assert.match(p, /Say whether to fix it/, 'the accepted plan must reach it');
  assert.match(p, /Your agent hit this twice this week/, 'the genesis item must reach it');
  assert.match(p, /already have/, 'the prompt must say the agent already has the thread');
});

test('an HTML answer is an error, not an empty session', async () => {
  // D20: the un-prefixed read 303'd to the auth page. Parsed as JSON that became
  // `{}`, so the agent was told the session was empty while the human's words were
  // sitting in it. It has to fail loudly instead.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<!doctype html><title>Sign in</title>', {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  });
  try {
    const ctx = await workState({ work_id: 'work_1' });
    assert.match(String(ctx.error), /expected JSON/);
  } finally { globalThis.fetch = realFetch; }
});

test('a failed context fetch is stated, not silently skipped', () => {
  const p = workPrompt({ action: 'work.execute', work_id: 'work_1' }, { error: 'GET /work/work_1 -> 500' });
  assert.match(p, /could not be loaded/);
  assert.match(p, /do not guess/i);
});

test('the transcript keeps the newest messages and stays bounded', () => {
  const many = Array.from({ length: 90 }, (_, i) => ({ role: i % 2 ? 'user' : 'agent', text: `m${i} ${'x'.repeat(4000)}` }));
  const t = workTranscript({ messages: many });
  assert.match(t, /m89/, 'newest message must survive');
  assert.ok(t.length < 30000, `transcript must stay bounded, got ${t.length}`);
  assert.ok(!/m0 / .test(t), 'oldest messages are the ones dropped');
});

// D40 follow-up: the contract used to say "completed when the outcome is delivered" while also
// saying awaiting_feedback when the ball is with the human. An agent that delivered a fix and
// closed with "commit when you're ready" read that as completed, and (before the server fix) the
// human's answer was then refused. The prompt must make an invitation to act an explicit
// awaiting_feedback case.
test('an invitation to act is the ball being with the human', () => {
  const p = workPrompt(state, { action: 'execute', input: '' }, { task: 'Fix it.' });
  assert.match(p, /nothing is left for the human to do or answer/);
  assert.match(p, /an invitation to act \(commit, publish, approve/);
  assert.match(p, /asks the human anything, it is "awaiting_feedback", not "completed"/);
});

// A Work request can refer to work the person did with the same agent *outside*
// Orbit ("the plan we discussed"). Orbit's prompt carries only Orbit's thread, so it
// has to name the agent's own workspace and session search; otherwise the agent
// reads the missing context as genuinely absent and asks the person to restate it.
test('the prompt names the agent’s own workspace and session history', () => {
  const saved = {
    cmd: process.env.ORBIT_AGENT_CMD,
    oc: process.env.ORBIT_OPENCLAW_WORKSPACE,
    her: process.env.ORBIT_HERMES_WORKSPACE,
    prof: process.env.ORBIT_HERMES_PROFILE,
  };
  try {
    process.env.ORBIT_AGENT_CMD = 'node agent-openclaw.mjs';
    process.env.ORBIT_OPENCLAW_WORKSPACE = '/tmp/oc-workspace';
    const oc = workPrompt({ action: 'work.execute', work_id: 'work_1' }, { state });
    assert.match(oc, /\/tmp\/oc-workspace/, 'the OpenClaw workspace must be named');
    assert.match(oc, /sessions_search/, 'OpenClaw’s session search must be named');
    assert.match(oc, /not a summary of everything you know/, 'the agent must not treat this prompt as its whole memory');
    assert.match(oc, /never invent missing details/i, 'the retrieval contract must forbid invention');

    process.env.ORBIT_AGENT_CMD = 'node agent-hermes.mjs';
    process.env.ORBIT_HERMES_WORKSPACE = '/tmp/hermes-workspace';
    process.env.ORBIT_HERMES_PROFILE = 'gate';
    const her = workPrompt({ action: 'work.execute', work_id: 'work_1' }, { state });
    assert.match(her, /\/tmp\/hermes-workspace/, 'the Hermes workspace must be named');
    assert.ok(her.includes('session_search') && !her.includes('sessions_search'),
      'Hermes’ session search must be named, not OpenClaw’s');
    assert.match(her, /profile "gate"/);
  } finally {
    process.env.ORBIT_AGENT_CMD = saved.cmd;
    if (saved.oc === undefined) delete process.env.ORBIT_OPENCLAW_WORKSPACE; else process.env.ORBIT_OPENCLAW_WORKSPACE = saved.oc;
    if (saved.her === undefined) delete process.env.ORBIT_HERMES_WORKSPACE; else process.env.ORBIT_HERMES_WORKSPACE = saved.her;
    if (saved.prof === undefined) delete process.env.ORBIT_HERMES_PROFILE; else process.env.ORBIT_HERMES_PROFILE = saved.prof;
  }
});
