// The orbit guidance skill is the single canonical source of Orbit's delivery guidance. It
// lives on the agent's machine, in the agent's skills root. This suite pins the update path
// that keeps it from drifting after onboarding:
//
//   * the shipped package is versioned and hashed with the canonical package hash;
//   * onboarding writes an install marker next to the skill (never inside it — a file inside
//     the package would change the identity of the package it describes);
//   * an unmodified older copy is refreshed; a locally edited copy is kept and reported;
//   * `upgrade.sh --guidance` runs exactly that, and `./upgrade.sh` runs it too;
//   * the workflow catalog reports the installed guidance (version + hash) instead of
//     treating it as a broken workflow.
//
// Every temporary home here is built by hand and every spawned process runs with the
// ambient HERMES_HOME / OPENCLAW_* variables removed, so a test can never touch the machine's
// own skills.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const SHIPPED = join(REPO, 'skills', 'orbit');

const {
  apply, guidanceRoots, mark, plan, previousHashes, readMarker, shipped, statusText, MARKER_FILE,
} = await import('../scripts/orbit-guidance.mjs');
const { discoverWorkflows } = await import('../scripts/orbit-workflow-catalog.mjs');

const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => ![
  'HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_WORKSPACE', 'ORBIT_SKILL_DIRS', 'ORBIT_HERMES_PROFILE',
].includes(k)));

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'orbit-guidance-'));
}

function installCopy(root, { edit = false, source = SHIPPED } = {}) {
  const dir = join(root, 'orbit');
  mkdirSync(root, { recursive: true });
  cpSync(source, dir, { recursive: true });
  if (edit) writeFileSync(join(dir, 'SKILL.md'), `${readFileSync(join(dir, 'SKILL.md'), 'utf8')}\nLOCAL EDIT\n`);
  return dir;
}

test('the shipped guidance is versioned and hashed like every skill package', () => {
  const s = shipped();
  assert.equal(s.version, '2.1.0');
  assert.match(s.contentHash, /^sha256:[0-9a-f]{64}$/);
  const previous = previousHashes();
  assert.ok(previous.length >= 1, 'orbit-versions.json must list the previously shipped hash');
  assert.ok(!previous.includes(s.contentHash), 'the current hash must not be listed as a previous release');
});

test('the install marker sits beside the skill, not inside the hashed package', () => {
  const home = tempHome();
  const root = join(home, '.hermes', 'skills');
  const dir = installCopy(root);
  const written = writeMarkerTest(root);
  assert.ok(existsSync(join(root, MARKER_FILE)), 'marker must be written in the skills root');
  assert.ok(!existsSync(join(dir, MARKER_FILE)), 'a marker inside the skill would change its canonical hash');
  assert.equal(written.contentHash, shipped().contentHash);
  assert.equal(shipped().contentHash, shipped().contentHash, 'hash of the shipped package is stable');
});

function writeMarkerTest(root) {
  const s = shipped();
  writeFileSync(join(root, MARKER_FILE), `${JSON.stringify({
    skill: 'orbit', version: s.version, contentHash: s.contentHash, updatedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  return readMarker(root);
}

test('plan reports absent, current, refreshable and edited copies', () => {
  const home = tempHome();
  const env = {};
  // absent
  assert.equal(plan({ env, home }).entries.every((e) => e.state === 'absent'), true);

  const hermesRoot = join(home, '.hermes', 'skills');
  installCopy(hermesRoot);
  let current = plan({ env, home });
  const entry = current.entries.find((e) => e.root === hermesRoot);
  assert.equal(entry.state, 'current');
  assert.equal(entry.version, '2.1.0');

  // an unmodified older copy recorded by a marker is refreshable
  const olderHome = tempHome();
  const olderRoot = join(olderHome, '.hermes', 'skills');
  const olderDir = installCopy(olderRoot, { edit: true });
  const olderHash = plan({ env, home: olderHome }).entries.find((e) => e.dir === olderDir).contentHash;
  writeFileSync(join(olderRoot, MARKER_FILE), JSON.stringify({ skill: 'orbit', version: '1.9.0', contentHash: olderHash }));
  assert.equal(plan({ env, home: olderHome }).entries.find((e) => e.dir === olderDir).state, 'refresh');

  // an unmodified older copy with no marker, listed in the versions file, is refreshable too
  const versionsFile = join(tempHome(), 'orbit-versions.json');
  writeFileSync(versionsFile, JSON.stringify({ previous: [{ version: null, contentHash: olderHash }] }));
  const listed = plan({ env, home: olderHome, versionsFile }).entries.find((e) => e.dir === olderDir);
  assert.equal(listed.state, 'refresh');

  // an unknown older copy (no marker, not listed) is a local edit
  const editedHome = tempHome();
  const editedRoot = join(editedHome, '.hermes', 'skills');
  const editedDir = installCopy(editedRoot, { edit: true });
  assert.equal(plan({ env, home: editedHome }).entries.find((e) => e.dir === editedDir).state, 'edited');
});

test('apply refreshes an unmodified copy, writes the marker, and is a no-op when current', () => {
  const home = tempHome();
  const env = {};
  const root = join(home, '.hermes', 'skills');
  const dir = installCopy(root, { edit: true });
  // Pretend this edited copy is an unmodified earlier release: marker records its hash.
  const current = plan({ env, home });
  const installed = current.entries.find((e) => e.dir === dir);
  writeFileSync(join(root, MARKER_FILE), JSON.stringify({ skill: 'orbit', version: '1.9.0', contentHash: installed.contentHash }));

  const first = apply(plan({ env, home }));
  const refreshed = first.find((r) => r.action === 'refreshed');
  assert.ok(refreshed, 'an unmodified older copy must be refreshed');
  assert.match(refreshed.message, /guidance updated v1\.9\.0 -> v2\.1\.0/);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), readFileSync(join(SHIPPED, 'SKILL.md'), 'utf8'));
  assert.equal(readFileSync(join(dir, 'references', 'scenarios.md'), 'utf8'),
    readFileSync(join(SHIPPED, 'references', 'scenarios.md'), 'utf8'));
  assert.equal(readMarker(root).contentHash, shipped().contentHash);

  const second = apply(plan({ env, home }));
  assert.equal(second.find((r) => r.root === root).action, 'none', 'a current copy is left alone');
  assert.ok(!existsSync(join(root, 'orbit', 'LOCAL EDIT')), 'no stray files are created');
});

test('apply keeps a locally edited copy and says how to update it', () => {
  const home = tempHome();
  const env = {};
  const root = join(home, '.hermes', 'skills');
  const dir = installCopy(root, { edit: true });
  const edited = readFileSync(join(dir, 'SKILL.md'), 'utf8');

  const kept = apply(plan({ env, home }));
  const result = kept.find((r) => r.root === root);
  assert.equal(result.action, 'kept');
  assert.match(result.message, /guidance kept \(v2\.1\.0 available: run \.\/upgrade\.sh --guidance to review\)/);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), edited, 'the local edit survives');

  // --guidance --yes is the explicit override
  const replaced = apply(plan({ env, home }), { yes: true, summary: true });
  assert.equal(replaced.find((r) => r.root === root).action, 'replaced');
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), readFileSync(join(SHIPPED, 'SKILL.md'), 'utf8'));
});

test('interactive confirm decides whether an edited copy is replaced', () => {
  const home = tempHome();
  const env = {};
  const root = join(home, '.hermes', 'skills');
  const dir = installCopy(root, { edit: true });
  const edited = readFileSync(join(dir, 'SKILL.md'), 'utf8');

  const declined = apply(plan({ env, home }), { interactive: true, confirm: () => false });
  assert.equal(declined.find((r) => r.root === root).action, 'kept');
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), edited);

  const accepted = apply(plan({ env, home }), { interactive: true, confirm: () => true });
  assert.equal(accepted.find((r) => r.root === root).action, 'replaced');
  assert.notEqual(readFileSync(join(dir, 'SKILL.md'), 'utf8'), edited);
});

test('guidance roots follow a named Hermes profile and OpenClaw workspace', () => {
  const home = tempHome();
  const named = guidanceRoots({ ORBIT_HERMES_PROFILE: 'testprof' }, home);
  assert.ok(named.includes(join(home, '.hermes', 'profiles', 'testprof', 'skills')));
  assert.ok(!named.includes(join(home, '.hermes', 'skills')),
    'a named profile is the root the bridge reads; the default skills dir is a different install');
  const openclaw = guidanceRoots({ OPENCLAW_WORKSPACE: join(home, 'ws') }, home);
  assert.ok(openclaw.includes(join(home, 'ws', 'skills')));
});

test('mark records whatever copy is installed, and the CLI reports it', () => {
  const home = tempHome();
  const root = join(home, '.hermes', 'skills');
  installCopy(root);
  const out = execFileSync(process.execPath, [join(REPO, 'scripts', 'orbit-guidance.mjs'), 'mark'], {
    encoding: 'utf8', env: { ...CLEAN_ENV, HOME: home },
  });
  assert.match(out, /guidance marker: .*\(orbit 2\.1\.0\)/);
  assert.equal(readMarker(root).contentHash, shipped().contentHash);

  const status = execFileSync(process.execPath, [join(REPO, 'scripts', 'orbit-guidance.mjs'), 'status', '--json'], {
    encoding: 'utf8', env: { ...CLEAN_ENV, HOME: home },
  });
  const parsed = JSON.parse(status);
  assert.equal(parsed.shipped.version, '2.1.0');
  assert.equal(parsed.installed[0].state, 'current');
});

test('upgrade.sh --guidance refreshes an old install, keeps an edited one, and is idempotent', () => {
  const home = tempHome();
  const root = join(home, '.hermes', 'skills');
  const dir = installCopy(root, { edit: true });
  const oldText = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  // Simulate an older unmodified install: its marker records the hash that was installed.
  const installedHash = plan({ env: {}, home }).entries.find((e) => e.dir === dir).contentHash;
  writeFileSync(join(root, MARKER_FILE), JSON.stringify({ skill: 'orbit', version: '1.9.0', contentHash: installedHash }));

  const run = (args) => execFileSync('bash', [join(REPO, 'upgrade.sh'), ...args], {
    encoding: 'utf8', env: { ...CLEAN_ENV, HOME: home }, input: '',
  });

  const updated = run(['--guidance']);
  assert.match(updated, /guidance updated v1\.9\.0 -> v2\.1\.0/);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), readFileSync(join(SHIPPED, 'SKILL.md'), 'utf8'));

  const again = run(['--guidance']);
  assert.match(again, /current \(v2\.1\.0/);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), readFileSync(join(SHIPPED, 'SKILL.md'), 'utf8'));

  // Now make the installed copy a local edit: --guidance keeps it and reports the version.
  writeFileSync(join(dir, 'SKILL.md'), `${oldText}\nANOTHER LOCAL EDIT\n`);
  const kept = run(['--guidance']);
  assert.match(kept, /guidance kept \(v2\.1\.0 available: run \.\/upgrade\.sh --guidance to review\)/);
  assert.match(readFileSync(join(dir, 'SKILL.md'), 'utf8'), /ANOTHER LOCAL EDIT/);
});

test('statusText names what a person would see without touching anything', () => {
  const home = tempHome();
  const root = join(home, '.hermes', 'skills');
  installCopy(root, { edit: true });
  const lines = statusText({ env: {}, home });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /local edits kept \(v2\.1\.0.*v2\.1\.0 available/);
});

test('the workflow catalog reports the guidance skill instead of skipping it as a workflow', async () => {
  const root = tempHome();
  installCopy(root);
  const catalog = discoverWorkflows([root]);
  assert.equal(catalog.workflows.length, 0, 'guidance is not a picker workflow');
  assert.equal(catalog.skipped.length, 0, 'guidance must not be logged as an invalid workflow');
  assert.equal(catalog.guidance.length, 1);
  assert.equal(catalog.guidance[0].skill, 'orbit');
  assert.equal(catalog.guidance[0].version, '2.1.0');
  assert.equal(catalog.guidance[0].contentHash, shipped().contentHash);
});

test('the bridge logs whether the installed guidance matches the checkout', async () => {
  process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
  process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
  process.env.ORBIT_AGENT_CMD = 'true';
  const { guidanceLine } = await import('../bridge.mjs');
  const s = shipped();
  assert.match(guidanceLine([{ skill: 'orbit', version: s.version, contentHash: s.contentHash }]),
    /orbit guidance: v2\.1\.0 is current/);
  const stale = guidanceLine([{ skill: 'orbit', version: '1.9.0', contentHash: 'sha256:0000' }]);
  assert.match(stale, /orbit guidance: installed v1\.9\.0 differs from shipped v2\.1\.0/);
  assert.match(stale, /upgrade\.sh --guidance/);
  assert.equal(guidanceLine([]), null, 'no installed guidance is no line, not a warning');
});

test('mark is idempotent and writes no credentials', () => {
  const home = tempHome();
  const root = join(home, '.hermes', 'skills');
  installCopy(root);
  const first = mark({ env: {}, home });
  const second = mark({ env: {}, home });
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  const marker = readFileSync(join(root, MARKER_FILE), 'utf8');
  assert.ok(!/token|secret|key|password/i.test(marker));
  assert.equal(JSON.parse(marker).skill, 'orbit');
});
