# Native workflow scheduling

How Orbit installs, verifies, reconciles and removes a recurring workflow on a
runtime that already has a scheduler. Orbit never owns a timer: it translates one
installation into the runtime's own schedule and then reports what the runtime
says, including when it says nothing.

```
Orbit (desired)            bridge / orbit-workflow (this adapter)          runtime (observed)
frequency, time, tz   →    ensure / verify / reconcile / remove       →    openclaw cron …  |  hermes cron …
```

Code: `lib/native-schedule.mjs` (adapters + reconciliation), `bin/orbit-workflow.mjs`
(operator CLI, the same code path the bridge uses for `workflow.*` actions).

## 1. The native mechanism, per runtime

| Runtime | Mechanism the adapter reuses | Store it reads back | Verified against |
|---|---|---|---|
| OpenClaw | `openclaw cron add|edit|enable|disable|rm|run` over the Gateway | Gateway `cron_jobs` (`declaration_key`, `job_json.schedule {kind,expr,tz}`, `state_json.lastRunStatus/lastDeliveryStatus/lastError`) | CLI surface (`openclaw cron --help`, 2026.12.2) and the live store schema; Gateway not running in this environment, so adapter behaviour is fixture-level (see §9) |
| Hermes | `hermes cron create|edit|pause|resume|remove|run` | `$HERMES_HOME/cron/jobs.json` (+ read-only `executions.db`, `deliveries.db`) | Real CLI in a disposable data root, including real scheduled executions |

Neither adapter writes a store directly, starts a timer, or touches crontab. The
only surface used is the runtime's own `cron` verb, so a schedule created here is
indistinguishable from one the person created by hand — which is why filtering by
identity (§2) is mandatory.

## 2. Identity, idempotency, interruption

Every job the adapter owns carries a stable marker derived from the installation
id (`wfinst_…`, itself `sha256("wfinst/v1|workspace|definition|runner|install_key")`):

- OpenClaw: the marker in `description` **and** the native `declarationKey`.
- Hermes: the marker in `prompt` **and** the job `name`.

Rules pinned by `tests/native-schedule.test.mjs`:

1. **Nothing is edited or deleted unless the identity matches exactly.** A job
   without the marker is never the *edit* target, so unrelated native schedules —
   including the operator's personal crontab entries and hand-made agent jobs — are
   never touched by install, update, pause, resume or remove. Removal of an unknown
   installation returns `alreadyGone: true` and changes nothing. (The one deliberate
   exception is an explicit `replace` answer to the pre-existing-loop scan in §2.1,
   which *disables* — never deletes — a colliding personal job.)
2. **Repeated installs edit the same job.** `ensure` lists, matches, then edits.
3. **Interruption is recoverable.** If the process dies between `add` and the
   follow-up read, the next `ensure` finds the job by its marker and adopts it —
   one job, same runtime id. OpenClaw's `--declaration-key` makes the retried `add`
   itself deduplicate.
4. **Duplicates are collapsed, not tolerated.** If two jobs carry the same marker
   (a racing retry, or a native store edited by hand), `ensure` keeps the oldest —
   so the runtime id stays stable — and removes the rest, reporting
   `duplicatesRemoved`. Red/green evidence: two jobs before, one after, same id.
5. **A missing skill never becomes an empty schedule.** If the package cannot be
   installed, `ensure` returns `skillMissing` and creates nothing.
6. **An existing package is never overwritten.** A local edit survives setup;
   upgrades compare content hashes.

### 2.1 Pre-existing loops (non-Orbit)

Marker-scoped matching can only see jobs Orbit created. A loop the person already
ran by hand, or with another tool, is invisible to it — so installing next to it
used to create a second loop on the same cadence without ever saying so (D5).

`scanConflicts(spec)` is a read-only pass over **every** native job:

| Job | Classification | Effect on install |
|---|---|---|
| carries this installation's marker | `owned` | the idempotent edit target, not a collision |
| carries another `orbit-installation:` marker | `orbit` | reported as `informational`; no decision needed |
| no Orbit marker at all | `personal` | a collision **requires an explicit decision** |

A collision is `same_cadence` (two schedules fire within 15 minutes: identical
cron, or the same local clock time on an overlapping weekday; different timezones
are compared as absolute instants across a winter and a summer window),
`same_topic` (a token or two-word phrase from the workflow's skill name/label
appears in the job's name/description/prompt), or both. Cron expressions that
cannot be parsed are reported as `uncomparable`, never as "no collision".

`ensure()` then behaves like this:

```
no personal collision                      → install/edit exactly as before
personal collision, no decision            → NOTHING is written (not even the skill)
                                             → needsDecision: true, question, default keep-both
personal collision, decision keep-both     → install/edit; the personal job stays enabled
personal collision, decision replace       → install/edit; the personal job is DISABLED
                                             (never deleted; reported in `replaced`)
```

`conflictDecision` comes from the action's `desired.conflictDecision` (the product
sets it through `POST /workflow-installations/:id/conflict`) or from
`orbit-workflow ensure --conflict keep-both|replace|default`. `default` resolves to
keep-both — there is no path to a silent replace. On the first install with a
collision the bridge posts an observation with `diagnosis: schedule_conflict`, so
the product shows *Needs your decision* with the job names instead of a bare
"schedule missing"; the decision endpoint is the only way to record the answer.

Package identity is the canonical file hash (`CONTRACTS.md` §6.4). Caches
(`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.venv`, `*.pyc`,
`*.pyo`, `*.log`, `*.swp`, `*.tmp`) are excluded from both the hash and the copied
tree, so importing a guard script in place cannot look like a new version.

## 3. The observation contract

`verify` returns evidence, never a calculation:

| Field | Meaning | Unknown is |
|---|---|---|
| `evidenceAt` | when the observation was made, on the agent host | — |
| `transport {ok, code, message}` | whether the runtime could be asked at all | `ok: false` |
| `diagnosis` | the agent's label for its own failure to observe | `null` |
| `skillPresent / skillVersion / skillContentHash` | the installed package | `false` / `null` |
| `schedulePresent` | **tri-state**: `true` / `false` / `null` | `null` — never `false` |
| `scheduleEnabled / scheduleCron / scheduleTimezone` | the native job as stored | `false` / `null` |
| `runtimeJobId` | the runtime's own id, for support and for identity | `null` |
| `nextRunAt` | the runtime's reported next execution; `null` when the job is disabled | `null` |
| `runtimeNextRunAt` | the stored value even when disabled (nothing hidden) | `null` |
| `lastRunAt / lastStatus / lastError` | the runtime's own run record | `null` / `none` |
| `lastResult` | `published` \| `abstained` \| `no_output` \| `other` (§5) | `null` |
| `lastDelivery` | `delivered` \| `failed` \| `not_requested` \| `unknown` | `null` |

`null` for `schedulePresent` is load-bearing: a gateway that is down has not told
the agent that the schedule is gone. Reporting `false` there would turn an outage
into "your workflow was deleted".

## 4. Status → evidence

`deriveInstallationState()` (`worker/objects/workflow-installations.ts`) is the only
producer of a product status. This table is pinned by
`tests/objects/workflow-status-evidence.test.mjs`; each row asserts both the status
and the exact reasons.

| Product status | Produced by this evidence | Must NOT be produced by |
|---|---|---|
| **pending** · *Setting up* | no observation stored for this installation | anything that has evidence |
| **pending** · *Setting up* (+ *agent unavailable*) | no observation and the runner last authenticated > 10 min ago | — |
| **pending** · *Confirming* | observation older than 15 min (`evidence_stale`) | fresh evidence |
| **pending** · *Confirming* | observation timestamp earlier than `desired.updatedAt` (`awaiting_verification`) — the old configuration, not the saved one | evidence collected after the save |
| **pending** · *Confirming* (`agent_runtime_unreachable`) | `transport.ok = false`, `diagnosis = runtime_unreachable`, `schedule_present = null` | `diverged` / `schedule_missing` — the schedule was not observed to be absent |
| **pending** · *Confirming* (`agent_credentials_rejected`) | `transport.ok = false`, `diagnosis = runtime_unauthorized` | `removed` |
| **pending** · *Confirming* (`agent_runtime_timeout`) | `transport.ok = false`, `diagnosis = runtime_timeout` — the scheduler did not answer before the deadline | `diverged` |
| **pending** · *Confirming* (`schedule_unconfirmed`) | `schedule_present = null` with no diagnosis, or a job whose cron was not reported | `active` |
| **pending** · *Removing…* | `desired.removed` and the native schedule is not confirmed absent | `removed` |
| **diverged** · *Needs attention* (`schedule_missing`) | `schedule_present = false` — the agent looked and found nothing with this identity | a transport failure |
| **diverged** (`schedule_disabled`) | job exists, `schedule_enabled = false`, desired not paused | — |
| **diverged** (`schedule_mismatch`) | observed cron ≠ desired cron (message uses readable copy: "every day at 7:30 AM") | — |
| **diverged** (`timezone_mismatch`) | observed timezone ≠ desired timezone | a job with no timezone (inherits the host zone, reported as such) |
| **diverged** (`skill_missing`) | package absent from the runtime's skill root | — |
| **diverged** (`pause_not_applied`) | desired paused but the native job is still enabled | — |
| **paused** · *Paused* | desired paused, native job present and disabled | enabled job |
| **failed** · *Needs attention* (`last_run_failed`) | `last_status = error`, with the runtime's own `last_error` | a run that was merely silent |
| **failed** (`delivery_failed`) | `last_delivery = failed` — output existed but did not arrive | `abstained` |
| **active** · *Active* | fresh evidence, skill present, job present, enabled, cron and timezone matching, last run not failed | any unknown above; a disconnected runner does not invalidate a configured schedule (`runnerConnected` is reported beside status) |
| **removed** · *Removed* | `desired.removed` and `schedule_present = false` from fresh evidence | any unconfirmed observation |

## 5. Run-outcome vocabulary

The runtime can prove four different things; the product says four different things.

| `lastResult` | Evidence | Where it comes from |
|---|---|---|
| `abstained` | the agent deliberately stayed silent — "nothing worth sending" | Hermes `last_run_silent: true`; OpenClaw `state.lastRunSilent` |
| `no_output` | the run completed and produced nothing | delivery ledger `suppressed` with no output |
| `other` | the run completed and produced output | `last_status: ok` |
| `published` | **Orbit** received a workflow object for this installation's revision | Orbit's object store only — never inferred from a scheduler |

`published` is deliberately absent from the adapter: a scheduler cannot know that
Orbit accepted a finding, and the setups that would claim it would be inventing
evidence. Until workflow-produced objects are linked to the installation row, a
successful run reports `other` and the surface shows the generic last-run line.

`lastDelivery` is separate and never inferred: `failed` requires the runtime's
delivery ledger to say so; `not_requested` is normal for workflow jobs (their
output travels through the agent's publish path, not chat delivery).

## 6. Which failure is this?

| Situation | Agent-side signal | Product shows |
|---|---|---|
| Scheduled and healthy | fresh evidence, enabled job, matching cron/tz | *Active* |
| Not scheduled | `schedule_present = false` | *Needs attention* · *no matching schedule* |
| Last run failed | `last_status = error` + runtime error text | *Needs attention* · the runtime's reason |
| Abstained | `last_result = abstained`, `last_status = ok` | *Active* · "found nothing worth sending" |
| Delivery failed | `last_delivery = failed` | *Needs attention* · "produced output, delivery failed" |
| Runtime unreachable (gateway down, store unreadable) | `transport.ok = false`, `diagnosis = runtime_unreachable`, `schedule_present = null` | *Confirming* · scheduler unreachable |
| Scheduler rejected the credential | `diagnosis = runtime_unauthorized` | *Confirming* · credentials rejected |
| Scheduler never answered | `diagnosis = runtime_timeout`, `schedule_present = null` | *Confirming* · scheduler did not respond in time |
| Agent/bridge offline or credential revoked | no observation at all; runner last seen > 10 min | *Confirming* · agent unavailable |
| Stale bridge (runner still checking in, evidence old) | runner connected + observation older than 15 min | *Confirming* · evidence stale |

The last two rows are the honest limit: from Orbit's side, "agent offline", "bridge
process dead" and "revoked credential" all look like a runner that stopped checking
in, and the product says exactly that rather than guessing. The distinction is
available on the host — `orbit-workflow verify` prints `transport.code`, and the
bridge logs its own 401 vs ECONNREFUSED — but it is not claimed in the product
unless the agent reports it (rows 6–7).

## 7. Timezone and DST

The adapter passes the IANA zone straight to the runtime and returns the runtime's
own next execution. It never converts a wall clock, computes an offset, or
re-derives a next run, so DST is the scheduler's problem and its answer is
authoritative.

Verified:

- `0 9 * * *` in `America/Los_Angeles` reports 09:00 local on both sides of the
  spring-forward boundary (17:00Z in PST, 16:00Z in PDT) — fixture computes the
  instant with the host tz database, so this tests behaviour, not a canned string.
- The live Hermes scheduler stores `2026-12-06T09:00:00-08:00` for a 09:00 job and
  recomputes `+01:00` after the same job is edited to `Europe/Berlin`.
- A timezone or cron edit **edits the existing native job**; the old schedule stops
  existing. Asserted by counting jobs before and after (`1`, not `2`) and by the
  runtime id staying the same.
- A paused job reports `next_run_at: null` rather than a stored value it will not
  act on (Hermes keeps the stored value; it is reported separately as
  `runtimeNextRunAt`).

## 8. Reconciling on divergence

`reconcile({desired, observed})` is a pure function with the same reason codes as the
product surface, used by `orbit-workflow reconcile [--repair]` and by the bridge to
decide whether a repair is warranted.

- Codes: `skill_missing`, `schedule_missing`, `schedule_disabled`,
  `schedule_unconfirmed`, `schedule_mismatch`, `timezone_unconfirmed`,
  `timezone_mismatch`, `pause_not_applied`, `last_run_failed`, `delivery_failed`,
  `agent_runtime_unreachable`, `agent_credentials_rejected`.
- A repair only ever edits or removes a job with this installation's identity, so
  repairing one workflow cannot disturb another.
- `--repair` is refused when the runtime could not be observed (`transport.ok =
  false`): there is nothing to compare, and "repairing" blind would either duplicate
  a schedule or delete one that exists.

## 9. What was verified, and how

| Area | Evidence | Level |
|---|---|---|
| Adapter install/edit/pause/resume/remove, both runtimes | `tests/native-schedule.test.mjs` (23 tests) against CLI doubles that mirror the real stores | fixture |
| Duplicate prevention, interruption recovery | red/green in the same file, plus a planted duplicate in the live scheduler test | fixture + real CLI |
| Reconcile on divergence | adapter `reconcile` table + product table tests | fixture |
| Status → evidence table, incl. unknown-not-absent | `tests/objects/workflow-status-evidence.test.mjs` (7 tests) through the real HTTP surface | real product code |
| Real scheduler computes next run, executes, records outcome | `tests/native-hermes-live.test.mjs` in a disposable `HERMES_HOME` (real `hermes cron` create/edit/pause/remove, real scheduled executions returning ok / error / silence) | real CLI, disposable root |
| DST / timezone passthrough | fixture computes with the host tz database; live test asserts the scheduler's stored offset | fixture + real CLI |
| OpenClaw against a live Gateway | **not run here.** The Gateway is not running on this host (`ECONNREFUSED` on 127.0.0.1:18789) and a disposable Gateway needs credentials this session does not have. Field names, JSON shapes and CLI flags were checked against the installed CLI and the live `cron_jobs` schema; behaviour is fixture-level. | fixture only |
| OpenClaw negative path with the real binary | `orbit-workflow verify --runtime openclaw` against the stopped Gateway returned `transport.ok = false`, `code = runtime_unreachable`, `schedulePresent = null`, CLI exit 3 — the "unknown, not absent" rule holds against the real CLI's own error text | real CLI |
| VM / host-reboot persistence | **not run.** No VM access from this environment; covered by the VM matrix workstream. | not verified |

Anything not verified above is not claimed. In particular, no VM, reboot or
production run is implied by these tests.

## 10. Running it

```bash
# adapter unit tests (fast, no network, no live scheduler)
node --test tests/native-schedule.test.mjs

# real Hermes scheduler in a disposable data root (skips when hermes is absent)
node --test tests/native-hermes-live.test.mjs
ORBIT_LIVE_NATIVE_TESTS=0 node --test tests/native-hermes-live.test.mjs   # force skip

# operator CLI, against the runtime this host actually runs
echo '{"installationId":"wfinst_…","definition":{"skill":"research-brief","label":"Research Brief","prompt":"…"},
       "schedule":{"cron":"0 9 * * *"},"desired":{"timezone":"America/Los_Angeles"}}' \
  | node bin/orbit-workflow.mjs verify --spec - --runtime hermes
node bin/orbit-workflow.mjs reconcile --spec spec.json --repair
```

Exit codes: `0` observed and healthy, `3` runtime could not be observed, `1` the
native command failed, `2` bad request.
