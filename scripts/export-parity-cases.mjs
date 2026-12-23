#!/usr/bin/env node
// Export the authoritative parser's behaviour into `parity/cases.json`.
//
// `agent-payload.mjs` is the wire contract between a runtime's transport and the
// person reading the answer. The hosted edition vendors this exact file, and both
// editions must agree on every case below. This script is the only supported way to
// change the corpus:
//
//   node scripts/export-parity-cases.mjs
//   cp parity/cases.json ~/orbit-cloud/tests/fixtures/bridge-parity/cases.json
//
// The corpus pins the parser's git blob SHA-1, so a parser edit that does not
// regenerate the corpus fails that edition's own test. A regenerated corpus that is
// not copied to the hosted edition fails the hosted test. That is the drift gate.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPayload } from '../agent-payload.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const parserPath = join(root, 'agent-payload.mjs');
const fixturesDir = join(root, 'fixtures');
const outPath = join(root, 'parity', 'cases.json');

/** Git's object id for a file: sha1("blob <len>\0" + bytes). */
function gitBlobSha1(bytes) {
  const header = Buffer.from(`blob ${bytes.length}\0`);
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// Inline cases cover the shapes the parser must recover or refuse; fixtures below are
// real captured runtime output. Keep these additive: a case removed from the corpus is
// a contract change, not a test cleanup.
const INLINE = {
  'empty-output': '   \n\t ',
  'contract-without-a-reply': '{"artifact":{"title":"t","markdown":"m"}}',
  'reply-containing-braces-and-backticks':
    '{"reply":"Use `{\\"reply\\":\\"x\\"}` as the shape, then call ```npm test```.","state":"awaiting_feedback"}',
  'unterminated-reply':
    '{"reply":"The numbers reconcile and the date is a Tuesday, but the object',
  'complete-artifact-in-an-unclosed-object':
    '{"reply":"Drafted it — saved in the artifact.","artifact":{"title":"Brief","markdown":"# Brief\\n\\nThe whole text."}',
  'truncated-artifact-in-an-unclosed-object':
    '{"reply":"Drafted it — saved in the artifact.","artifact":{"title":"Brief","markdown":"# Brief\\n\\nThe whol',
  'bare-prose-is-an-answer':
    'The deploy is healthy. Nothing else is needed from you.',
  'prose-quoting-the-contract-in-inline-code': JSON.stringify({
    ok: true,
    status: 'ok',
    final: 'Use `{"reply":"x"}` when the prompt asks for JSON.',
    payloads: [{ text: 'Use `{"reply":"x"}` when the prompt asks for JSON.' }],
  }),
  'prefaced-fenced-contract-in-an-envelope': JSON.stringify({
    ok: true,
    status: 'ok',
    final: 'Here is the object:\n```json\n{"reply":"Drafted.","plan":{"goal":"g"}}\n```',
    payloads: [{ text: 'Here is the object:\n```json\n{"reply":"Drafted.","plan":{"goal":"g"}}\n```' }],
  }),
  'runtime-error-envelope-with-a-prose-final': JSON.stringify({
    ok: false,
    status: 'error',
    error: { message: 'provider failed: 401 api.openai.com/v1/responses cf-ray=abc123' },
    final: 'provider failed: 401 api.openai.com/v1/responses cf-ray=abc123',
    payloads: [{ text: 'provider failed: 401 api.openai.com/v1/responses cf-ray=abc123' }],
  }),
  'plan-items-sanitized': JSON.stringify({
    reply: 'Planned.',
    plan: {
      goal: 'Approve the batch',
      steps: [],
      items: [
        { id: 'B1-01', label: 'Fix one', disposition: 'included' },
        { id: 'B1-02', label: 'Hold two', disposition: 'conditional', requires: ['B1-01'], status: 'PENDING' },
        { id: '', label: 'no id' },
        { id: 'B1-04', label: 'unknown status', status: 'in-progress' },
        'junk',
      ],
    },
  }),
  'result-items-sanitized': JSON.stringify({
    reply: 'Executed the approved items.',
    result: {
      summary: 'Executed',
      items: [
        { id: 'B1-01', status: 'done', note: 'wrote the test' },
        { id: 'B1-02', status: 'failed' },
        { id: 'B1-04' },
        { id: 'B1-05', status: 'unknown' },
      ],
    },
  }),
  'plan-items-not-a-list': JSON.stringify({
    reply: 'Planned.',
    plan: { goal: 'g', steps: [], items: 9 },
    result: { summary: 's', items: { B1: 'done' } },
  }),
};

const cases = [];

for (const name of readdirSync(fixturesDir).sort()) {
  if (name === 'README.md' || name.startsWith('.')) continue;
  const text = readFileSync(join(fixturesDir, name), 'utf8');
  cases.push({
    name: `fixture:${name}`,
    fixture: name,
    fixtureSha256: sha256(text),
    expected: agentPayload(text),
  });
}

for (const [name, input] of Object.entries(INLINE)) {
  cases.push({ name: `inline:${name}`, input, expected: agentPayload(input) });
}

const parserBytes = readFileSync(parserPath);
const corpus = {
  format: 1,
  source: {
    repo: 'kenmazaika/orbit-bridge',
    path: 'agent-payload.mjs',
    blobSha1: gitBlobSha1(parserBytes),
  },
  generatedBy: 'scripts/export-parity-cases.mjs',
  note: 'The parser in this corpus is authoritative. Vendored byte-for-byte by the hosted edition; regenerate and copy after ANY change to agent-payload.mjs.',
  cases,
};

writeFileSync(outPath, `${JSON.stringify(corpus, null, 2)}\n`);
console.log(`wrote ${outPath}: ${cases.length} cases, parser blob ${corpus.source.blobSha1}`);
