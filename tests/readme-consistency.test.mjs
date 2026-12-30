// Prevention: the README is what a person reads before installing the bridge, so it
// must describe the integration model the code actually supports and name every action
// kind the bridge handles. Drift here is a public false claim, not a typo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const bridge = readFileSync(join(ROOT, 'bridge.mjs'), 'utf8');
const { shipped } = await import('../scripts/orbit-guidance.mjs');

test('the README states the supported integration model without overstating it', () => {
  assert.doesNotMatch(readme, /works with \*\*any\*\* agent runtime/i, 'no "any runtime" claim');
  assert.match(readme, /first-class adapters for \*\*OpenClaw\*\* and \*\*Hermes\*\*/);
  assert.match(readme, /stdin/);
  assert.match(readme, /stdout/);
  assert.match(readme, /not tested as first-class adapters/);
});

test('the README documents both deployment editions and how the runner key is obtained', () => {
  assert.match(readme, /Hosted Orbit Cloud and self-hosted Orbit/);
  assert.match(readme, /pairings\/redeem/);
  assert.match(readme, /ORBIT_BASE/);
  assert.match(readme, /ORBIT_ARTIFACT_BRIDGE_TOKEN/);
});

test('every action kind the bridge handles is named in the README', () => {
  const handlers = bridge.slice(bridge.indexOf('const handlers = {'), bridge.indexOf('};', bridge.indexOf('const handlers = {')));
  const kinds = [...handlers.matchAll(/^\s*'([^']+)':/gm)].map((m) => m[1]);
  assert.ok(kinds.length >= 17, `expected the full action map, got ${kinds.length}`);
  for (const kind of kinds) {
    assert.ok(readme.includes(`\`${kind}\``), `README must name the handled action ${kind}`);
  }
});

test('the README names the shipped skills and where the retired ones live', () => {
  const skills = readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name);
  for (const skill of skills) {
    assert.ok(readme.includes(`\`${skill}\``), `README must name the shipped skill ${skill}`);
  }
  assert.match(readme, /archived\/skills/);
  assert.ok(existsSync(join(ROOT, 'archived', 'skills')), 'archived skills stay on disk');
});

test('the README pinned guidance version matches the shipped skill', () => {
  const version = shipped().version;
  assert.ok(version, 'the shipped orbit skill must declare a version');
  assert.match(readme, new RegExp(`version: ${version.replace(/\./g, '\\.')}`));
});

test('the README keeps the readiness, clean-room and metrics.setup contracts', () => {
  assert.match(readme, /connections\/readiness/);
  assert.match(readme, /clean-room\.md/);
  assert.match(readme, /metrics\.setup/);
  assert.match(readme, /docs\/native-scheduling\.md/);
});
