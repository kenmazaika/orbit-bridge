#!/usr/bin/env node
// Regenerate parity/result-delivery.cases.json from the delivery core.
//
// The case *intent* (the scripted transport and the settings) lives here; the expected
// outcome is recorded by running the probe, exactly as scripts/export-parity-cases.mjs
// records the parser's output. Regenerating is the only supported way to change the
// delivery contract, and both editions then run the same corpus.
//
// Usage: node scripts/export-result-delivery-cases.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runResultDeliveryCase } from '../parity/result-delivery-probe.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const modulePath = join(root, 'result-delivery.mjs');
const core = await import(pathToFileURL(modulePath).href);

const options = { attempts: 3, retryBaseMs: 10, holdMs: 5000, requestTimeout: 50 };
const spooled = (id, overrides = {}) => ({
  id,
  path: '/work/work_1/agent-result',
  body: { actionId: id, reply: 'finished', token: 'claim-token' },
  ...overrides,
});

const cases = [
  {
    id: 'deliver-retries-transport-failures-then-succeeds',
    script: ['transport', 'transport', 'ok'],
    options,
  },
  {
    id: 'deliver-is-bounded-and-spools-when-every-attempt-times-out',
    script: ['timeout', 'timeout', 'timeout'],
    options,
  },
  {
    id: 'deliver-reconciles-a-committed-result-without-reposting',
    script: ['timeout'],
    reconcileAfter: true,
    options,
  },
  {
    id: 'deliver-accepts-an-idempotent-duplicate-after-a-lost-reply',
    script: ['timeout', 'duplicate'],
    options: { ...options, attempts: 2 },
  },
  {
    id: 'deliver-does-not-retry-a-definitive-refusal',
    script: ['refused:409'],
    options,
  },
  {
    id: 'deliver-retries-a-transient-5xx',
    script: ['refused:503', 'ok'],
    options,
  },
  {
    id: 'flush-leaves-another-environments-entry-in-place',
    op: 'flush',
    spooledBefore: [spooled('act_staging', { environment: 'staging' })],
    options,
  },
  {
    id: 'flush-quarantines-an-entry-orbit-refuses',
    op: 'flush',
    spooledBefore: [spooled('act_refused')],
    script: ['refused:409'],
    options,
  },
  {
    id: 'flush-keeps-an-entry-the-wire-cannot-deliver',
    op: 'flush',
    spooledBefore: [spooled('act_offline')],
    script: ['transport'],
    options,
  },
  {
    id: 'report-failure-is-bounded-and-reports-it-was-not-delivered',
    op: 'report',
    script: ['transport', 'transport'],
    options: { attempts: 2, requestTimeout: 50 },
  },
  {
    id: 'report-failure-recovers-on-the-second-attempt',
    op: 'report',
    script: ['transport', 'ok'],
    options: { attempts: 2, requestTimeout: 50 },
  },
];

const recorded = [];
for (const testCase of cases) {
  const expect = await runResultDeliveryCase(core, testCase);
  recorded.push({ ...testCase, expect });
}

const corpus = {
  version: 1,
  module: 'result-delivery.mjs',
  moduleSha256: createHash('sha256').update(readFileSync(modulePath)).digest('hex'),
  cases: recorded,
};
writeFileSync(join(root, 'parity', 'result-delivery.cases.json'), `${JSON.stringify(corpus, null, 2)}\n`);
console.log(`wrote parity/result-delivery.cases.json (${recorded.length} cases)`);
