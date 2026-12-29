// The bridge bundle ships the `orbit` guidance skill and the three starter skills.
//
// The four proactive workflow packages are retired (I08): they must not be
// installable from a fresh bundle on either harness, and no catalog scan may
// discover them. Their historical copies are preserved under archived/skills/
// at their published 1.1.0 bytes so existing installs are not affected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { inspectSkill, installSkillIfMissing } = await import('../lib/native-schedule.mjs');
const { discoverWorkflows } = await import('../scripts/orbit-workflow-catalog.mjs');

const ARCHIVED = {
  'personal-strategist': { version: '1.1.0', hash: 'sha256:ab91480ffa97e8b9dfee0dfad5aefa4575ab07a2cc24dbe4c4c914a4aa3739df' },
  'curiosity-loop': { version: '1.1.0', hash: 'sha256:bfb075e7a5328a8fc6d385b5433f404473926a3429113564517b3f4f9efed07e' },
  'quick-wins': { version: '1.1.0', hash: 'sha256:4a12b2d4b18aba982cc431e0303f3454990c965745150b86e51d463331b1ef84' },
  'papercut-finder': { version: '1.1.0', hash: 'sha256:627f843c4748d7800a222e7f2c02dbec75c0dae668c807d886aed5d7b96f52b9' },
};
const SHIPPED = ['research-brief', 'document-review', 'working-draft'];

const SKILLS_DIR = new URL('../skills/', import.meta.url).pathname;
const ARCHIVED_DIR = new URL('../archived/skills/', import.meta.url).pathname;

test('the retired workflow packages are not shipped in the bridge bundle', () => {
  for (const skill of Object.keys(ARCHIVED)) {
    assert.equal(existsSync(join(SKILLS_DIR, skill)), false, `${skill} must not ship under skills/`);
  }
  const { workflows } = discoverWorkflows([SKILLS_DIR]);
  const found = workflows.map((w) => w.skill);
  for (const skill of Object.keys(ARCHIVED)) {
    assert.ok(!found.includes(skill), `${skill} must not be discovered by the catalog`);
  }
});

test('archived copies preserve the published 1.1.0 bytes and hashes', () => {
  for (const [skill, pin] of Object.entries(ARCHIVED)) {
    const dir = join(ARCHIVED_DIR, skill);
    assert.ok(existsSync(join(dir, 'SKILL.md')), `${skill} archive is missing`);
    const info = inspectSkill(dir);
    assert.ok(info, `${skill} archive must be inspectable`);
    assert.equal(info.name, skill);
    assert.equal(info.version, pin.version);
    assert.equal(info.contentHash, pin.hash, `${skill} archived bytes drifted`);
  }
});

test('the shipped bundle still ships the non-retired starter skills', () => {
  for (const skill of SHIPPED) {
    const info = inspectSkill(join(SKILLS_DIR, skill));
    assert.ok(info, `${skill} must ship under skills/`);
  }
  const { workflows } = discoverWorkflows([SKILLS_DIR]);
  const found = new Set(workflows.map((w) => w.skill));
  for (const skill of SHIPPED) assert.ok(found.has(skill), `${skill} must be discoverable`);
});

// A clean user has no ORBIT_SKILL_SOURCE_DIRS and no pre-installed copy. This is
// exactly the path the bridge runs when a workflow is enabled, and the path a
// fresh pairing takes when it copies `skills/*/`: a retired workflow must not
// be installable from the bundle on either harness.
for (const runtime of ['hermes', 'openclaw']) {
  test(`a clean ${runtime} install cannot install a retired skill from the bundle`, () => {
    const home = mkdtempSync(join(tmpdir(), `orbit-dist-${runtime}-`));
    const env = {};
    for (const skill of Object.keys(ARCHIVED)) {
      const res = installSkillIfMissing({ skill, runtime, env, home });
      assert.equal(res, null, `${skill} must not be resolvable from a fresh ${runtime} bundle`);
    }
    const root = runtime === 'hermes'
      ? join(home, '.hermes', 'skills')
      : join(home, '.openclaw', 'workspace', 'skills');
    assert.equal(existsSync(root), false, 'nothing was copied for the retired skills');
  });

  test(`a clean ${runtime} install still copies a shipped starter and proves its hash`, () => {
    const home = mkdtempSync(join(tmpdir(), `orbit-dist-${runtime}-`));
    const env = {};
    const expected = inspectSkill(join(SKILLS_DIR, 'research-brief'));
    const res = installSkillIfMissing({ skill: 'research-brief', runtime, env, home });
    assert.ok(res, `research-brief could not be installed for ${runtime}`);
    assert.equal(res.installedNow, true);
    assert.equal(res.contentHash, expected.contentHash);
    const root = runtime === 'hermes'
      ? join(home, '.hermes', 'skills')
      : join(home, '.openclaw', 'workspace', 'skills');
    assert.equal(inspectSkill(join(root, 'research-brief')).contentHash, expected.contentHash);
  });
}

test('repeating the install is a no-op and never clobbers a local edit', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-dist-idem-'));
  const env = {};
  const first = installSkillIfMissing({ skill: 'research-brief', runtime: 'hermes', env, home });
  assert.equal(first.installedNow, true);
  const again = installSkillIfMissing({ skill: 'research-brief', runtime: 'hermes', env, home });
  assert.equal(again.installedNow, false, 'a second install must not recopy the package');

  const installed = join(home, '.hermes', 'skills', 'research-brief');
  writeFileSync(join(installed, 'notes.md'), 'local edit\n');
  const third = installSkillIfMissing({ skill: 'research-brief', runtime: 'hermes', env, home });
  assert.equal(third.installedNow, false);
  assert.match(readFileSync(join(installed, 'notes.md'), 'utf8'), /local edit/,
    'an installed package is user-owned and must not be overwritten');
});

test('the bundle does not depend on the operator checkout to resolve its source', () => {
  // ORBIT_SKILL_SOURCE_DIRS is an explicit override, never a requirement. With it
  // unset the source is the skills/ directory beside lib/native-schedule.mjs.
  const home = mkdtempSync(join(tmpdir(), 'orbit-dist-src-'));
  const prev = process.env.ORBIT_SKILL_SOURCE_DIRS;
  const prevHermesHome = process.env.HERMES_HOME;
  delete process.env.ORBIT_SKILL_SOURCE_DIRS;
  delete process.env.HERMES_HOME;
  try {
    const res = installSkillIfMissing({ skill: 'research-brief', runtime: 'hermes', env: {}, home });
    assert.ok(res, 'the shipped bundle was not found without an override');
    assert.equal(res.installedNow, true, 'the clean home must not already contain the skill');
    assert.equal(res.contentHash, inspectSkill(join(SKILLS_DIR, 'research-brief')).contentHash);
  } finally {
    if (prev === undefined) delete process.env.ORBIT_SKILL_SOURCE_DIRS;
    else process.env.ORBIT_SKILL_SOURCE_DIRS = prev;
    if (prevHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHermesHome;
  }
});
