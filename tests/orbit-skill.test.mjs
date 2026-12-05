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
