// D38 root cause: both adapters wrapped the model's answer as {reply: <whole text>}.
// The person saw `{"reply":"…` in the chat and the artifact field never reached the
// bridge, so "put it in an artifact" could only ever produce a promise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { agentPayload } = await import('../agent-payload.mjs');

test('the envelope the prompt asked for is forwarded whole', () => {
  const out = agentPayload('{"reply":"Drafted it.","artifact":{"title":"Supported versions","markdown":"# Drop 3.9"},"state":"awaiting_feedback"}');
  assert.equal(out.reply, 'Drafted it.');
  assert.equal(out.artifact.title, 'Supported versions');
  assert.equal(out.state, 'awaiting_feedback');
});

test('a fenced or prefaced object still parses', () => {
  const out = agentPayload('Here you go:\n```json\n{"reply":"Two lines.","plan":{"goal":"g","steps":[]}}\n```\n');
  assert.equal(out.reply, 'Two lines.');
  assert.equal(out.plan.goal, 'g');
});

test('prose stays prose and is never rewritten', () => {
  const out = agentPayload('  The retry double-sends the digest.  ');
  assert.deepEqual(out, { reply: 'The retry double-sends the digest.' });
});

test('a broken object falls back to the text instead of losing the answer', () => {
  const out = agentPayload('{"reply": "unterminated');
  assert.equal(out.reply, '{"reply": "unterminated');
});

test('an object without a reply is not treated as an answer', () => {
  const out = agentPayload('{"artifact":{"title":"t","markdown":"m"}}');
  assert.equal(out.reply, '{"artifact":{"title":"t","markdown":"m"}}');
});

test('both adapters forward the payload instead of re-wrapping it', () => {
  for (const file of ['../agent-openclaw.mjs', '../agent-hermes.mjs']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(src, /agentPayload\(/, `${file} must parse the model answer`);
    assert.doesNotMatch(src, /JSON\.stringify\(\{ reply: (clean|reply) \}\)/, `${file} must not re-wrap the text`);
  }
});
