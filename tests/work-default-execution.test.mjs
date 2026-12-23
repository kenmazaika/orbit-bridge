// K08 — default ordinary execution in the bridge prompt (DESIGN D2 §2.4).
//
// The plan/execute prompts must tell the agent to run with its normal
// capabilities for ordinary operational work (omit skill/deliverTo) and carry no
// DESTINATION block when the plan declared neither. This also pins the phase
// resolution so a guided plan turn actually receives YOUR TASK — PLAN.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { workPrompt, deliveryDestination } = await import('../bridge.mjs');

const RULE = /Use the agent's normal capabilities unless the request genuinely calls for a specialized workflow/;

function stateWith(overrides = {}) {
  return {
    work: {
      title: 'Submit the existing article',
      goal: 'Submit the existing Hermes article to The Pragmatic Engineer.',
      mode: 'guided',
      state: 'preparing',
      genesis: { type: 'inbox', title: 'Submit the existing article', snapshot: 'Source item.' },
      ...(overrides.work || {}),
    },
    currentPlan: overrides.currentPlan === undefined ? null : overrides.currentPlan,
    messages: [{ role: 'user', text: 'Approve.', kind: 'message' }],
  };
}

test('a guided plan turn gets YOUR TASK — PLAN and the default-execution rule', () => {
  const p = workPrompt({ action: 'work.plan', work_id: 'work_1', mode: 'plan' }, { state: stateWith() });
  assert.match(p, /YOUR TASK — PLAN/);
  assert.doesNotMatch(p, /YOUR TASK — EXECUTE/);
  assert.match(p, RULE, 'the plan prompt states the default-execution rule');
  assert.match(p, /produce no Orbit Artifact/);
  assert.doesNotMatch(p, /^DESTINATION —/m, 'an ordinary plan has no destination block');
});

test('an accepted ordinary plan executes with no DESTINATION block', () => {
  const plan = {
    id: 'p1', revision: 1, status: 'accepted', goal: 'Submit the existing article',
    rationale: 'r', steps: [{ title: 'Send it', status: 'pending' }],
    skill: null, deliverTo: null, defaultAction: true,
  };
  const state = stateWith({ currentPlan: plan, work: { state: 'working' } });
  assert.equal(deliveryDestination(state), null, 'no skill/deliver_to means no destination');
  const p = workPrompt({ action: 'work.execute', work_id: 'work_1', mode: 'execute' }, { state });
  assert.match(p, /YOUR TASK — EXECUTE/);
  assert.doesNotMatch(p, /^DESTINATION —/m);
});

test('an Explore prompt carries the default-execution rule and keeps its artifact field', () => {
  const p = workPrompt({ action: 'work.explore', work_id: 'work_1', mode: 'explore' }, {
    state: stateWith({ work: { mode: 'explore', state: 'exploring' } }),
  });
  assert.match(p, /YOUR TASK — EXPLORE/);
  assert.match(p, RULE);
  assert.match(p, /"artifact":\{"title"/, 'the deliverable hand-over stays available');
  // An Explore thread keeps EXPLORE even if a follow-up is queued as a plan turn.
  const followUp = workPrompt({ action: 'work.plan', work_id: 'work_1', mode: 'plan' }, {
    state: stateWith({ work: { mode: 'explore', state: 'exploring' } }),
  });
  assert.match(followUp, /YOUR TASK — EXPLORE/);
});

test('a declared Explore destination still names the destination', () => {
  const plan = {
    id: 'p2', revision: 1, status: 'accepted', goal: 'Write the article',
    steps: [], skill: 'blog-author', deliverTo: { kind: 'artifact', mode: 'new' },
  };
  const state = stateWith({ currentPlan: plan, work: { mode: 'explore', state: 'working' } });
  assert.deepEqual(deliveryDestination(state), { kind: 'artifact', mode: 'new' });
  const p = workPrompt({ action: 'work.execute', work_id: 'work_1', mode: 'execute' }, { state });
  assert.match(p, /DESTINATION — a new Orbit artifact/);
});
