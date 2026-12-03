// Regression for D29: the first start of the service happens before the starter skills are
// installed, so "no skills yet" is the ordinary first-run state. It used to read as breakage
// ("workflow scan found no readable skill root"), and a clean-room run answered it by editing the
// unit environment and restarting — repairing nothing, after spending steps on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORBIT_BASE = 'https://orbit.example.com';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { noSkillsLine } = await import('../bridge.mjs');
const { discoverWorkflows, defaultDirs } = await import('../scripts/orbit-workflow-catalog.mjs');

const home = () => mkdtempSync(join(tmpdir(), 'orbit-catalog-'));

test('an empty machine is described as "not installed yet", not as a failed scan', () => {
  const dirs = [join(home(), 'skills'), join(home(), '.hermes', 'skills')];
  const line = noSkillsLine(dirs.map((path) => ({ path, ok: false, entries: 0 })));
  assert.match(line, /no skills installed yet/);
  assert.doesNotMatch(line, /readable skill root|failed|error/i);
  for (const d of dirs) assert.ok(line.includes(d), 'names every place it looked');
});

test('roots follow the agent homes the installer follows', () => {
  const state = home();
  const dirs = defaultDirs({ HOME: home(), OPENCLAW_STATE_DIR: state });
  assert.ok(dirs.includes(join(state, 'workspace', 'skills')));
  assert.ok(dirs.some((d) => d.endsWith(join('.hermes', 'skills'))));
});

test('installed skill with orbit metadata is discovered; a missing root is reported unreadable', () => {
  const root = join(home(), 'skills');
  mkdirSync(join(root, 'research-brief'), { recursive: true });
  writeFileSync(join(root, 'research-brief', 'SKILL.md'), [
    '---',
    'name: research-brief',
    'description: Explore a question and produce a brief',
    'metadata:',
    '  orbit:',
    '    workflow: explore',
    '---',
    '',
    '# Research brief',
    '',
  ].join('\n'));
  const missing = join(home(), 'nope');
  const catalog = discoverWorkflows([root, missing]);
  assert.equal(catalog.workflows.length, 1);
  assert.equal(catalog.workflows[0].workflow, 'explore');
  assert.deepEqual(catalog.roots.find((r) => r.path === missing), { path: missing, ok: false, entries: 0 });
  assert.equal(catalog.roots.find((r) => r.path === root).ok, true);
});

test('the bridge retries a minute after a first run instead of waiting five', () => {
  const src = readFileSync(new URL('../bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /CATALOG_WARMUP_MS = 60 \* 1000/);
  assert.match(src, /CATALOG_INTERVAL_MS = 5 \* 60 \* 1000/);
  assert.match(src, /catalogSynced \? CATALOG_INTERVAL_MS : CATALOG_WARMUP_MS/);
  // the old wording survives only in the comment that explains why it changed
  assert.doesNotMatch(src, /console\.error\('workflow scan found no readable skill root/);
});
