// The parser is the wire contract. `parity/cases.json` is its executable form: every
// case is an input plus the exact object `agentPayload()` must return. The corpus also
// pins the parser's git blob, so editing the parser without regenerating the corpus
// fails here — that is the point. Regenerate with:
//
//   node scripts/export-parity-cases.mjs
//
// ...then copy `parity/cases.json` to the hosted edition
// (`orbit-cloud/tests/fixtures/bridge-parity/cases.json`) in the same change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPayload } from '../agent-payload.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const corpus = JSON.parse(readFileSync(join(root, 'parity', 'cases.json'), 'utf8'));
const parserBytes = readFileSync(join(root, 'agent-payload.mjs'));

const gitBlobSha1 = (bytes) => createHash('sha1')
  .update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('the corpus pins the parser it was generated from', () => {
  assert.equal(corpus.format, 1);
  assert.equal(gitBlobSha1(parserBytes), corpus.source.blobSha1,
    'agent-payload.mjs changed without regenerating parity/cases.json');
});

test('the corpus has cases, and every name is unique', () => {
  assert.ok(corpus.cases.length >= 25, `expected a substantial corpus, got ${corpus.cases.length}`);
  const names = new Set(corpus.cases.map((c) => c.name));
  assert.equal(names.size, corpus.cases.length, 'duplicate case names');
});

for (const testCase of corpus.cases) {
  test(`parity corpus: ${testCase.name}`, () => {
    let input;
    if (testCase.fixture) {
      input = readFileSync(join(root, 'fixtures', testCase.fixture), 'utf8');
      assert.equal(sha256(input), testCase.fixtureSha256,
        `fixture ${testCase.fixture} changed without regenerating the corpus`);
    } else {
      assert.equal(typeof testCase.input, 'string', 'a case needs a fixture or inline input');
      input = testCase.input;
    }
    assert.deepEqual(agentPayload(input), testCase.expected);
  });
}
