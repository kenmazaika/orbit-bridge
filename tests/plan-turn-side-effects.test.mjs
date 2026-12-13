// D3b — schedule divergence observed across a plan turn.
// The bridge is the only component that can see the agent's machine. These tests
// pin the pure comparison it reports to the product, so a schedule the agent
// changed before a human approved cannot be silently accepted.
import test from 'node:test';
import assert from 'node:assert/strict';

// bridge.mjs reads its configuration at import time and only starts a poller
// when it is the entry point, so importing it here is inert.
process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { schedulerSnapshot, schedulerDivergence } = await import('../bridge.mjs');

const job = (id, name, expr, extra = {}) => ({
  id, name, enabled: true, schedule: { expr }, ...extra,
});

test('an unchanged scheduler reports no divergence', () => {
  const before = schedulerSnapshot([job('1', 'orbit-competitor-watch', '0 7 * * 1')]);
  const after = schedulerSnapshot([job('1', 'orbit-competitor-watch', '0 7 * * 1')]);
  assert.deepEqual(schedulerDivergence(before, after), { added: [], removed: [], changed: [] });
});

test('a job the plan turn registered is reported as added', () => {
  const before = schedulerSnapshot([job('1', 'memory', '0 3 * * *')]);
  const after = schedulerSnapshot([
    job('1', 'memory', '0 3 * * *'),
    job('2', 'orbit-competitor-watch', '0 7 * * 1'),
  ]);
  const d = schedulerDivergence(before, after);
  assert.deepEqual(d.added.map((j) => j.name), ['orbit-competitor-watch']);
  assert.equal(d.added[0].cron, '0 7 * * 1');
  assert.deepEqual(d.removed, []);
  assert.deepEqual(d.changed, []);
});

test('a retimed or disabled job is reported as changed, a deleted one as removed', () => {
  const before = schedulerSnapshot([
    job('1', 'orbit-competitor-watch', '0 7 * * 1'),
    job('2', 'personal-strategist', '0 8 * * 1'),
    job('3', 'gone', '0 9 * * 1'),
  ]);
  const after = schedulerSnapshot([
    job('1', 'orbit-competitor-watch', '0 9 * * 1'),          // retimed
    job('2', 'personal-strategist', '0 8 * * 1', { enabled: false }),
  ]);
  const d = schedulerDivergence(before, after);
  assert.deepEqual(d.changed.map((j) => j.name).sort(), ['orbit-competitor-watch', 'personal-strategist']);
  assert.deepEqual(d.removed.map((j) => j.name), ['gone']);
  assert.deepEqual(d.added, []);
});

test('snapshot tolerates a runtime that reports no jobs', () => {
  assert.equal(schedulerSnapshot(null).size, 0);
  assert.deepEqual(schedulerDivergence(null, null), { added: [], removed: [], changed: [] });
});
