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

test('the orbit skill teaches the folder-id handoff: resolve, inspect, retrieve, act, return', () => {
  assert.match(skill, /## A folder id is a unit of context/);
  assert.match(skill, /orbit files resolve <ref> --json/);
  assert.match(skill, /orbit files get <id> --json/);
  assert.match(skill, /orbit files pull <id> \.\/<slug>/);
  assert.match(skill, /orbit files push <local-path> <folder-id>/);
  assert.match(skill, /orbit files read \.\/<dir>\/<file>/);
  assert.match(skill, /name it and stop/);
  assert.match(skill, /ask which one, do not pick/);
  assert.match(skill, /A folder is context, not authorization/);
  assert.match(skill, /Files you can read are not files you may change/);
  assert.match(skill, /Exit codes: `0` ok, `4` conflict, `5` not found/);
});

test('the orbit skill carries the delivery-routing guide for all five surfaces', () => {
  // PROMPT §2 (Great Sage G06): the same routing rules must reach every agent surface.
  assert.match(skill, /## Where output goes/);
  assert.match(skill, /Use the lightest-weight Orbit surface that fits the task/);
  assert.match(skill, /answered\s+directly in chat/);
  assert.match(skill, /one result becomes one\s+Orbit object/);
  assert.match(skill, /personal delivery\s+habits are preferences, not policy/);
  for (const surface of ['**Dispatches**', '**Inbox**', '**Artifacts**', '**Work**', '**Files**']) {
    assert.ok(skill.includes(surface), `routing table names ${surface}`);
  }
  assert.match(skill, /Substantial asynchronous material meant mainly to be read/);
  assert.match(skill, /Something that needs the person's attention; concise, linking to the material/);
  assert.match(skill, /Collaborative, evolving written deliverables/);
  assert.match(skill, /Interactive exploration, planning and execution/);
  assert.match(skill, /Transfer, staging, organization and reuse of supporting material/);
  assert.match(skill, /Do not create a dispatch for every answer/);
  assert.match(skill, /link to the underlying file\s+or artifact instead of duplicating a long report/);
});

