/**
 * Result delivery: the last mile of a Work run, shared by both bridge editions.
 *
 * This file is the single implementation of bounded request deadlines, bounded result
 * retry, delivery reconciliation and the durable result outbox. The public reference
 * bridge (`bridge.mjs`) owns it; the hosted fork vendors it byte-for-byte at
 * `orbit-cloud/bin/result-delivery.mjs`, exactly as it already vendors
 * `agent-payload.mjs`. `scripts/check-bridge-parity.mjs` in the hosted repo compares the
 * two copies, so the editions cannot drift.
 *
 * Why it exists: a result POST used to have no deadline. A transient `fetch failed`
 * discarded a finished plan (production `work_f20da8e46804`): the session blocked and
 * the result existed only in the agent session. The transport is not the product, so a
 * transport failure must be retried over the wire — never by re-running the agent — and
 * a result that still cannot be delivered must be kept on disk and named in the failure
 * instead of being reported as an unknown product error.
 *
 * Transport contract (implemented by each edition, not by this file):
 *
 *   request(path, { method, body, timeoutMs, signal }) -> parsed JSON value
 *
 *   - `body` is a JSON-serialisable object; the transport serialises it.
 *   - A timeout or connection failure throws a `TransportFailure`.
 *   - An HTTP refusal throws an Error with `.status` and `.retryable`.
 *
 * The result POST is idempotent per `actionId` on the server, which is what makes a
 * retry after an unknown commit outcome safe.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function positiveMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// A transport failure is not a product failure. The distinction matters because a
// completed result may be retried over the wire (the server is idempotent per
// actionId), while a rejected result must not be.
export class TransportFailure extends Error {
  constructor(message, { code = 'transport_failure', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TransportFailure';
    this.code = code;
    this.transport = true;
    this.retryable = true;
  }
}

/**
 * Classify an HTTP response as a typed failure. 429 and 5xx are transient and may be
 * retried; 408 is a timeout. Every other 4xx is the request's fault: retrying it would
 * duplicate a refusal.
 */
export function httpFailure(method, path, status, detail = '') {
  const error = new Error(`${method} ${path} -> ${status}${detail ? ` ${String(detail).slice(0, 300)}` : ''}`);
  error.status = Number(status) || 0;
  error.retryable = error.status === 408 || error.status === 429 || error.status >= 500;
  return error;
}

/**
 * One deadline for one request, covering BOTH the response and its body read.
 *
 * A server can send headers and then stall the body forever; aborting a fetch does not
 * always interrupt a body already being read. The race is therefore the real guarantee,
 * and the abort signal is what tells the transport to stop work.
 *
 * The returned promise is pre-handled, so a deadline that fires after the request
 * already settled cannot become an unhandled rejection.
 */
export function deadlineGuard({ timeoutMs, label = 'request', signal: external } = {}) {
  const limit = positiveMs(timeoutMs, 20000);
  const controller = new AbortController();
  let expired = false;
  let failDeadline;
  const deadline = new Promise((_, reject) => { failDeadline = reject; });
  deadline.catch(() => {});
  const timer = setTimeout(() => {
    expired = true;
    failDeadline(new TransportFailure(`${label} timed out after ${limit}ms`, { code: 'transport_timeout' }));
    controller.abort();
  }, limit);
  return {
    signal: external ? AbortSignal.any([external, controller.signal]) : controller.signal,
    race: (promise) => Promise.race([promise, deadline]),
    // An abort can surface before the raced deadline rejection. The transport asks this
    // so a timeout is reported as a timeout, not as a generic connection failure.
    timedOut: () => expired,
    clear: () => clearTimeout(timer),
  };
}

/**
 * A durable local outbox for a finished result whose POST could not be accepted.
 * A resume ledger is not enough: it is keyed for resume, not delivery, and holds the
 * parsed result rather than the exact request body. A spooled entry can be re-posted
 * after a bridge restart; the result POST is idempotent per actionId, so a response
 * lost after the server committed is safe to repeat.
 *
 * `environment` is the runtime environment that produced the entry. It is written into
 * every record so a differently named process can never mistake it for its own.
 */
export class ResultOutbox {
  constructor(dir, { environment } = {}) {
    this.dir = dir;
    this.environment = environment ?? null;
  }
  file(id) { return join(this.dir, `${String(id).replace(/[^a-zA-Z0-9._-]/g, '_')}.json`); }
  refusedFile(id) { return this.file(id).replace(/\.json$/, '.refused.json'); }
  put(id, entry) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(id);
    const temp = `${target}.tmp`;
    writeFileSync(temp, JSON.stringify({ id, environment: this.environment, ...entry }, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, target);
    return target;
  }
  entries() {
    let names = [];
    try { names = readdirSync(this.dir); } catch { return []; }
    return names
      .filter((name) => name.endsWith('.json') && !name.endsWith('.refused.json'))
      .sort()
      .map((name) => {
        try { return JSON.parse(readFileSync(join(this.dir, name), 'utf8')); } catch { return null; }
      })
      .filter(Boolean);
  }
  remove(id) { try { unlinkSync(this.file(id)); } catch {} }
  // The server refused the result (stale action, closed session). Keep the bytes on
  // disk for the operator, but stop retrying a request that can never succeed.
  quarantine(id) {
    try { renameSync(this.file(id), this.refusedFile(id)); return this.refusedFile(id); } catch { return null; }
  }
}

/**
 * A timed-out POST has an unknown commit outcome. Ask Orbit before re-posting: the
 * action's own state is the authority, and this is what keeps a committed-but-unreplied
 * result from being written twice. Returns true only for this action, completed.
 */
export async function resultAlreadyApplied(api, workId, actionId, requestTimeout) {
  if (!workId) return false;
  try {
    const state = await api(`/work/${encodeURIComponent(workId)}`, {
      timeoutMs: Math.min(5000, requestTimeout),
    });
    const action = state?.lastAction?.id === actionId ? state.lastAction : null;
    return String(action?.status || '') === 'completed';
  } catch {
    return false;
  }
}

/**
 * Post a finished result. The retry is bounded in both attempts and wall-clock time;
 * each attempt has its own request deadline. A result that still cannot be delivered is
 * spooled and the error says so, so the session records "result not delivered" rather
 * than an unknown product failure.
 */
export async function deliverResult(api, path, body, {
  actionId, workId, outbox, log = console,
  attempts = positiveMs(process.env.ORBIT_BRIDGE_RESULT_ATTEMPTS, 8),
  holdMs = positiveMs(process.env.ORBIT_BRIDGE_RESULT_HOLD_MS, 120000),
  retryBaseMs = positiveMs(process.env.ORBIT_BRIDGE_RESULT_RETRY_BASE_MS, 500),
  requestTimeout = positiveMs(process.env.ORBIT_BRIDGE_RESULT_TIMEOUT_MS, 20000),
} = {}) {
  const started = Date.now();
  let attempt = 0;
  let lastError = null;
  while (attempt < Math.max(1, attempts)) {
    attempt += 1;
    try {
      const applied = await api(path, {
        method: 'POST', body, timeoutMs: requestTimeout,
      });
      outbox?.remove(actionId);
      if (attempt > 1) log.warn(`[${actionId}] result delivered after ${attempt} attempts`);
      return { applied, attempts: attempt, retried: attempt > 1, elapsedMs: Date.now() - started };
    } catch (error) {
      lastError = error;
      if (!error.transport && !error.retryable) throw error;
      // The request may have committed before its response died. Reconcile first; the
      // grace period also lets an in-flight server write finish before we look.
      await sleep(Math.min(5000, Math.max(250, Math.floor(requestTimeout / 4))));
      if (await resultAlreadyApplied(api, workId, actionId, requestTimeout)) {
        outbox?.remove(actionId);
        log.warn(`[${actionId}] result was already applied `
          + `(${error.code || 'transport failure'}); not re-posting`);
        return {
          applied: { ok: true, reconciled: true }, attempts: attempt,
          retried: attempt > 1, reconciled: true, elapsedMs: Date.now() - started,
        };
      }
      const delay = Math.min(8000, Math.max(100, retryBaseMs) * 2 ** (attempt - 1));
      if (attempt >= attempts || Date.now() - started + delay >= holdMs) break;
      log.warn(`[${actionId}] result POST attempt ${attempt}/${attempts} failed `
        + `(${error.code || error.message}); retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
  const spooled = outbox?.put(actionId, {
    path, body, attempts: attempt, createdAt: new Date().toISOString(),
    lastError: lastError?.message || null,
  }) || null;
  const error = new Error(
    `result_delivery_deferred: the agent finished, but its result was not delivered after ${attempt} attempt(s) `
    + `in ${Date.now() - started}ms (${lastError?.code || 'transport_failure'}: ${lastError?.message || 'unknown'}). `
    + (spooled
      ? `The completed result is spooled at ${spooled} and will be re-posted; it was not applied to this session.`
      : 'The completed result was not stored.'),
  );
  error.code = 'result_delivery_deferred';
  error.transport = true;
  error.retryable = true;
  error.actionId = actionId;
  error.spoolPath = spooled;
  error.attempts = attempt;
  throw error;
}

/** Re-post results spooled by an earlier run. Called at startup and while polling. */
export async function flushResultOutbox(api, outbox, {
  log = console, requestTimeout = positiveMs(process.env.ORBIT_BRIDGE_RESULT_TIMEOUT_MS, 20000),
} = {}) {
  const delivered = [];
  for (const entry of outbox.entries()) {
    if (!entry?.id || !entry?.path || !entry?.body) continue;
    // A spooled result belongs to the environment that produced it. Even if a
    // misconfigured ORBIT_BRIDGE_OUTBOX points two environments at one directory, a
    // foreign entry is never posted (or deleted) by the wrong process.
    if ((entry.environment ?? null) !== (outbox.environment ?? null)) {
      log.warn(`[${entry.id}] spooled result belongs to environment ${entry.environment ?? 'unset'}, `
        + `not ${outbox.environment ?? 'unset'}; left in place`);
      continue;
    }
    try {
      const applied = await api(entry.path, {
        method: 'POST', body: entry.body, timeoutMs: requestTimeout,
      });
      outbox.remove(entry.id);
      delivered.push(entry.id);
      log.log(`[${entry.id}] spooled result delivered${applied?.duplicate ? ' (already committed)' : ''}`);
    } catch (error) {
      if (error.transport || error.retryable) {
        log.warn(`[${entry.id}] spooled result still undeliverable (${error.code || error.message}); kept for the next attempt`);
        continue;
      }
      const kept = outbox.quarantine(entry.id);
      log.error(`[${entry.id}] spooled result refused by Orbit (${error.message}); `
        + `${kept ? `kept at ${kept}` : 'kept in the outbox'} — the completed result was not delivered`);
    }
  }
  return delivered;
}

/**
 * Report a failed action. The report is the only thing that tells Orbit a claimed step
 * did not finish; losing it (a transient failure on the failure path) leaves the step
 * claimed until its lease expires. Two bounded attempts, then a loud log line.
 */
export async function reportActionFailure(api, actionId, failure, token, {
  attempts = 2, log = console, requestTimeout = positiveMs(process.env.ORBIT_BRIDGE_RESULT_TIMEOUT_MS, 20000),
  retryable = true, retryDelayMs = 1000,
} = {}) {
  let reported = false;
  for (let attempt = 1; attempt <= Math.max(1, attempts) && !reported; attempt += 1) {
    try {
      await api(`/agent/actions/${encodeURIComponent(actionId)}/fail`, {
        method: 'POST', body: { error: failure, retryable, token }, timeoutMs: requestTimeout,
      });
      reported = true;
    } catch (error) {
      log.error(`[${actionId}] fail update attempt ${attempt}: ${error.message}`);
      if (!error.transport || attempt >= attempts) break;
      await sleep(retryDelayMs);
    }
  }
  return reported;
}
