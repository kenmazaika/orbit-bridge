// Prevention: the bridge bundle and its docs must not ship the retired default
// proactive workflows. New installs copy `skills/*/`; the retired packages live
// under archived/skills/ (outside the shipped bundle and the catalog scan).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { discoverWorkflows, defaultDirs } = await import('../scripts/orbit-workflow-catalog.mjs');

const ROOT = new URL('..', import.meta.url).pathname;
const SKILLS_DIR = join(ROOT, 'skills');
const RETIRED = ['personal-strategist', 'curiosity-loop', 'quick-wins', 'papercut-finder'];
const RETIRED_TEXT = /personal[-_ ]strategist|curiosity[-_ ]loop|quick[-_ ]wins|papercut[-_ ]finder|personal strategist|\bcuriosity\b|quick wins|\bpapercuts?\b/i;

test('no retired workflow package remains in the shipped skills directory', () => {
  const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name);
  for (const skill of RETIRED) {
    assert.ok(!dirs.includes(skill), `${skill} must not ship in skills/`);
    assert.ok(existsSync(join(ROOT, 'archived', 'skills', skill, 'SKILL.md')), `${skill} is preserved in archived/skills/`);
  }
});

test('the catalog scan and bridge discovery find no retired workflow on a fresh machine', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-fresh-'));
  const freshDirs = defaultDirs({ HOME: home }, home);
  const fresh = discoverWorkflows(freshDirs);
  assert.equal(fresh.workflows.length, 0, 'a fresh machine has no workflows');
  const shipped = discoverWorkflows([SKILLS_DIR]);
  assert.doesNotMatch(JSON.stringify(shipped.workflows), RETIRED_TEXT,
    'the shipped bundle exposes no retired workflow');
});

test('installation and onboarding docs name no retired workflow as shipped', () => {
  for (const rel of ['README.md', 'docs/native-scheduling.md', 'docs/clean-room.md', 'install-service.sh', 'upgrade.sh']) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, RETIRED_TEXT, `${rel} must not name a retired workflow`);
  }
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /archived\/skills/, 'README explains where the retired packages went');
  assert.match(readme, /Daily Report/, 'README introduces the Daily Report direction');
  const skill = readFileSync(join(SKILLS_DIR, 'orbit', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(skill, RETIRED_TEXT, 'the orbit skill must not name a retired workflow');
  assert.match(skill, /Daily Report/);
});

test('a fresh bridge has no provisioning path that schedules a retired workflow', () => {
  const bridge = readFileSync(join(ROOT, 'bridge.mjs'), 'utf8');
  // The bridge only syncs installed skills and handles queued actions; it never
  // auto-installs workflow packages or auto-creates a runtime cron at startup.
  assert.doesNotMatch(bridge, RETIRED_TEXT, 'bridge.mjs must not name a retired workflow');
  assert.ok(!/installSkillIfMissing\s*\(/.test(bridge), 'bridge startup does not install workflow skills');
  assert.ok(!/reconcile\s*\(/.test(bridge), 'bridge startup does not auto-create scheduler jobs');
});
