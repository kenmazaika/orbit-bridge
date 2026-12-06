// The four proactive workflow packages must ship in the bridge's own `skills/` bundle.
//
// `skillSourceRoots()` resolves `skills/` next to this checkout, and
// `installSkillIfMissing()` copies from there into the agent's skill root when Orbit
// enables a workflow. That makes this directory the public distribution for the
// workflows: if a package is missing here, the enable action reports "skill is not
// installed" and no normal user can get the workflow onto their agent.
//
// The hashes below are the published identity of each package (canonical
// CONTRACTS.md §6.4 hash). Pinning them here means a shipped file cannot drift
// silently: a changed byte in a skill fails this test until the version and the
// pinned hash are updated together.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { inspectSkill, installSkillIfMissing, skillContentHash } = await import('../lib/native-schedule.mjs');
const { discoverWorkflows } = await import('../scripts/orbit-workflow-catalog.mjs');

// personal-strategist is 1.1.0: locator resolution in the citation gate (D2).
// quick-wins is 1.0.1: the attention floor moved from a model-chosen number to
// three recorded questions (D3). The other two are unchanged 1.0.0 packages.
const PUBLISHED = {
  'personal-strategist': { version: '1.1.0', hash: 'sha256:b275230af60dd5e91b602905dbc6f30ead8e56f78138afb414f49383577d3caf' },
  'curiosity-loop': { version: '1.0.0', hash: 'sha256:c65911412987f05fc19e292b53848ec91fb57cca996a95c6a37582b47005348b' },
  'quick-wins': { version: '1.0.1', hash: 'sha256:bf097bee5895f84f78e5d6fb1d5010425f33fecff6714e703930ca80cfd7d747' },
  'papercut-finder': { version: '1.0.0', hash: 'sha256:f2e99d01a9e055916e333e9553094bde896334a873050724ebb3e76ba19a41aa' },
};

const SKILLS_DIR = new URL('../skills/', import.meta.url).pathname;

test('all four workflows ship in the bridge bundle at their published version and hash', () => {
  for (const [skill, pin] of Object.entries(PUBLISHED)) {
    const dir = join(SKILLS_DIR, skill);
    const info = inspectSkill(dir);
    assert.ok(info, `${skill} package is missing from skills/`);
    assert.equal(info.name, skill, `${skill} declares a different name`);
    assert.equal(info.version, pin.version, `${skill} version drifted`);
    assert.equal(info.contentHash, pin.hash, `${skill} content drifted from its published hash`);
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
    for (const [skill, pin] of Object.entries(PUBLISHED)) {
      const res = installSkillIfMissing({ skill, runtime, env, home });
      assert.ok(res, `${skill} could not be installed from the bundle for ${runtime}`);
      assert.equal(res.installedNow, true, `${skill} should be a fresh install`);
      assert.equal(res.contentHash, pin.hash, `${skill} installed bytes differ from the published hash`);
      const root = runtime === 'hermes'
        ? join(home, '.hermes', 'skills')
        : join(home, '.openclaw', 'workspace', 'skills');
      assert.equal(skillContentHash(join(root, skill)), pin.hash);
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
  // ORBIT_SKILL_SOURCE_DIRS is an explicit override, never a requirement. With it
  // unset the source is the skills/ directory beside lib/native-schedule.mjs.
  const home = mkdtempSync(join(tmpdir(), 'orbit-dist-src-'));
  const prev = process.env.ORBIT_SKILL_SOURCE_DIRS;
  delete process.env.ORBIT_SKILL_SOURCE_DIRS;
  try {
    // `env: {}` matters: inheriting process.env would let the operator's own
    // HERMES_HOME satisfy the lookup, which is exactly the dependency this test
    // exists to rule out.
    const res = installSkillIfMissing({ skill: 'personal-strategist', runtime: 'hermes', env: {}, home });
    assert.ok(res, 'the shipped bundle was not found without an override');
    assert.equal(res.contentHash, PUBLISHED['personal-strategist'].hash);
  } finally {
    if (prev === undefined) delete process.env.ORBIT_SKILL_SOURCE_DIRS;
    else process.env.ORBIT_SKILL_SOURCE_DIRS = prev;
  }
});
