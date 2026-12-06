// The delivery contract, executable. `parity/result-delivery.cases.json` pins the
// outcome of every delivery scenario (retry, deadline, reconciliation, refusal, outbox
// environment, failure report). Both editions run this same corpus against their own
// copy of result-delivery.mjs, and the hosted copy is byte-identical, so a change to one
// edition's delivery behaviour cannot land silently.
//
// Regenerating the corpus is the only supported way to change the contract:
//   node scripts/export-result-delivery-cases.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runResultDeliveryCase } from '../parity/result-delivery-probe.mjs';

const moduleUrl = new URL('../result-delivery.mjs', import.meta.url);
const corpus = JSON.parse(readFileSync(new URL('../parity/result-delivery.cases.json', import.meta.url), 'utf8'));
const core = await import(moduleUrl.href);

test('the corpus pins this implementation and every recorded case', async (t) => {
  assert.equal(
    createHash('sha256').update(readFileSync(moduleUrl)).digest('hex'),
    corpus.moduleSha256,
    'result-delivery.mjs changed without regenerating the parity corpus',
  );
  assert.ok(corpus.cases.length >= 10, 'the corpus covers the delivery contract');
  for (const testCase of corpus.cases) {
    await t.test(testCase.id, async () => {
      const outcome = await runResultDeliveryCase(core, testCase);
      assert.deepEqual(outcome, testCase.expect);
    });
  }
});
