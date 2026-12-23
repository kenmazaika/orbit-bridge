// The parser is the boundary between a runtime's transport and the person reading the
// answer. These tests use captured runtime output (see fixtures/README.md), including the
// v2 envelope that reached the chat pane, so the defect cannot come back unnoticed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agentPayload, scanJsonObjects, redactSecrets, MAX_REPLY_CHARS } from '../agent-payload.mjs';

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

test('a real OpenClaw exec envelope yields its final reply', () => {
  const out = agentPayload(fixture('real-openclaw-exec-envelope.json'));
  assert.equal(out.reply, 'ready');
  assert.equal(out.final, undefined, 'transport fields never leave the parser');
  assert.equal(out.usage, undefined);
  assert.equal(out.costUsd, undefined);
});

test('a real OpenClaw Gateway envelope yields result.payloads[0].text', () => {
  const out = agentPayload(fixture('real-openclaw-gateway-envelope.json'));
  assert.equal(out.reply, 'ready');
  assert.equal(out.result, undefined);
});

test('a real OpenClaw error envelope fails instead of becoming chat text', () => {
  const out = agentPayload(fixture('real-openclaw-error-envelope.json'));
  assert.equal(out.reply, '');
  assert.equal(out.unreadable, true);
  assert.match(out.reason, /JSON without a readable reply|partial/);
  assert.ok(!JSON.stringify(out).includes('api.openai.com'), 'no endpoint leaks');
  assert.ok(!JSON.stringify(out).includes('cf-ray'));
});

test('a real envelope whose inner contract is malformed still recovers the reply', () => {
  const out = agentPayload(fixture('real-openclaw-malformed-final-envelope.json'));
  assert.equal(out.recovered, true);
  assert.match(out.reply, /^Plan is ready — it's a three-sentence explanation/);
  assert.equal(out.plan, undefined, 'malformed machine fields are not half-applied');
  assert.ok(!out.reply.includes('"plan"'));
  assert.ok(!JSON.stringify(out).includes('remaining'));
});

test('a real Hermes JSON answer is forwarded whole', () => {
  const out = agentPayload(fixture('real-hermes-json-reply.txt'));
  assert.equal(out.reply, 'ready');
});

test('real Hermes prose stays prose with its Markdown intact', () => {
  const raw = fixture('real-hermes-prose.txt');
  const out = agentPayload(raw);
  assert.equal(out.reply, raw.trim());
  assert.match(out.reply, /`systemctl --user status <unit>`/);
});

test('the v2 partial fenced envelope recovers exactly the human reply', () => {
  const out = agentPayload(fixture('obs-01-partial-fenced-envelope.txt'));
  assert.equal(out.recovered, true);
  assert.equal(out.reply.length, 883, 'the 883-character reply, not the 3652-character envelope');
  assert.ok(out.reply.startsWith('Read the brief and checked it end to end.'));
  assert.ok(!out.reply.includes('```'), 'no code fence');
  assert.ok(!out.reply.includes('"plan"'), 'no machine fields');
  assert.ok(!out.reply.includes('"state"'));
});

test('the envelope that reached the chat pane is recovered the same way', () => {
  const out = agentPayload(fixture('obs-02-chat-visible.txt'));
  assert.equal(out.recovered, true);
  assert.equal(out.reply.length, 883);
  assert.ok(!out.reply.trimStart().startsWith('{'));
});

test('a partial envelope with a credential recovers the reply and redacts the secret', () => {
  const out = agentPayload(fixture('hermes-partial-envelope-with-secret.txt'));
  assert.equal(out.reply, 'Read the brief and checked it end to end.');
  assert.ok(!JSON.stringify(out).includes('orb_live_'));
  assert.ok(!JSON.stringify(out).includes('Bearer'));
});

test('two JSON objects: the later answer wins, the progress object is ignored', () => {
  const out = agentPayload(fixture('openclaw-two-objects.txt'));
  assert.equal(out.reply, 'Drafted it in the artifact.');
  assert.equal(out.state, 'awaiting_feedback');
});

test('a diagnostic prefix does not become the answer', () => {
  const out = agentPayload(fixture('openclaw-diagnostic-prefix.txt'));
  assert.equal(out.reply, 'Drafted it in the artifact.');
});

test('a Gateway envelope (derived) parses through result.payloads', () => {
  const out = agentPayload(fixture('openclaw-gateway-envelope.json'));
  assert.equal(out.reply, 'Drafted it in the artifact.');
  assert.equal(out.result.summary, 'Draft saved');
});

test('a fenced or prefaced contract still parses with its plan', () => {
  const out = agentPayload(fixture('hermes-fenced-valid.txt'));
  assert.equal(out.reply, 'Two lines.\n\nSecond line.');
  assert.equal(out.plan.goal, 'g');
});

test('a timestamped diagnostic plus prose plus a contract still parses', () => {
  const out = agentPayload(fixture('hermes-diagnostic-and-object.txt'));
  assert.equal(out.reply, 'The arithmetic reconciles.');
  assert.equal(out.state, 'awaiting_direction');
});

test('a contract object with no reply is a failed turn, not a chat blob', () => {
  const out = agentPayload('{"artifact":{"title":"t","markdown":"m"}}');
  assert.equal(out.reply, '');
  assert.equal(out.unreadable, true);
});

test('a reply that legitimately contains braces and backticks is preserved', () => {
  const reply = 'Use `{"reply":"x"}` as the shape, then call ```npm test```.';
  const out = agentPayload(`{"reply":${JSON.stringify(reply)},"state":"awaiting_feedback"}`);
  assert.equal(out.reply, reply);
});

test('a very long reply is capped with an explicit notice, never silently dropped', () => {
  const out = agentPayload(JSON.stringify({ reply: 'z'.repeat(MAX_REPLY_CHARS + 25) }));
  assert.equal(out.truncated, true);
  assert.equal(out.fullLength, MAX_REPLY_CHARS + 25);
  assert.ok(out.reply.length > MAX_REPLY_CHARS);
  assert.match(out.reply, /truncated here at 60000/);
});

test('an unterminated reply field still returns the substantive text with a notice', () => {
  const out = agentPayload('{"reply":"The numbers reconcile and the date is a Tuesday, but the object');
  assert.equal(out.recovered, true);
  assert.match(out.reply, /^The numbers reconcile/);
  assert.match(out.reply, /cut off mid-message/);
});

// D38: the outer object can be one brace short while the artifact object inside it is
// complete. Dropping it turned a delivered document into a promise. Only a *complete*
// artifact is recovered; a half-written one is still refused.
test('a complete artifact is recovered from an object that never closed', () => {
  const raw = '{"reply":"Drafted it — saved in the artifact.","artifact":{"title":"Brief","markdown":"# Brief\\n\\nThe whole text."}';
  const out = agentPayload(raw);
  assert.equal(out.recovered, true);
  assert.match(out.reply, /Drafted it/);
  assert.equal(out.artifact.title, 'Brief');
  assert.equal(out.artifact.markdown, '# Brief\n\nThe whole text.');
});

test('a truncated artifact object is not half-recovered', () => {
  const raw = '{"reply":"Drafted it — saved in the artifact.","artifact":{"title":"Brief","markdown":"# Brief\\n\\nThe whol';
  const out = agentPayload(raw);
  assert.equal(out.recovered, true);
  assert.match(out.reply, /Drafted it/);
  assert.equal(out.artifact, undefined, 'an incomplete document is not a document');
});


test('empty output is a typed failure, not an empty successful answer', () => {
  assert.deepEqual(agentPayload('   \n\t '), { reply: '', unreadable: true, reason: 'empty output' });
});

test('braces inside JSON strings do not confuse the object scanner', () => {
  const text = '{"reply":"a } b { c","plan":{"x":"}"}}';
  assert.equal(scanJsonObjects(text).length, 1);
  assert.equal(agentPayload(text).reply, 'a } b { c');
});

test('credential shapes are redacted from prose and replies', () => {
  const raw = 'token orb_live_abcdefgh and sk-abcdefgh1234 plus Authorization: Bearer abcdefghijklmnop';
  const red = redactSecrets(raw);
  assert.ok(!red.includes('orb_live_abcdefgh'));
  assert.ok(!red.includes('sk-abcdefgh1234'));
  assert.ok(!red.includes('abcdefghijklmnop'));
});

// The j3792e17 journey captured a clean OpenClaw envelope whose `final` was ordinary prose
// ("pong") - the first real conversational reply a new install makes. The parser treated the
// outer envelope as structured output and failed the turn: empty reply, exit 1. The fixture is
// the captured 537-character stdout reconstructed from the same run's post-fix ping envelope
// (only the two `final`/`payloads` strings differ: ready -> pong). See fixtures/README.md.
test('j3792e17: ordinary prose inside a valid OpenClaw envelope is the reply', () => {
  const raw = fixture('j3792e17-openclaw-prose-final.json');
  // The archived failure records a 537-character stdout; this reconstruction from the same
  // run's post-fix envelope is within a character (the usage counters differ by one digit).
  assert.ok(Math.abs(raw.trimEnd().length - 537) <= 2, `captured shape, got ${raw.trimEnd().length} chars`);
  assert.match(raw, /"final": "pong"/);
  assert.match(raw, /"ok": true/);
  const out = agentPayload(raw);
  assert.equal(out.reply, 'pong');
  assert.equal(out.unreadable, undefined);
  assert.equal(out.ok, undefined, 'transport fields never leave the parser');
  assert.equal(out.status, undefined);
  assert.equal(out.usage, undefined);
  assert.equal(out.sessionId, undefined);
});

test('Markdown inside a valid OpenClaw envelope stays Markdown', () => {
  const raw = fixture('openclaw-markdown-final.json');
  const out = agentPayload(raw);
  assert.equal(out.reply, JSON.parse(raw).final);
  assert.match(out.reply, /^# Pong/m);
  assert.match(out.reply, /- ordinary prose survives/);
});

test('prose that quotes the contract in inline code stays prose', () => {
  const text = 'Use `{"reply":"x"}` when the prompt asks for JSON.';
  const raw = JSON.stringify({ ok: true, status: 'ok', final: text, payloads: [{ text }] });
  assert.equal(agentPayload(raw).reply, text);
});

test('a prefaced fenced contract inside an envelope is still parsed', () => {
  const text = 'Here is the object:\n```json\n{"reply":"Drafted.","plan":{"goal":"g"}}\n```';
  const raw = JSON.stringify({ ok: true, status: 'ok', final: text, payloads: [{ text }] });
  const out = agentPayload(raw);
  assert.equal(out.reply, 'Drafted.');
  assert.equal(out.plan.goal, 'g');
});

test('an envelope with several output records reports the final answer, not an earlier record', () => {
  const out = agentPayload(fixture('openclaw-multiple-payloads.json'));
  assert.equal(out.reply, 'Final answer: the launch date is March 9, 2027.');
  assert.ok(!out.reply.startsWith('Working on it'), 'the progress record is not the answer');
});

test('a valid envelope with no text is an empty failure, not a successful empty reply', () => {
  const out = agentPayload(fixture('openclaw-empty-final.json'));
  assert.equal(out.reply, '');
  assert.equal(out.unreadable, true);
});

test('a runtime error envelope with a prose final still fails and never leaks the error text', () => {
  const out = agentPayload(fixture('openclaw-runtime-error-with-prose-final.json'));
  assert.equal(out.reply, '');
  assert.equal(out.unreadable, true);
  assert.equal(out.runtimeError, true);
  assert.match(out.reason, /runtime error/i);
  assert.ok(!JSON.stringify(out).includes('sk-abcdefghijklmnop1234'), 'no credential leaks');
  assert.ok(!JSON.stringify(out).includes('api.openai.com'), 'no endpoint leaks');
  assert.ok(!JSON.stringify(out).includes('Bearer'), 'no auth header leaks');
});

test('both adapters parse the model answer instead of re-wrapping it', () => {
  for (const file of ['../agent-openclaw.mjs', '../agent-hermes.mjs']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(src, /agentPayload\(/, `${file} must parse the model answer`);
    assert.doesNotMatch(src, /JSON\.stringify\(\{ reply: (clean|reply) \}\)/, `${file} must not re-wrap the text`);
    assert.match(src, /saveRawOutput\(/, `${file} must preserve unreadable output on disk`);
  }
});

// Regression (2026-12-08): a completed contract whose reply contains literal newlines
// (the double-decoded envelope seen in production) was cut at the first paragraph break
// and labelled "cut off", while the transcript showed stopReason "stop". The whole reply
// and the brief must survive, and no truncation warning may be emitted.
const MULTILINE_REPLY = [
  'First paragraph states the finding plainly and ends with a period.',
  '',
  'Second paragraph keeps **markdown**, a "quoted phrase", a backslash \\ path, and unicode — café, ✓, 日本語.',
  '',
  'Third paragraph closes the answer without trailing whitespace.',
].join('\n');

test('a complete contract with literal newlines keeps every paragraph and its brief', () => {
  const out = agentPayload(fixture('double-decoded-multiline-reply.json'));
  assert.equal(out.reply, MULTILINE_REPLY);
  assert.ok(!out.reply.includes('cut off'), 'a completed reply must not claim truncation');
  assert.deepEqual(out.brief, {
    angle: 'sanitized fixture',
    decisions: [{ text: 'keep both paragraphs', status: 'established' }],
  });
});

test('a multiline contract nested in payloads is extracted whole', () => {
  const out = agentPayload(fixture('multiline-reply-in-payloads.json'));
  assert.equal(out.reply, ['Alpha paragraph.', '', 'Beta paragraph with **bold**, "quotes", a \\ path and ✓.', '', 'Gamma paragraph.'].join('\n'));
  assert.ok(!out.reply.includes('cut off'));
  assert.deepEqual(out.brief, { angle: 'payloads fixture' });
});

test('a genuinely truncated contract is still reported as cut off', () => {
  const out = agentPayload(fixture('truncated-contract.json'));
  assert.equal(out.recovered, true);
  assert.equal(out.reply, 'Half a sentence that just stops\n\n_[The agent\'s reply was cut off mid-message.]_');
});

// K04 D3 / K05 ActionItem contract: `plan.items` and `result.items` are optional and
// agent-authored. The parser forwards what matches the contract and drops what does
// not, so a new agent against an old bridge or an old agent against a new prompt never
// breaks a turn or forwards a guessed status.
test('a payload without plan.items or result.items passes through unchanged', () => {
  const plan = { goal: 'g', rationale: 'r', steps: [{ title: 's', detail: 'd', status: 'pending' }] };
  const result = { summary: 'done', verified: ['v'], links: [] };
  const out = agentPayload(JSON.stringify({ reply: 'Ready.', plan, result, state: 'awaiting_feedback' }));
  assert.equal(out.reply, 'Ready.');
  assert.deepEqual(out.plan, plan);
  assert.deepEqual(out.result, result);
  assert.equal(out.state, 'awaiting_feedback');
});

test('plan.items keeps valid contract items and drops malformed rows', () => {
  const out = agentPayload(JSON.stringify({
    reply: 'Planned.',
    plan: {
      goal: 'Approve the batch',
      steps: [],
      items: [
        { id: 'B1-01', label: 'Fix one', disposition: 'included' },
        { id: 'B1-02', label: 'Hold two', disposition: 'conditional', requires: ['B1-01'], status: 'PENDING' },
        { id: 'B1-03', label: 'Skip three', disposition: 'excluded' },
        { id: '', label: 'no id' },
        { label: 'no id at all' },
        { id: 'B1-04', label: 'unknown status', status: 'in-progress' },
        { id: 'B1-05', label: 'non-string status', status: 7 },
        { id: 42, label: 'numeric id' },
        'junk',
        null,
        ['B1-06'],
      ],
    },
  }));
  assert.equal(out.plan.goal, 'Approve the batch');
  assert.deepEqual(out.plan.items, [
    { id: 'B1-01', label: 'Fix one', disposition: 'included' },
    { id: 'B1-02', label: 'Hold two', disposition: 'conditional', requires: ['B1-01'], status: 'pending' },
    { id: 'B1-03', label: 'Skip three', disposition: 'excluded' },
  ]);
});

test('result.items requires a contract status and keeps note and other fields', () => {
  const out = agentPayload(JSON.stringify({
    reply: 'Executed the approved items.',
    result: {
      summary: 'Executed',
      verified: ['tests'],
      links: [],
      items: [
        { id: 'B1-01', status: 'done', note: 'wrote the test' },
        { id: 'B1-02', status: 'FAILED' },
        { id: 'B1-03', status: 'skipped' },
        { id: 'B1-04' },
        { id: 'B1-05', status: 'unknown' },
        { status: 'done' },
        'junk',
      ],
    },
  }));
  assert.equal(out.reply, 'Executed the approved items.');
  assert.equal(out.result.summary, 'Executed');
  assert.deepEqual(out.result.items, [
    { id: 'B1-01', status: 'done', note: 'wrote the test' },
    { id: 'B1-02', status: 'failed' },
    { id: 'B1-03', status: 'skipped' },
  ]);
});

test('a non-list items field is removed rather than forwarded', () => {
  const out = agentPayload(JSON.stringify({
    reply: 'Planned.',
    plan: { goal: 'g', steps: [], items: 9 },
    result: { summary: 's', items: { B1: 'done' } },
    state: 'awaiting_direction',
  }));
  assert.equal(out.plan.goal, 'g');
  assert.equal('items' in out.plan, false);
  assert.equal(out.result.summary, 's');
  assert.equal('items' in out.result, false);
});

test('empty or null items and a null result never throw', () => {
  const out = agentPayload(JSON.stringify({ reply: 'ok', plan: { goal: 'g', items: null }, result: null }));
  assert.equal(out.plan.goal, 'g');
  assert.equal('items' in out.plan, false);
  assert.equal(out.result, null);
  const empty = agentPayload(JSON.stringify({ reply: 'ok', plan: { goal: 'g', items: [] }, result: { items: [] } }));
  assert.deepEqual(empty.plan.items, []);
  assert.deepEqual(empty.result.items, []);
});
