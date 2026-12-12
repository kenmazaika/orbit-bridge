// The four proactive workflow packages must ship in the bridge's own `skills/` bundle.
//
// `skillSourceRoots()` resolves `skills/` next to this checkout, and
// `installSkillIfMissing()` copies from there into the agent's skill root when Orbit
// enables a workflow. That makes this directory the public distribution for the
// workflows: if a package is missing here, the enable action reports "skill is not
// installed" and no normal user can get the workflow onto their agent.
//
// The hashes below are the published identity of the shipped packages (canonical
// CONTRACTS.md §6.4 hash). Pinning them here means a shipped file cannot drift
// silently: a changed byte in a skill fails this test until the version and the
// pinned hash are updated together.
//
// personal-strategist / curiosity-loop / quick-wins 2.0.0 are the portable distributions of the
// validated upstream packages (2.2.3 / 0.6.1 / 2.2.0); see each package's `workflow.json`
// `provenance` block and evidence/skills/PROVENANCE.md in the Peach Garden sprint folder.
// papercut-finder 1.1.0 has no upstream implementation: it is Orbit's own package, kept and given the
// Inbox outcome vocabulary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { inspectSkill, installSkillIfMissing, skillContentHash } = await import('../lib/native-schedule.mjs');
const { discoverWorkflows } = await import('../scripts/orbit-workflow-catalog.mjs');

const PUBLISHED = {
  'personal-strategist': 'sha256:11c317a6c6ab6119452b2a96cfc3388d76edf72e2ab0843708e7974a21484f55',
  'curiosity-loop': 'sha256:06ebe04ec3c32816e46f67857f1edbb811ae1260493a7e159dadfc427fea0f58',
  'quick-wins': 'sha256:c80a7ce2eee8438ce0f5eca1299861ac4d4a27ad4355fc52fbad522e090d1315',
  'papercut-finder': 'sha256:ed96e59d1c6f0c1571cfcdba2f8b29b19e950b02f96a6d25b787750b1c15edd9',
};

// Each package's declared version, pinned separately from its hash: a version bump with unchanged
// bytes is still a release, and the catalog reports this string to Orbit.
const PUBLISHED_VERSION = {
  'personal-strategist': '2.0.0',
  'curiosity-loop': '2.0.0',
  'quick-wins': '2.0.0',
  'papercut-finder': '1.1.0',
};

const SKILLS_DIR = new URL('../skills/', import.meta.url).pathname;

test('all four workflows ship in the bridge bundle at their published version and hash', () => {
  for (const [skill, hash] of Object.entries(PUBLISHED)) {
    const dir = join(SKILLS_DIR, skill);
    const info = inspectSkill(dir);
    assert.ok(info, `${skill} package is missing from skills/`);
    assert.equal(info.name, skill, `${skill} declares a different name`);
    assert.equal(info.version, PUBLISHED_VERSION[skill], `${skill} version drifted`);
    assert.equal(info.contentHash, hash, `${skill} content drifted from its published hash`);
  }
});

test('the workflow catalog discovers all four from the shipped bundle', () => {
  const { workflows } = discoverWorkflows([SKILLS_DIR]);
  const found = new Map(workflows.map((w) => [w.skill, w]));
  for (const skill of Object.keys(PUBLISHED)) {
    const w = found.get(skill);
    assert.ok(w, `${skill} is not discoverable as an Orbit workflow`);
    assert.equal(w.workflow, 'explore');
    assert.equal(w.resultKind, 'other');
    assert.ok(w.label && w.description, `${skill} is missing picker copy`);
  }
});

// A clean user has no ORBIT_SKILL_SOURCE_DIRS and no pre-installed copy. This is
// exactly the path the bridge runs on workstream install: copy from the bundle,
// then hand the agent the skill. Both supported runtimes are exercised.
for (const runtime of ['hermes', 'openclaw']) {
  test(`a clean ${runtime} install copies the packaged skill and proves the hash`, () => {
    const home = mkdtempSync(join(tmpdir(), `orbit-dist-${runtime}-`));
    const env = {}; // no ORBIT_SKILL_SOURCE_DIRS: the shipped bundle is the only source
    for (const [skill, hash] of Object.entries(PUBLISHED)) {
      const res = installSkillIfMissing({ skill, runtime, env, home });
      assert.ok(res, `${skill} could not be installed from the bundle for ${runtime}`);
      assert.equal(res.installedNow, true, `${skill} should be a fresh install`);
      assert.equal(res.contentHash, hash, `${skill} installed bytes differ from the published hash`);
      const root = runtime === 'hermes'
        ? join(home, '.hermes', 'skills')
        : join(home, '.openclaw', 'workspace', 'skills');
      assert.equal(skillContentHash(join(root, skill)), hash);
    }
  });
}

test('repeating the install is a no-op and never clobbers a local edit', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-dist-idem-'));
  const env = {};
  const first = installSkillIfMissing({ skill: 'quick-wins', runtime: 'hermes', env, home });
  assert.equal(first.installedNow, true);
  const again = installSkillIfMissing({ skill: 'quick-wins', runtime: 'hermes', env, home });
  assert.equal(again.installedNow, false, 'a second install must not recopy the package');

  const installed = join(home, '.hermes', 'skills', 'quick-wins');
  writeFileSync(join(installed, 'config.json'), '{"focus":"local edit"}\n');
  const third = installSkillIfMissing({ skill: 'quick-wins', runtime: 'hermes', env, home });
  assert.equal(third.installedNow, false);
  assert.match(readFileSync(join(installed, 'config.json'), 'utf8'), /local edit/,
    'an installed package is user-owned and must not be overwritten');
});

test('the bundle does not depend on the operator checkout to resolve its source', () => {
  // ORBIT_SKILL_SOURCE_DIRS is an explicit override, never a requirement. With it unset the source is
  // the skills/ directory beside lib/native-schedule.mjs.
  //
  // `env: {}` also keeps the *destination* roots hermetic: inheriting the operator's HERMES_HOME would
  // find whatever that profile already has installed and silently test a different package than the
  // bundle under test.
  const home = mkdtempSync(join(tmpdir(), 'orbit-dist-src-'));
  const prev = process.env.ORBIT_SKILL_SOURCE_DIRS;
  delete process.env.ORBIT_SKILL_SOURCE_DIRS;
  try {
    const res = installSkillIfMissing({ skill: 'personal-strategist', runtime: 'hermes', env: {}, home });
    assert.ok(res, 'the shipped bundle was not found without an override');
    assert.equal(res.installedNow, true, 'a clean home must install from the bundle, not adopt an existing copy');
    assert.equal(res.contentHash, PUBLISHED['personal-strategist']);
  } finally {
    if (prev === undefined) delete process.env.ORBIT_SKILL_SOURCE_DIRS;
    else process.env.ORBIT_SKILL_SOURCE_DIRS = prev;
  }
});
