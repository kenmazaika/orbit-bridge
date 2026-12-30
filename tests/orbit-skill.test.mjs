// The orbit skill is the single canonical source of Orbit's agent guidance: where output
// goes, default execution, atomic yesable items and groupings, the structured delivery
// contract, the sprint delivery convention, and the Files retention model. Every other copy
// (core docs, CLI README, CLI help) mirrors it and is checked by the hosted parity script.
//
// This suite pins what the skill must keep: a versioned front matter, the required sections,
// the eight delivery scenarios, the routing block, the older guarantees (folder-id handoff,
// starter Inbox outcomes), and that the shared file carries no credentials or personal paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const skill = readFileSync(new URL('../skills/orbit/SKILL.md', import.meta.url), 'utf8');
const scenarios = readFileSync(new URL('../skills/orbit/references/scenarios.md', import.meta.url), 'utf8');
const metrics = readFileSync(new URL('../skills/orbit/references/metrics.md', import.meta.url), 'utf8');

test('the orbit skill is versioned and carries a short trigger description', () => {
  const fm = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, 'SKILL.md must start with front matter');
  const desc = (fm[1].match(/^description:\s*(.+)$/m) || [])[1] || '';
  assert.ok(desc.trim().length > 0 && desc.trim().length <= 60,
    `description must be <= 60 chars for the skill index (got ${desc.trim().length})`);
  assert.match(desc, /Orbit/i, 'the description has to name Orbit so the skill is discoverable');
  assert.match(fm[1], /^version:\s*2\.\d+\.\d+\s*$/m, 'top-level version is the package version');
  assert.match(fm[1], /^\s+version:\s*2\.\d+\.\d+\s*$/m, 'metadata.orbit.version mirrors it');
  assert.match(fm[1], /guidance:\s*true/,
    'a guidance skill declares itself so the workflow catalog does not treat it as a workflow');
});

test('the orbit skill carries every required section', () => {
  for (const heading of [
    '## Verify the connection first',
    '## Where output goes',
    '## Default ordinary execution',
    '## Atomic yesable items and meaningful groupings',
    '## Structured delivery contract',
    '## Sprint delivery convention',
    '## Inbox → Work handoff',
    '## Orbit Files, pending transfers and the retention model',
    '## A folder id is a unit of context',
    '## Metrics and the Daily Report',
    '## Updating this skill',
    '## References',
  ]) {
    assert.ok(skill.includes(heading), `SKILL.md must have the section "${heading}"`);
  }
});

test('the routing block is delimited for the cross-repo mirror check', () => {
  assert.ok(skill.includes('<!-- orbit-routing:start -->') && skill.includes('<!-- orbit-routing:end -->'),
    'the canonical routing block must carry its start/end markers so parity can compare it verbatim');
  for (const surface of ['**Files**', '**Inbox**', '**Work**', '**Artifacts**', '**Feed**', '**Agent storage**']) {
    assert.ok(skill.includes(surface), `routing table names ${surface}`);
  }
  assert.match(skill, /Use the lightest-weight Orbit surface that fits the task/);
  assert.match(skill, /answered\s+directly in chat/);
  assert.match(skill, /one result becomes one\s+Orbit object/);
  assert.match(skill, /personal delivery\s+habits are preferences, not policy/);
  assert.match(skill, /Do not create a dispatch for every answer/);
  assert.match(skill, /One result, one home/);
  assert.ok(!skill.includes('**Dispatches**'), 'the surface is Feed; a dispatch is its object, not a surface');
});

test('the skill teaches the delivery principles the sprint settled on', () => {
  assert.match(skill, /Default action/, 'ordinary execution is the named default');
  assert.match(skill, /omit `skill` and `deliverTo`/);
  assert.match(skill, /Never attach a writing skill or an Artifact to infrastructure, operations, research or\s+submission tasks/);
  assert.match(skill, /An atomic yesable item/);
  assert.match(skill, /A meaningful grouping/);
  assert.match(skill, /no arbitrary caps on Inbox items, files, outreach or recommendations/);
  assert.match(skill, /00-START-HERE\.md/);
  assert.match(skill, /Never an Artifact for a completion report/);
  assert.match(skill, /sprint-completion/);
  assert.match(skill, /--primary-ref/);
  assert.match(skill, /--kind/);
  assert.match(skill, /--items-file/);
  assert.match(skill, /Orbit is a collaboration and sync layer, not a backup/);
  assert.match(skill, /pending-transfer maximum \(30 days by default\)/);
  assert.match(skill, /Never claim a file is durably saved/i);
  assert.match(skill, /upgrade\.sh --guidance/);
  assert.match(skill, /references\/scenarios\.md/);
});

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
  assert.match(skill, /If they say no,?\s*drop it and answer inline/i);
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

test('the orbit skill routes one existing recurring workflow without migrating everything', () => {
  assert.match(skill, /## Recurring workflows/);
  assert.match(skill, /route \*\*one\*\* of those into Orbit/);
  assert.match(skill, /Start with one existing workflow/);
  assert.match(skill, /openclaw cron/);
  assert.match(skill, /hermes cron/);
  assert.match(skill, /Orbit\s+has no timer of its own/);
  assert.match(skill, /Ask before scheduling anything/);
  assert.match(skill, /never move their whole setup unasked/);
  assert.match(skill, /say the schedule is unknown rather than claiming\s+it is set/);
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

test('the scenario reference has the eight delivery examples with all four answers', () => {
  const headings = scenarios.split('\n').filter((l) => /^## \d+\. /.test(l));
  assert.equal(headings.length, 8, `expected 8 scenarios, got ${headings.length}`);
  for (const name of [
    'Research sprint', 'Engineering sprint', 'Distribution sprint', 'Blog article',
    'Single actionable recommendation', 'Informational update',
    'Completed sprint requiring no decisions', 'Simple ordinary action',
  ]) {
    const line = headings.find((h) => h.endsWith(`. ${name}`));
    assert.ok(line, `scenarios.md must carry the "${name}" scenario as a numbered section`);
  }
  assert.equal((scenarios.match(/\*\*What belongs in Orbit\*\*/g) || []).length, 8);
  assert.equal((scenarios.match(/\*\*Where\*\*/g) || []).length, 8);
  assert.equal((scenarios.match(/\*\*How the person interacts\*\*/g) || []).length, 8);
  assert.equal((scenarios.match(/\*\*Avoid\*\*/g) || []).length, 8);
  assert.match(scenarios, /An Artifact for the report or the completion report/);
  assert.match(scenarios, /Sending, posting, submitting or emailing anything without explicit per-action approval/);
  assert.match(scenarios, /Invented follow-up tasks/);
});

test('the shared guidance carries no credentials, personal paths, or tenant details', () => {
  for (const [name, text] of [['SKILL.md', skill], ['references/scenarios.md', scenarios], ['references/metrics.md', metrics]]) {
    for (const re of [
      /\/home\//, /\bKen\b/, /kenmazaika/i, /notesfromtheloop/i, /dropbox-mirror/i,
      /orbit-objects/, /\/Users\//, /@[A-Za-z0-9-]+\.[A-Za-z]{2,}/,
      /sk-[A-Za-z0-9]{10,}/, /orb_live_/, /pair_[0-9a-f]{16,}/, /BEGIN [A-Z ]*PRIVATE KEY/,
      /Authorization: Bearer/i, /ORBIT_ARTIFACT_BRIDGE_TOKEN/,
      /\.openclaw\/workspace\/Vault/, /01\.03\.11/, /kongming-lantern/i,
    ]) {
      assert.ok(!re.test(text), `${name} must not match ${re}`);
    }
  }
});

test('the orbit skill carries the metrics and Daily Report contract', () => {
  assert.match(skill, /## Metrics and the Daily Report/);
  assert.match(skill, /orbit --version` must be `0\.2\.0` or newer/s);
  assert.match(skill, /orbit\s+metrics\s+track/);
  assert.match(skill, /orbit\s+metrics\s+metric-add/);
  assert.match(skill, /orbit\s+metrics\s+measure/);
  assert.match(skill, /orbit\s+metrics\s+observe/);
  assert.match(skill, /orbit-metrics:<group_id>/);
  assert.match(skill, /best post/);
  assert.match(skill, /Never invent a value and never store 0/);
  assert.match(skill, /pause\|resume\|retire/);
  assert.match(skill, /references\/metrics\.md/);
  assert.match(skill, /one registry and one setup flow/);

  // The reference is the complete contract the prompt points at.
  assert.match(metrics, /0\.2\.0/);
  assert.match(metrics, /supports_metrics/);
  assert.match(metrics, /orbit\s+metrics\s+list/);
  assert.match(metrics, /orbit\s+metrics\s+show/);
  assert.match(metrics, /orbit\s+metrics\s+track/);
  assert.match(metrics, /orbit\s+metrics\s+metric-add/);
  assert.match(metrics, /orbit\s+metrics\s+measure/);
  assert.match(metrics, /orbit\s+metrics\s+observe/);
  assert.match(metrics, /orbit\s+metrics\s+pause\s+<group>/);
  assert.match(metrics, /orbit\s+metrics\s+resume\s+<group>/);
  assert.match(metrics, /orbit\s+metrics\s+retire\s+<group>/);
  assert.match(metrics, /orbit\s+report\s+show/);
  assert.match(metrics, /orbit-metrics:<group_id>/);
  assert.match(metrics, /partial/i);
  assert.match(metrics, /needs_access/);
  assert.match(metrics, /never invent a value/i);
  assert.match(metrics, /never store 0/i);
  assert.match(metrics, /needs_input/);
  assert.match(metrics, /One setup flow for UI and conversation/);
});

test('the skill introduces no retired workflow names', () => {
  const forbidden = [
    /wfdef_personal-strategist/i, /wfdef_curiosity-loop/i, /wfdef_quick-wins/i, /wfdef_papercut-finder/i,
    /personal.strategist/i, /curiosity.loop/i, /quick.wins/i, /papercut.finder/i,
  ];
  for (const re of forbidden) {
    assert.ok(!re.test(skill), `SKILL.md must not name a retired workflow (${re})`);
    assert.ok(!re.test(metrics), `references/metrics.md must not name a retired workflow (${re})`);
  }
});

test('the skill stays loadable in one read; the long material lives in references', () => {
  const lines = skill.split('\n').length;
  assert.ok(lines <= 420, `SKILL.md is ${lines} lines; move detail into references/ instead`);
  assert.ok(scenarios.split('\n').length <= 320, 'scenarios.md should remain a reference, not a manual');
});
