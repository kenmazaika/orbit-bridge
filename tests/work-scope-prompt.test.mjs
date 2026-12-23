// K09B — scope-aware planner contract (DESIGN D3 §3.4–§3.8, §2.4).
//
// The bridge prompt is the only place the agent learns what it may execute: the
// CURRENT PLAN items, the human's APPROVED SCOPE, what already ran, and the
// optional plan.items / result.items fields. These assertions pin that contract.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { workPrompt } = await import('../bridge.mjs');

const ITEMS = [
  { id: 'B1-01', label: 'Measurement settings', disposition: 'included', status: 'pending' },
  { id: 'B1-02', label: 'Fix broken unsubscribe link', disposition: 'conditional', requires: ['B1-04'], condition: 'fresh deliverability test passes', status: 'not_run' },
  { id: 'B1-03', label: 'Standardize CTAs', disposition: 'included', status: 'done' },
  { id: 'B1-08', label: 'Refresh screenshots', disposition: 'excluded', status: 'skipped' },
  { id: 'B1-09', label: 'Clean up filters', disposition: 'included', status: 'failed' },
];

function state({ planStatus = 'accepted', accepted = null, ledger = {} } = {}) {
  return {
    work: {
      title: 'Batch 1 internal fixes',
      goal: 'Apply the approved internal fixes',
      mode: 'guided',
      state: 'working',
      itemResults: ledger,
    },
    currentPlan: {
      id: 'pl_2', revision: 2, status: planStatus,
      goal: 'Apply the approved internal fixes',
      rationale: 'Nine low-risk fixes; one optional, one gated.',
      steps: [
        { title: 'Confirm current state', status: 'done' },
        { title: 'Apply the approved changes', status: 'active' },
        { title: 'Verify and report', status: 'pending' },
      ],
      items: ITEMS,
      ...(accepted ? { acceptedScope: accepted } : {}),
    },
    messages: [],
  };
}

const ACCEPTED = {
  plan_id: 'pl_2',
  counts: { total: 9, included: 7, excluded: 1, conditional: 1, blocked: 0 },
  hash: 'ab'.repeat(32),
  items: ITEMS,
};

test('a plan prompt lists the items with dispositions and asks for plan.items', () => {
  const p = workPrompt({ action: 'work.plan', work_id: 'w1', mode: 'plan' }, { state: state({ planStatus: 'proposed' }) });
  assert.match(p, /YOUR TASK — PLAN/);
  assert.match(p, /Items \(5\):/);
  assert.match(p, /B1-01 — Measurement settings \[included, pending\]/);
  assert.match(p, /B1-02 — Fix broken unsubscribe link \[conditional, not_run\] \(requires B1-04; condition: fresh deliverability test passes\)/);
  assert.match(p, /B1-08 — Refresh screenshots \[excluded, skipped\]/);
  assert.match(p, /return `plan\.items` for every original item with its stable `id` and `label`/);
  assert.match(p, /If the source lists N items in a linked file and there is no structured list, return `items` when the person/);
  assert.match(p, /default capabilities/);
  // A proposed plan is not an approved scope.
  assert.doesNotMatch(p, /APPROVED SCOPE — execute exactly this/);
  assert.match(p, /"items":\[\{"id":"","label":".*"disposition":"included\|excluded\|conditional"/);
  assert.match(p, /"result":\{[^\n]*"items":\[\{"id":"","status":"done\|failed\|skipped"/);
});

test('an execute prompt carries the APPROVED SCOPE with excluded and conditional gates', () => {
  const p = workPrompt(
    { action: 'work.execute', work_id: 'w1', mode: 'execute' },
    { state: state({ accepted: ACCEPTED }) },
  );
  assert.match(p, /YOUR TASK — EXECUTE/);
  assert.match(p, /APPROVED SCOPE — execute exactly this; nothing outside it/);
  assert.match(p, /Counts: 9 items · 7 included · 1 excluded · 1 conditional/);
  assert.match(p, /- B1-01 INCLUDE — Measurement settings/);
  assert.match(p, /- B1-08 EXCLUDED — Refresh screenshots \(do not execute\)/);
  assert.match(p, /- B1-02 CONDITIONAL — Fix broken unsubscribe link \(requires B1-04 done; condition: fresh deliverability test passes\)/);
  assert.match(p, /Execute only the APPROVED SCOPE above/);
  assert.match(p, /never run an EXCLUDED or BLOCKED item/);
  assert.match(p, /never repeat an ALREADY COMPLETED item/);
  // Default ordinary execution still carries no DESTINATION block.
  assert.doesNotMatch(p, /DESTINATION —/);
});

test('completed items are named as do-not-repeat and failed items as retry-only', () => {
  const ledger = {
    'B1-03': { status: 'done', note: 'verified' },
    'B1-01': { status: 'done' },
    'B1-09': { status: 'failed', note: 'rate limited' },
    'B1-08': { status: 'violation' },
  };
  const p = workPrompt(
    { action: 'work.execute', work_id: 'w1', mode: 'execute' },
    { state: state({ accepted: ACCEPTED, ledger }) },
  );
  assert.match(p, /ALREADY COMPLETED ITEMS — do not repeat these actions \(no second email, post, submission, or PR\); leave them alone:/);
  assert.match(p, /- B1-03 — Standardize CTAs \(verified\)/);
  assert.match(p, /- B1-01 — Measurement settings/);
  assert.match(p, /FAILED ITEMS — retry only these ids; leave done ids alone:/);
  assert.match(p, /- B1-09 — Clean up filters \(rate limited\)/);
  // A violation entry is neither done nor failed: it is not offered for retry.
  assert.doesNotMatch(p, /- B1-08 — Refresh screenshots/);
});

test('a legacy plan with no items gets no scope or ledger blocks', () => {
  const legacy = {
    work: { title: 'Simple task', goal: 'Do the thing', mode: 'guided', state: 'working', itemResults: {} },
    currentPlan: {
      revision: 1, status: 'accepted', goal: 'Do the thing',
      steps: [{ title: 'Do it', status: 'active' }],
      items: [],
    },
    messages: [],
  };
  const p = workPrompt({ action: 'work.execute', work_id: 'w1', mode: 'execute' }, { state: legacy });
  assert.doesNotMatch(p, /APPROVED SCOPE — execute exactly this/);
  assert.doesNotMatch(p, /Items \(/);
  assert.doesNotMatch(p, /ALREADY COMPLETED ITEMS/);
  assert.doesNotMatch(p, /FAILED ITEMS/);
  // The execute-scope rule itself is always present so a plan without items is unaffected.
  assert.match(p, /Execute only the APPROVED SCOPE above when one is present/);
});
