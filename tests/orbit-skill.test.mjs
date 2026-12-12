// The foundational orbit skill is installed for every agent. When the pairing instruction asks
// for a starter Inbox item, the skill has to teach the same three outcomes the instruction does:
// A (actionable finding), B (needs investigation, not established), C (nothing -> empty Inbox).
// This guards against the skill drifting back into "always leave a starter item".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const skill = readFileSync(new URL('../skills/orbit/SKILL.md', import.meta.url), 'utf8');

test('the orbit skill defines the three starter-Inbox outcomes', () => {
  assert.match(skill, /A — actionable finding/);
  assert.match(skill, /B — needs investigation/);
  assert.match(skill, /C — nothing meaningful/);
  assert.match(skill, /empty Inbox is the correct result/i);
  assert.match(skill, /never write\s+filler/i);
});

test('the orbit skill keeps the check bounded, idempotent, and off the readiness path', () => {
  assert.match(skill, /--id setup-starter-observation/);
  assert.match(skill, /bounded, read-only setup evidence/);
  assert.match(skill, /selfcheck\.json/);
  assert.match(skill, /setup-report\.md/);
  assert.match(skill, /No home-directory scan, no environment dump, no credential files/);
  assert.match(skill, /not\s+established/i);
  assert.match(skill, /never hold the connection confirmation/i);
});

test('the orbit skill keeps ordinary chat inline and suggests Orbit sparingly', () => {
  assert.match(skill, /Ordinary conversation stays in chat/);
  assert.match(skill, /answer the question inline/i);
  assert.match(skill, /At most one suggestion per conversation/);
  assert.match(skill, /If they say no,\s*drop it and answer inline/i);
  assert.match(skill, /Never move an ordinary reply into Orbit unasked/);
});

test('the orbit skill teaches one-sentence async offers instead of a feature tour', () => {
  assert.match(skill, /leave a dispatch in your Feed when I have something/);
  assert.match(skill, /put the options in your Inbox/);
  assert.match(skill, /keep this as an artifact/);
  assert.match(skill, /check this every Monday/);
  assert.match(skill, /never schedule recurring work unless the person asks for it/i);
  assert.match(skill, /leave one dispatch with the findings/);
});


test('the orbit skill teaches direct id resolution and keeps it read-only', () => {
  assert.match(skill, /orbit resolve <id>/);
  assert.match(skill, /Never list objects, grep the workspace, or search\s+files to find the id/i);
  assert.match(skill, /An id is a reference, not a permission/);
  assert.match(skill, /no object "<id>" in this workspace/);
  assert.match(skill, /do not fall back to listing or\s+fuzzy-matching/i);
  assert.match(skill, /orbit work show <id>/);
});
