// ORBIT_BASE is the Orbit origin. Both the README and the setup instruction that Orbit
// generates write `https://host` (no /api/v1), while the bridge calls `BASE + '/agent/actions'`.
// Before this normalization a user who followed the product's own instruction got a bridge
// pointed at `<host>/agent/actions`, which the SPA answers with HTML: the request never
// reached the API, readiness was never posted, and the connection stayed "unverified"
// forever. An install whose env file already names the API root must keep working.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.ORBIT_BASE = 'https://orbit.test';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'test-token';
process.env.ORBIT_AGENT_CMD = `node -e "process.stdout.write(JSON.stringify({reply:'ready'}))"`;

const { apiRoot } = await import('../bridge.mjs');

test('an origin gains the API prefix the setup instruction never writes', () => {
  assert.equal(apiRoot('https://orbit.example.com'), 'https://orbit.example.com/api/v1');
  assert.equal(apiRoot('https://orbit.example.com/'), 'https://orbit.example.com/api/v1');
});

test('an env file that already names the API root is left alone', () => {
  assert.equal(apiRoot('https://orbit.example.com/api/v1'), 'https://orbit.example.com/api/v1');
  assert.equal(apiRoot('https://orbit.example.com/api/v1/'), 'https://orbit.example.com/api/v1');
});

test('an unset base stays empty so the config guard still fires', () => {
  assert.equal(apiRoot(''), '');
  assert.equal(apiRoot(undefined), '');
});

test('the README documents the origin form the bridge normalizes', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const documented = readme.match(/^export ORBIT_BASE=(\S+)$/m);
  assert.ok(documented, 'README has the Configure line for ORBIT_BASE');
  assert.equal(/\/api\/v1$/.test(documented[1]), false, 'README must document the origin, not the API root');
  assert.equal(apiRoot(documented[1]), `${documented[1]}/api/v1`, 'the documented value normalizes to the API root');
});
