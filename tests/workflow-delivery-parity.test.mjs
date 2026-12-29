// One destination adapter, four archived workflow packages (retired from the shipped
// bundle in I08; kept here so the delivery contract stays tested on their bytes).
//
// Each skill is installed on its own (installSkillIfMissing copies just that directory), so
// each must carry the deliverer. The canonical source is lib/workflow-delivery.py; the four
// scripts/deliver.py copies must be byte-identical or one workflow would silently deliver
// differently from the others. This is the same discipline the hosted edition applies to
// result-delivery.mjs via scripts/check-bridge-parity.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const SKILLS = ['personal-strategist', 'curiosity-loop', 'quick-wins', 'papercut-finder'];
const canonical = readFileSync(join(ROOT, 'lib', 'workflow-delivery.py'));

test('every workflow ships the same deliverer as the canonical lib copy', () => {
  for (const skill of SKILLS) {
    const path = join(ROOT, 'archived', 'skills', skill, 'scripts', 'deliver.py');
    const bytes = readFileSync(path);
    assert.ok(bytes.equals(canonical), `${skill}/scripts/deliver.py drifted from lib/workflow-delivery.py`);
    assert.ok((statSync(path).mode & 0o111) !== 0, `${skill}/scripts/deliver.py is not executable`);
  }
});

test('every workflow declares the deliverer and the real destination requirement', () => {
  for (const skill of SKILLS) {
    const dir = join(ROOT, 'archived', 'skills', skill);
    const workflow = JSON.parse(readFileSync(join(dir, 'workflow.json'), 'utf8'));
    const skillMd = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    assert.ok(workflow.deterministic_components.includes('scripts/deliver.py'),
      `${skill} does not declare scripts/deliver.py as a deterministic component`);
    assert.match(workflow.requires.destination_api, /read-back/,
      `${skill} still describes the destination as an optional outbox fallback`);
    assert.match(skillMd, /scripts\/deliver\.py publish --destination (feed|inbox)/,
      `${skill} does not instruct the agent to deliver through scripts/deliver.py`);
    assert.match(skillMd, /delivered-to-(feed|inbox)/,
      `${skill} does not name the delivered state`);
    assert.doesNotMatch(skillMd, /--status sent\b|`sent` on success/,
      `${skill} still tells the agent to record a local write as sent`);
  }
});
