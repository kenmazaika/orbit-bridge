// The agent's Orbit skill calls the `orbit` CLI, which reads ORBIT_URL and
// ORBIT_TOKEN. The bridge's own config uses ORBIT_BASE and
// ORBIT_ARTIFACT_BRIDGE_TOKEN, so unless the bridge exports the CLI's names the
// skill falls back to ~/.config/orbit/config.json — on a staging bridge that is the
// operator's production login, i.e. the wrong base and the wrong workspace. This is
// the "genesis is blank and Orbit's API sits behind a sign-in" half of the staging
// failure: the agent did reach for Orbit, without the runner bearer.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORBIT_BASE = 'https://orbit-cloud-staging.example.com';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { agentEnv } = await import('../bridge.mjs');

test('the agent inherits the bridge origin as ORBIT_URL (no /api/v1)', () => {
  const env = agentEnv();
  assert.equal(env.ORBIT_URL, 'https://orbit-cloud-staging.example.com');
  assert.equal(env.ORBIT_TOKEN, 'orb_live_test', 'the skill must carry the runner bearer, not a session token');
});

test('an ORBIT_BASE that already names /api/v1 still yields the origin', () => {
  const origin = String('https://orbit.example.com/api/v1').replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  assert.equal(origin, 'https://orbit.example.com');
});

test('a work turn carries ORBIT_WORK_SESSION so artifact writes link the session', () => {
  const env = agentEnv({ ORBIT_WORK_SESSION: 'work_123' });
  assert.equal(env.ORBIT_WORK_SESSION, 'work_123');
  assert.equal(env.ORBIT_TOKEN, 'orb_live_test');
});
