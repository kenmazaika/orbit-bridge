// Regression for D29: the first start of the service happens before the starter skills are
// installed, so "no skills yet" is the ordinary first-run state. It used to read as breakage
// ("workflow scan found no readable skill root"), and a clean-room run answered it by editing the
// unit environment and restarting — repairing nothing, after spending steps on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ORBIT_BASE = 'https://orbit.example.com';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const bridge = await import('../bridge.mjs');
const { noSkillsLine, syncWorkflowCatalog } = bridge;
const { discoverWorkflows, defaultDirs } = await import('../scripts/orbit-workflow-catalog.mjs');
const { skillContentHash } = await import('../lib/native-schedule.mjs');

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

test('the bridge ships the editorial explore skill as an explore workflow', () => {
  // The editorial lifecycle needs one explore skill in the bundle, or a fresh
  // install has a draft action and nothing to produce the brief it executes.
  // It is portable: no private paths, no private voice guides.
  const file = new URL('../skills/editorial-explore/SKILL.md', import.meta.url).pathname;
  const text = readFileSync(file, 'utf8');
  assert.match(text, /^name: "editorial-explore"$/m);
  assert.match(text, /^\s+workflow: explore$/m);
  assert.doesNotMatch(text, /kenmazaika|\/home\/matthew|notesfromtheloop|~\/\.openclaw/i);
  assert.match(text, /create the draft/i, 'the skill knows the hand-off action exists');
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

// --- the synced catalog carries the published identity -------------------------------
//
// `readSkillWorkflow()` used to return only the presentation fields, so every row the bridge
// ever synced had `content_hash = NULL`. The distribution contract (§11) reads a null hash as
// *unknown*, never *current* — so Orbit could never say that an installed workflow was up to
// date, even for a byte-identical package. These tests pin the four properties that make the
// value trustworthy: it is the canonical §6.4 hash, it follows the bytes, it is the published
// identity of the four shipped workflows, and a declaration the endpoint would reject is
// downgraded to unknown rather than forwarded as a 400 that blanks the whole picker.

const PUBLISHED = {
  'personal-strategist': 'sha256:11c317a6c6ab6119452b2a96cfc3388d76edf72e2ab0843708e7974a21484f55',
  'curiosity-loop': 'sha256:06ebe04ec3c32816e46f67857f1edbb811ae1260493a7e159dadfc427fea0f58',
  'quick-wins': 'sha256:c80a7ce2eee8438ce0f5eca1299861ac4d4a27ad4355fc52fbad522e090d1315',
  'papercut-finder': 'sha256:ed96e59d1c6f0c1571cfcdba2f8b29b19e950b02f96a6d25b787750b1c15edd9',
};
// The declared package version, pinned with the hash so a release cannot change one without the other.
const PUBLISHED_VERSION = {
  'personal-strategist': '2.0.0',
  'curiosity-loop': '2.0.0',
  'quick-wins': '2.0.0',
  'papercut-finder': '1.1.0',
};
const SKILLS_DIR = new URL('../skills/', import.meta.url).pathname;
// Mirrors `syncWorkflows()` in orbit/worker/objects/workflows.ts. Failing either one rejects the
// *whole* catalog, so the scan must never emit a value that does not match.
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;

function writeSkill(root, name, frontMatter) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), ['---', ...frontMatter, '---', '', `# ${name}`, ''].join('\n'));
  return dir;
}

test('a synced entry carries the declared version and the canonical §6.4 hash', () => {
  const root = home();
  const dir = writeSkill(root, 'byte-test', [
    'name: byte-test',
    'description: A workflow to hash',
    'version: 2.3.4',
    'metadata:',
    '  orbit:',
    '    workflow: explore',
  ]);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'one.mjs'), 'export const one = 1;\n');

  const { workflows } = discoverWorkflows([root]);
  assert.equal(workflows.length, 1);
  const [w] = workflows;
  assert.equal(w.version, '2.3.4');
  assert.equal(w.contentHash, skillContentHash(dir),
    'the synced hash must be the canonical §6.4 implementation, not a second derivation of it');
  assert.match(w.contentHash, HASH_RE);
});

test('the hash follows the bytes, and metadata.orbit.version is the fallback', () => {
  const root = home();
  const dir = writeSkill(root, 'fallback-test', [
    'name: fallback-test',
    'description: A workflow with only the orbit version',
    'metadata:',
    '  orbit:',
    '    workflow: explore',
    '    version: 0.4.1',
  ]);
  const before = discoverWorkflows([root]).workflows[0];
  assert.equal(before.version, '0.4.1', 'metadata.orbit.version is used when version: is absent');
  assert.equal(before.contentHash, skillContentHash(dir));

  writeFileSync(join(dir, 'notes.md'), 'one changed byte\n');
  const after = discoverWorkflows([root]).workflows[0];
  assert.notEqual(after.contentHash, before.contentHash, 'a changed package must not report the old hash');
  assert.equal(after.contentHash, skillContentHash(dir), 'and it must still be the canonical hash');
});

test('a version the endpoint would reject is reported unknown, not forwarded', () => {
  const root = home();
  writeSkill(root, 'bad-version', [
    'name: bad-version',
    'description: Declares a version the API will not parse',
    'version: 1.0',
    'metadata:',
    '  orbit:',
    '    workflow: explore',
  ]);
  const [w] = discoverWorkflows([root]).workflows;
  assert.equal(w.version, null, 'an unparseable version is unknown; sending it would 400 the whole catalog');
  assert.match(w.contentHash, HASH_RE, 'a bad version must not cost the entry its hash');
});

test('an unreadable package reports an unknown hash instead of failing the scan', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return t.skip('root can read a chmod 000 file, so the failure cannot be provoked');
  }
  const root = home();
  const dir = writeSkill(root, 'unreadable', [
    'name: unreadable',
    'description: Has a file the scan cannot open',
    'version: 1.0.0',
    'metadata:',
    '  orbit:',
    '    workflow: explore',
  ]);
  writeFileSync(join(dir, 'secret.md'), 'not for you\n');
  chmodSync(join(dir, 'secret.md'), 0o000);
  try {
    const [w] = discoverWorkflows([root]).workflows;
    assert.ok(w, 'the workflow is still discoverable');
    assert.equal(w.contentHash, null, 'an unreadable package is unknown — the contract never guesses');
  } finally {
    chmodSync(join(dir, 'secret.md'), 0o600);
  }
});

test('the four shipped workflows report their published version and hash through the catalog', () => {
  const found = new Map(discoverWorkflows([SKILLS_DIR]).workflows.map((w) => [w.skill, w]));
  for (const [skill, hash] of Object.entries(PUBLISHED)) {
    const w = found.get(skill);
    assert.ok(w, `${skill} is not discovered by the catalog`);
    assert.equal(w.version, PUBLISHED_VERSION[skill], `${skill} must report its published version`);
    assert.equal(w.contentHash, hash, `${skill} must report its published §6.4 hash`);
  }
});

test('the catalog the bridge posts to /workflows/sync carries version and contentHash', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'orbit-sync-'));
  const skills = join(tempHome, 'skills');
  for (const skill of Object.keys(PUBLISHED)) {
    cpSync(join(SKILLS_DIR, skill), join(skills, skill), { recursive: true });
  }

  const saved = ['HOME', 'HERMES_HOME', 'OPENCLAW_STATE_DIR'].map((k) => [k, process.env[k]]);
  const realFetch = globalThis.fetch;
  const posts = [];
  process.env.HOME = tempHome;
  process.env.HERMES_HOME = tempHome;
  process.env.OPENCLAW_STATE_DIR = join(tempHome, '.openclaw');
  globalThis.fetch = async (url, opts = {}) => {
    posts.push({ url: String(url), method: opts.method || 'GET', body: JSON.parse(opts.body || '{}') });
    return new Response(JSON.stringify({ ok: true, synced: 4, deactivated: 0 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  try {
    assert.equal(await syncWorkflowCatalog(), true, 'the stub accepted the sync');
  } finally {
    globalThis.fetch = realFetch;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }

  const [post] = posts;
  assert.ok(post, 'one POST to the sync endpoint');
  assert.match(post.url, /\/workflows\/sync$/);
  assert.equal(post.method, 'POST');
  assert.equal(post.body.complete, true);
  assert.equal(post.body.workflows.length, 4);
  for (const w of post.body.workflows) {
    assert.equal(w.version, PUBLISHED_VERSION[w.skill], `${w.skill}: version missing from the synced payload`);
    assert.equal(w.contentHash, PUBLISHED[w.skill], `${w.skill}: published hash missing from the synced payload`);
    // The extra fields must be additive: every pre-existing field still has to be there, and the
    // new ones must pass the validation the endpoint applies to them.
    assert.ok(w.label && w.description && w.workflow && w.resultKind && w.path, `${w.skill}: payload lost a field`);
    assert.match(w.version, SEMVER);
    assert.match(w.contentHash, HASH_RE);
  }
});

