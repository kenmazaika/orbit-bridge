/**
 * Executes the result-delivery contract against an injected implementation.
 *
 * The hosted edition vendors `result-delivery.mjs` byte-for-byte, and both editions run
 * `parity/result-delivery.cases.json` through this probe, so "the two bridges deliver
 * results the same way" is an executable statement rather than a claim about similar
 * code. A case is a scripted transport plus the outcome the core must produce; the
 * expected outcomes live in the corpus and are regenerated only by
 * `scripts/export-result-delivery-cases.mjs`.
 *
 * The probe touches no network and no real state directory: every outbox is a fresh
 * temporary directory the caller owns.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const silent = { log() {}, warn() {}, error() {} };

function scriptedTransport(core, testCase, state) {
  return async (path, opts = {}) => {
    if (opts.method === 'POST') {
      state.posted.push(opts.body);
      const step = testCase.script[state.attempts] ?? 'ok';
      state.attempts += 1;
      if (step === 'ok') return { ok: true };
      if (step === 'duplicate') return { ok: true, duplicate: true };
      if (step === 'transport') throw new core.TransportFailure('connect ECONNREFUSED');
      if (step === 'timeout') throw new core.TransportFailure('POST timed out', { code: 'transport_timeout' });
      if (step.startsWith('refused:')) throw core.httpFailure('POST', path, Number(step.split(':')[1]), 'refused');
      throw new Error(`unknown script step: ${step}`);
    }
    // The session read used for reconciliation. `reconcileAfter` models a server that
    // committed the result before the response was lost.
    return testCase.reconcileAfter
      ? { lastAction: { id: testCase.actionId ?? 'act_1', status: 'completed' } }
      : { lastAction: null };
  };
}

function refusedFiles(dir) {
  try { return readdirSync(dir).filter((name) => name.endsWith('.refused.json')).length; } catch { return 0; }
}

export async function runResultDeliveryCase(core, testCase, { root } = {}) {
  const base = root || mkdtempSync(join(tmpdir(), 'orbit-delivery-case-'));
  const own = !root;
  const dir = join(base, testCase.id ?? 'case');
  mkdirSync(dir, { recursive: true });
  const state = { posted: [], attempts: 0 };
  const request = scriptedTransport(core, testCase, state);
  const outbox = new core.ResultOutbox(join(dir, 'outbox'), { environment: testCase.environment ?? null });
  for (const entry of testCase.spooledBefore || []) outbox.put(entry.id, entry);

  const outcome = {};
  try {
    if ((testCase.op || 'deliver') === 'flush') {
      const delivered = await core.flushResultOutbox(request, outbox, {
        log: silent, requestTimeout: testCase.options?.requestTimeout ?? 100,
      });
      Object.assign(outcome, {
        delivered,
        posts: state.posted.length,
        spooled: outbox.entries().length,
        refused: refusedFiles(join(dir, 'outbox')),
        error: null,
      });
    } else if (testCase.op === 'report') {
      const reported = await core.reportActionFailure(
        request, testCase.actionId ?? 'act_1', 'boom', 'claim-token',
        { log: silent, attempts: testCase.options?.attempts ?? 2, requestTimeout: 100, retryDelayMs: 10 },
      );
      Object.assign(outcome, {
        reported,
        posts: state.posted.length,
        bodies: state.posted,
        error: null,
      });
    } else {
      let result = null;
      let error = null;
      try {
        result = await core.deliverResult(request, '/work/work_1/agent-result', testCase.body ?? {
          actionId: testCase.actionId ?? 'act_1', reply: 'finished', token: 'claim-token',
        }, {
          actionId: testCase.actionId ?? 'act_1', workId: 'work_1', outbox, log: silent,
          ...(testCase.options || {}),
        });
      } catch (thrown) { error = thrown; }
      Object.assign(outcome, {
        attempts: result?.attempts ?? error?.attempts ?? state.attempts,
        retried: Boolean(result?.retried),
        reconciled: Boolean(result?.reconciled),
        posts: state.posted.length,
        sameBody: state.posted.every((body) => JSON.stringify(body) === JSON.stringify(state.posted[0])),
        spooled: outbox.entries().length,
        error: error ? {
          code: error.code ?? null,
          status: error.status ?? null,
          transport: Boolean(error.transport),
          retryable: Boolean(error.retryable),
          spooled: Boolean(error.spoolPath),
        } : null,
      });
    }
  } finally {
    if (own) rmSync(base, { recursive: true, force: true });
  }
  return outcome;
}

export function loadResultDeliveryCorpus(url) {
  return JSON.parse(readFileSync(url, 'utf8'));
}
