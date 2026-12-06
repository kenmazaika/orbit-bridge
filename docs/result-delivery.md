# Result delivery contract

A Work turn is only finished when its result reaches Orbit. The agent's answer exists in
one place at that moment — the bridge's memory — so a result POST that fails, hangs or is
lost is not a retryable "step": it is the whole turn's output.

This document is the contract for that last mile. It is implemented once, in
[`result-delivery.mjs`](../result-delivery.mjs), and vendored byte-for-byte into the hosted
edition (`orbit-cloud/bin/result-delivery.mjs`). Both editions run the same corpus
([`parity/result-delivery.cases.json`](../parity/result-delivery.cases.json)) through the
same probe, and the hosted repo's `npm run check:parity` fails if the copies differ.

## Guarantees

| # | Guarantee | Where it is enforced |
|---|---|---|
| 1 | Every API request has a deadline that also covers the body read | `deadlineGuard`, used by each edition's transport |
| 2 | A finished result is retried in place: bounded attempts, exponential backoff, bounded wall-clock (`ORBIT_BRIDGE_RESULT_*`) | `deliverResult` |
| 3 | A retry never re-runs the agent; it re-posts the completed payload | `deliverResult` (the agent ran before delivery) |
| 4 | A timed-out POST is reconciled against the action's own state before re-posting | `resultAlreadyApplied` |
| 5 | A result that still cannot be delivered is spooled durably, mode 0600, and re-posted at startup and while polling | `ResultOutbox`, `flushResultOutbox` |
| 6 | A definitive refusal (4xx that is not 408/429) is not retried; it is quarantined for a human | `deliverResult`, `ResultOutbox.quarantine` |
| 7 | Failure is typed: `result_delivery_deferred` with the transport code, attempt count and spool path — never a generic product error and never a silent success | `deliverResult` |
| 8 | The failure report itself is retried twice; if it cannot be delivered, that is logged with the spool path | `reportActionFailure` |
| 9 | A spooled result from another runtime environment is never posted or deleted by this process | `ResultOutbox.environment`, `flushResultOutbox` |

The result POST is idempotent per `actionId` on the server, which is what makes a repeat
after an unknown commit outcome safe. The bridge still reconciles first, so a committed
result whose response was lost is not written twice.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `ORBIT_BRIDGE_REQUEST_TIMEOUT_MS` | 20000 | Deadline for any single API request |
| `ORBIT_BRIDGE_RESULT_TIMEOUT_MS` | 20000 | Deadline for one result POST attempt |
| `ORBIT_BRIDGE_RESULT_ATTEMPTS` | 8 | Maximum attempts for one result |
| `ORBIT_BRIDGE_RESULT_HOLD_MS` | 120000 | Wall-clock ceiling for the retry loop |
| `ORBIT_BRIDGE_RESULT_RETRY_BASE_MS` | 500 | Backoff base (doubles per attempt, capped at 8s) |
| `ORBIT_BRIDGE_OUTBOX` | derived from state dir | Override the spool directory |
| `ORBIT_BRIDGE_ENVIRONMENT` | unset | Names the process; scopes the spool and stamps every entry |

## State

The spool lives under the bridge's state directory:

```
~/.local/state/orbit-bridge/outbox/*.json                 # environment unset (legacy path)
~/.local/state/orbit-bridge/<environment>/outbox/*.json   # environment named
```

Each entry is `{id, environment, path, body, attempts, createdAt, lastError}`. `body` is the
exact request body, so a replay cannot differ from the original. Writes are atomic
(temp file + rename) and mode 0600 because the body carries the claim token. A refused
entry is renamed to `*.refused.json` and kept for inspection.

## Failure semantics

* **Transport failure** (`TransportFailure`, `code: transport_timeout` / `transport_failure`)
  — connection refused/reset, DNS, TLS, a stalled body. Retried.
* **Transient HTTP** — 408, 429, 5xx. Retried.
* **Refusal** — any other 4xx (409 stale action, 410 closed session, 401 auth). Not
  retried, not spooled; the turn fails on the original error after the failure report.
* **Exhausted retries** — the result is spooled and `result_delivery_deferred` is raised and
  reported. The session says the work ran but its result was not applied, and names where
  the result is. It never claims the product failed.

## Tests

* `tests/result-delivery.test.mjs` — drives `workAction` through the real transport with a
  stub API: retry, deadline, spool, reconciliation, refusal, idempotent replay, cross
  environment.
* `tests/result-delivery-parity.test.mjs` — the pinned corpus, case by case.
* `tests/result-delivery-process.test.mjs` — starts the **real bridge process** against a
  local HTTP server: (a) the server commits a result and destroys the socket, the bridge
  reconciles and does not post twice; (b) the result endpoint refuses, the bridge spools and
  reports a typed failure, is `SIGKILL`ed, and the next process delivers the spooled result
  exactly once without re-running the agent.

These are **process-level** isolation tests (separate process, clean-room environment under
a throwaway root), not a VM clean-room. They do not prove durability across a machine
reboot or a full disk — see "Remaining limitation" below.

## Remaining limitation

* Durability is proven across process interruption (SIGKILL) and temporary network failure
  on one host, with the OS filesystem doing the persisting. A power loss between the
  server's commit and the bridge's `unlink` is covered by idempotency + reconciliation, not
  by a transaction; a corrupted spool file is skipped rather than repaired (`entries()`
  ignores unreadable files) and would be lost.
* No retry survives an `ORBIT_BRIDGE_RESULT_HOLD_MS`-long outage in the same process; the
  result is spooled instead, so delivery resumes at the next start or poll flush. That is
  the intended bound, not an unbounded background retry.
* A bridge that is never restarted and whose outbox directory is on an unwritable filesystem
  cannot spool; the typed failure then says "not stored" instead of naming a path.

## Regenerating the contract

```sh
node scripts/export-result-delivery-cases.mjs
```

Then copy `result-delivery.mjs`, `parity/result-delivery-probe.mjs` and
`parity/result-delivery.cases.json` into the hosted edition and update its provenance file.
