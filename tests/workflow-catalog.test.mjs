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

// D33: an agent's own exec shell exports a throwaway OPENCLAW_STATE_DIR (OpenClaw's exec tool
// uses /tmp/openclaw-agent-exec-*), so STEP 6's `node scripts/orbit-workflow-catalog.mjs`
// printed "Orbit workflows: 0" on a machine with three installed skills. A clean-room agent
// read that as a broken sync, cleared the variables by hand and restarted the service, and the
// setup report then documented that as a workaround. The catalog has to read the install, not
// the shell the check ran in.
test('a transient agent-exec state dir does not hide the installed skills', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-d33-'));
  const skills = join(home, '.openclaw', 'workspace', 'skills');
  for (const name of ['research-brief', 'document-review', 'working-draft']) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, 'SKILL.md'), [
      '---',
      `name: ${name}`,
      'description: A starter workflow',
      'metadata:',
      '  orbit:',
      '    workflow: explore',
      '---',
      '',
    ].join('\n'));
  }
  const transient = { OPENCLAW_STATE_DIR: join(tmpdir(), 'openclaw-agent-exec-8rrBVZ') };
  const found = discoverWorkflows(defaultDirs(transient, home));
  assert.equal(found.workflows.length, 3, 'all three installed skills are still discovered');
  assert.ok(found.workflows.every((w) => w.label), 'each one is described, not silently dropped');
});

test('an installed service keeps its own root first', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-d33b-'));
  const dirs = defaultDirs({ OPENCLAW_STATE_DIR: join(home, '.openclaw') }, home);
  assert.equal(dirs[0], join(home, '.openclaw', 'workspace', 'skills'));
  assert.equal(dirs.filter((d) => d === join(home, '.openclaw', 'workspace', 'skills')).length, 1,
    'the fallback dedupes away when it is the same path');
});
