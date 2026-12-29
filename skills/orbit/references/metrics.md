# Metrics and the Daily Report

A tracked group holds numeric metrics; measurements are the typed readings; the Daily
Report assembles what is fresh. Orbit owns intent, the agent owns execution and evidence,
and the UI and a conversation write the same objects. There is one registry and one setup
flow — a group created in chat appears in `/tracking` and in the next report, and vice
versa.

## 0. Check the CLI first

```bash
orbit --version            # prints e.g. "orbit 0.2.0"
orbit version --json       # {"name":"orbit-cli","version":"0.2.0","supports_metrics":true,...}
```

`orbit metrics` and `orbit report` exist from **0.2.0**. If the installed CLI is older or
`orbit metrics` is not a command, stop: tell the person to re-run pairing STEP 5-6 (the
one-line fix), register nothing, and report the step as a setup failure — never as a
metric failure. On the UI action path the agent returns
`{"reply":"<the one-line fix>","state":"failed"}`.

## 1. Look at existing groups before creating anything

```bash
orbit metrics list                 # groups + display status
orbit metrics show <group-id|slug> # one group: metrics, observations, measurements
```

Read `GET /api/v1/metrics/desired` (or `orbit metrics list --json`) for the
reconciliation view. If a group already covers the topic, **update it** — add missing
metrics, measure them — instead of creating a second group. Duplicate guards: `metrics
track` returns the existing group on a normalised title or slug match (`existing: true`),
`metric-add` upserts on `key`, and measurements upsert on the period.

## 2. Choose 3-5 measurable numeric metrics

- A **metric is always a number** with a closed-list unit and reporting window:
  units `count, currency, percent, rating, duration, position, number`; windows
  `snapshot, day, trailing_days` (`--window-days N`), `month_to_date`.
- A **highlight is narrative, not a metric**: "best post" cannot be a metric. Express the
  measurable version (e.g. `reposts` · count · trailing 7 days) and keep the highlight as
  prose if the person wants it.
- Prefer **3-5 useful metrics** over a long list for a vague request ("how is my Twitter
  audience doing").
- Do not ask the person which metrics exist or what is available: find out what is
  actually measurable with the access the agent already has (a logged-in browser profile,
  a token in its own secret store, a public page it can read).
- Only register a metric that is a real reading; a metric that cannot be collected yet is
  registered normally and marked `unknown`/`needs_access` in the **observation**, never
  with an invented number.

## 3. Register the group and its metrics

```bash
orbit metrics track "how my Twitter audience is doing"     # -> grp_… (or the existing group)
orbit metrics metric-add grp_… --key followers --label "Followers" --unit count --window snapshot
orbit metrics metric-add grp_… --key reposts --label "Reposts · last 7 days" --unit count --window trailing_days --window-days 7
```

`metrics track` derives a title from the person's words and accepts `--title`,
`--purpose`, `--slug`, `--request <request_id>`. `metric-add` also accepts
`--freshness-hours`, `--source`, `--currency`, `--precision`, `--next-step` and other
metric fields. The group starts in setup; it does not become working on registration.

## 4. Set up native collection

Use the scheduler the agent already uses — `openclaw cron …` or `hermes cron …` — never a
new automation engine, and never a personal job. Mark the job with the group id:

```
orbit-metrics:<group_id>
```

Put the marker in the job's name or description. Installing the same marker again edits
that one job (idempotent); leave unmarked jobs alone and resolve a same-cadence conflict
with the person before adding a second loop. The job's payload does the collection and
then records the reading and observation below.

## 5. Record real measurements only

```bash
orbit metrics measure <metric-id> --value 1284 --period 2026-12-27 --status ok --source "X profile page"
orbit metrics measure <metric-id> --status unavailable --period 2026-12-27 --source "X analytics"
```

- Stored statuses are `ok | unknown | unavailable | failed`. `ok` requires a finite
  number; `failed` requires `--error` (stored in `provenance.error`).
- **Never invent a value and never store 0 for something you could not read.** `--value 0`
  sends the number `0` (a real reading); every non-ok status sends a JSON `null`. `ok` with
  `null`, or a number on a non-ok status, is refused by the CLI.
- `stale` is derived by the server from freshness and is never stored; `needs_access` is
  an observation mark, not a stored measurement status.
- The window and period default from the metric definition; `--period` is the period end.
  Re-running the same period with the same value is a no-op (`unchanged`), and a later
  period never overwrites earlier history.

## 6. Report the observation

```bash
orbit metrics observe <group> --status partial \
  --metric met_followers:ok --metric met_follower_growth:unknown \
  --metric met_impressions:needs_access --metric met_engagement_rate:needs_access --metric met_reposts:needs_access \
  --needs "Sign in to X in the browser your agent uses" \
  --collection '{"job":"orbit-metrics:grp_…","cadence":"daily"}' \
  --activate
```

- `--status`: `ok` (everything collectable works), `partial` (some metrics work, some do
  not), or `needs_access` (nothing can be collected because access is blocked;
  `--needs` is required).
- `--metric <metric-id>:<ok|unknown|unavailable|failed|needs_access>[:note]` marks each
  metric (ids come from `orbit metrics show <group> --json`); `--needs "…"` is the one
  concrete step the person must do. `--json -` reads the whole observation object from
  stdin instead.
- **Partial success is progress.** Never report `needs_access` when at least one metric
  has a working reading: report `partial` with the working metrics `ok` and the blocked
  ones `needs_access`/`unknown`. `needs_access` is reserved for a group where nothing is
  collectable.
- `--activate` only asks the server for `lifecycle_intent: active`; the server accepts it
  only with `ok`/`partial` and a verified fresh `ok` reading and answers
  `active_requires_verified_reading` otherwise. Do not try to force a status.
- A group with a registered metric but no verified reading stays **Setting up**. A
  reply to a setup request without an observation leaves it Setting up.

## 7. Missing access: one step, never a credential

- Stop and give **exactly one** concrete step ("Sign in to X in the browser your agent
  uses, then tell me to continue").
- Observe the group as `partial` (some metrics work) or `needs_access` (none work) with
  that step in `--needs`, and say in the reply what is blocked.
- **Never put a credential in Orbit or in a message** — no password, token, API key, key
  file path or shell command that reveals one. Credentials stay in the agent's own
  credential store.
- When the person replies (or presses **Check again**), re-check access, measure the newly
  readable metrics with real values, and observe again — still one group, one metric per
  key, one measurement per period.

## 8. Lifecycle and the report

```bash
orbit metrics pause <group>     # stop collection; leaves the report
orbit metrics resume <group>    # re-start; becomes working again after a fresh reading
orbit metrics retire <group>    # hidden from the report and default list, history kept
orbit report show [YYYY-MM-DD]  # the assembled Daily Report for a date
orbit report publish --summary "…" --sections sections.json
```

Use the CLI's exit codes: `0` ok, `1` error, `2` usage, `3` auth, `4` conflict, `5` not
found. Changes made in conversation go through the same CLI commands the UI uses; there
is no second configuration system.

## 9. One setup flow for UI and conversation

The Orbit UI creates a `metrics.setup` request; a conversation runs the same steps 1-8
without a request object. Either way:

- investigate before registering; check existing groups first;
- register the group and 3-5 numeric metrics;
- set up the marked native collection job and record real measurements;
- report the observation with what is covered and what is not;
- finish with **two sentences**: what is now tracked and anything still needed from the
  person;
- when the person must act first, return `state: "needs_input"` with the one step as the
  reply (and still report the observation as `partial` or `needs_access`).
