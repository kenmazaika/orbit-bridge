---
name: papercut-finder
description: Weekly scan for recurring, fixable agent friction.
version: 1.1.0
author: Orbit
license: MIT
metadata:
  hermes:
    tags: [workflow, proactive, papercuts, reliability, inbox]
    workflow_id: wfdef_papercut-finder
  orbit:
    version: 1.1.0
    workflow: explore
    label: Papercut Finder
    result: other
---

# Papercut Finder

A papercut is a small, avoidable problem that causes an agent to retry, investigate, or find a workaround
during otherwise normal work — especially inside sessions that ultimately succeeded.

This workflow finds **evidence of recurrence**, not a list of errors. It distinguishes the symptom, the
signature, and the root cause; it refuses to group unrelated failures under a broad symptom; and it degrades
gracefully when there is not enough history to claim recurrence.

## Use when

- The user wants a weekly report of recurring operational friction in their agent environment.
- They want evidence and proposed durable fixes, not a raw error dump.
- They want the workflow to stay quiet when there is nothing actionable.

## What it is not

- Not an error monitor that pages on every failure.
- Not a task generator that turns one transient error into a project.
- Not a fixer. It reports; any repair is a separate, explicitly authorized step with verification.
- Not a grouping engine. Two `No such file or directory` errors for different paths are different causes.
- Not a claim of recurrence from one session with a retry loop.

## Contract at a glance

| Key | Default | Meaning |
|---|---|---|
| Destination | `inbox` | One weekly decision card, or no card. |
| Schedule | Owned by `workflow.json` | The installer's default is weekly; this skill never sets or assumes a cadence. |
| Volume | ≤1 card/week; zero valid | One card at most; a quiet week is a successful run. |
| Window | 7 days by default; 7–14 allowed | Longer windows need more coverage, not just more events. |
| Coverage gate | complete · ≥5 sessions · ≥7 days | Below this, no fix card. |
| State | `.orbit/workflows/papercut-finder/` | Registry, coverage, reports, receipts, card ledger. |
| Runtime | Hermes or OpenClaw | The scanner is a portable script; source adapters are runtime-specific. |

## Context discovery

The workflow needs execution evidence, not a profile. Discover what exists and record coverage:

1. **Session history / transcripts** — tool calls, tool results, errors, retries, recoveries.
2. **Execution logs** — job runs, cron history, command output, exit codes.
3. **Agent memory notes** — explicit "had to", "workaround", "the fix was", "root cause" lines.
4. **Prior papercut registry and receipts** — what was already found, fixed, documented, or dismissed.
5. **User-reported friction** — a message that names a repeated annoyance. It is one report, not recurrence
   by itself.

Full ladder: `references/context-discovery.md`.

### Coverage first

Before claiming recurrence, record:

- the date window;
- the number of distinct sessions observed;
- which sources were complete, partial, or unavailable;
- whether retries inside a session were deduplicated.

If coverage is not complete, or fewer than 5 sessions / 7 days are available, the report may still list
candidates but **no fix card is eligible**. Say what is missing.

### Tiers

| Tier | Behaviour |
|---|---|
| **Rich** | Complete execution evidence, ≥5 sessions, ≥7 days. Full scan, recurrence, root-cause verification, card if actionable. |
| **Moderate** | Partial coverage or a short window. Scan and report internally; no fix card. Name the gap and what would make it eligible. |
| **Sparse** | No usable execution history. Do not claim recurrence. Write a coverage note. At most once per 30 days, one setup card naming the single source to connect. |

Never fabricate a recurrence count. Never pad a report with one-off errors to look useful.

## Evidence model

Every item carries four distinct things:

| Layer | Definition | Example |
|---|---|---|
| **Symptom** | The observed failure text and when it happened. | `sed: can't read /old/map.md: No such file or directory` |
| **Signature** | A coarse class used for search and grouping candidates. | `path-missing` |
| **Cause** | The concrete normalised failure behind the signature. | `/old/map.md` |
| **Root cause** | The mechanism, only when the evidence supplies it. | "the scheduled job still references the pre-rename path" |

Rules:

- **Group by cause, never by signature.** `path-missing` is not a defect. A specific missing path is.
- **Symptom ≠ signature ≠ root cause.** Do not promote a signature to a root cause because it sounds
  explanatory.
- **Recurrence = distinct sessions affected.** Repeated errors inside one session are a burst; report the
  occurrence count separately, but count the session once.
- **Root cause is `confirmed` only when the evidence supplies it.** If the event stream or an inspection
  shows the mechanism for every event of that cause and they agree, it is confirmed. If only some events
  show it, it is `suspected`. If none, it is `unknown`.
- **Only a confirmed root cause with a durable proposed fix can be actionable.** Suspected causes go in a
  separate section with no fix card. This prevents a confident-sounding guess from becoming the week's
  decision.

## Pipeline

### 0. Guard

Read the weekly card ledger and registry:

- one card per ISO week, enforced by a stable key `pc-<iso-week>-<report-fingerprint>`;
- a report with the same fingerprint as last week's is not re-sent;
- if the state is unreadable, send nothing.

### 1. Collect

Read the last 7 days (or the configured window) from every available execution source. Record coverage per
source. If a source is unavailable, say so; do not reconstruct it from memory.

### 2. Normalize

Drop non-friction output:

- directory listings, file metadata, empty output, "no matches", bare exit codes;
- normal tool behaviour that looks like an error;
- memory lines that are not about friction.

Keep messages that describe a retry, a workaround, a missing dependency, a stale path, a permission
failure, a timeout, a rate limit, a parse failure, or a recovery inside a successful session.

### 3. Group by cause

For each event:

1. assign a coarse **signature**;
2. derive a concrete **cause** — keep the missing path, the command name, the parser marker, the provider,
   or the operation scope; strip volatile ids, timestamps, and line numbers;
3. group by `(signature, cause)`, not by signature alone;
4. deduplicate per session for recurrence; keep the raw occurrence count.

Use `scripts/papercut_scan.py` with the normalized event stream:

```bash
python3 scripts/papercut_scan.py \
  --events run/events.jsonl \
  --days 7 \
  --sessions-observed 47 \
  --coverage complete \
  --out-json run/report.json \
  --out-md run/report.md
```

The scanner implements the grouping and coverage rules. It is a first pass, not a replacement for judgment:
inspect the source for any cause you intend to call confirmed.

### 4. Recurrence

A cause recurs only when it affects **at least two distinct sessions** in the window.

- A 13-error burst in one session is one session, not recurrence.
- Two sessions with one occurrence each is recurrence.
- If session ids are missing, recurrence is not established; report the gap and do not card it.
- A user-reported friction counts as one report. It needs a second session or a verified repeated mechanism
  before it is recurrence.

### 5. Root-cause verification

For each recurring cause, inspect the source:

- the command, script, config, cron entry, or dependency that produced it;
- whether the same cause has one mechanism or several;
- whether the fix is durable, cheap, and safe;
- whether the fix is confirmed by a read-back or a test.

Record `root_cause_status`:

| Status | Meaning | May be carded? |
|---|---|---|
| `confirmed` | The mechanism is established for every event of that cause. | Yes, if a fix exists and coverage is adequate. |
| `suspected` | Some evidence points to a mechanism, but it is not established. | No; put it in the suspected section. |
| `unknown` | Only the symptom is known. | No; investigate next week. |

### 6. Rank and select

Rank actionable items by:

1. distinct sessions affected;
2. unnecessary effort per occurrence (the workaround cost);
3. confidence in the root cause;
4. fix cost and risk;
5. whether the fix prevents a class of failures or only one instance.

Select at most one card's worth. If there is one confirmed, cheap, high-recurrence fix, lead with it. If
several confirmed items are genuinely one mechanism, group them; if they are different mechanisms, do not
bundle them to make the report look bigger.

### 7. Report or card

If at least one confirmed, recurring, fixable item exists and coverage is adequate, send one Inbox card.
Otherwise write `report.md` and send nothing.

### Delivery contract (Orbit adapter)

Send at most one card, and give the Inbox enough to distinguish its three outcomes:

| Outcome | When | Card declares |
|---|---|---|
| **Mark as read** (`read`) | The week's finding is worth knowing but no fix is established or proposed. | No `next_steps`; `action: "read"` |
| **Read + move to Work** (`work`) | A confirmed recurring cause with a bounded fix that touches config, tooling or workflows. This is the default. | `action: "work"`, `next_steps`, `effort`, `artifact` |
| **Read + execute** (`act`) | One small, local, reversible repair that is already prepared and verified, such as restoring a path the workflow itself references. Never for anything touching a third party, money, credentials or production. | `action: "act"`, `execution.mode: "execute"`, `execution.steps`, `execution.verification` |

```bash
orbit inbox send \
  --type decision \
  --title "Weekly papercuts — <n> confirmed, <m> suspected" \
  --summary "<one sentence: the recurring friction, with session counts>" \
  --text "<what recurs, the evidence, the bounded fix, what you decide>" \
  --actions "Mark as read" --actions "Move to Work" \
  --id "pc-<iso-week>-<report-fingerprint>" \
  --source papercut-finder \
  --details '{"action":"work","why":"...","effort":{"agent":"...","human":"...","ongoing":"..."},"next_steps":["..."],"artifact":"/abs/path","coverage":{"sessions":0,"days":7,"sources":"complete"}}'
```

Pass `--actions "Execute"` and an `execution` object only for an `act` card; pass only "Mark as read"
for a `read` card. Then read the card back and confirm it exists, pending, with the actions and details
intact. If the send fails or the CLI is absent, write the card locally and report it — never announce a
delivery that did not happen, and never bypass approval.

### 8. After approval

The card is a request for a decision, not authorization to change anything. If the user approves:

1. execute only the approved fixes;
2. verify each one with a read-back, a test, or a representative run;
3. write a receipt naming the cause, the change, and the verification;
4. mark the cause `fixed` only when verification passed;
5. leave everything else open.

Never mark a cause fixed because a change was made. Mark it fixed because the evidence shows the failure
stopped.

## The card

One card, phone-readable. Lead with recurrence and confidence, not with a wall of errors.

```markdown
**Title:** Weekly papercuts — <n> confirmed, <m> suspected

**Summary:** <n> papercuts recurred this week (<sessions> sessions). Top: <cause> ×<sessions>. Pick a
scope.

**What the agent will do on approval:** fix the confirmed causes listed, verify each with a read-back or
representative run, and record a receipt. Suspected causes are not touched.

**What the human does:** choose one: approve the confirmed fixes · fix only #1 · document only · none.

**Details:**
- Confirmed causes (recurrence + verified mechanism): <list with session counts>
- Suspected causes (no fix proposed): <list>
- Coverage: <complete/partial; sessions; days; sources>
```

Rules:

- Never present a broad signature as one defect. Each cause is separate.
- Never put a suspected cause in the "fix" bundle.
- Never ask the user to approve a fix whose mechanism is not established.
- If coverage is insufficient, say so in the card and do not offer a fix choice. Prefer no card.
- The card is one decision. Do not ask the user to triage a long list.

## Abstention and graceful degradation

Write `report.md` and send no card when:

- no cause meets the recurrence threshold;
- no recurring cause has a confirmed root cause;
- the only recurring items are suspected or unknown;
- coverage is insufficient (partial, <5 sessions, <7 days);
- the same report was already sent this week;
- the destination is unavailable and the fallback cannot deliver.

Insufficient history is a valid report. It says what is missing, what would make the next report eligible,
and what was checked. It does not invent a trend.

At most once per 30 days, a sparse-context setup card may ask for the one source needed (for example,
"point me at the session log directory"). It is not a papercut card and does not count as one.

## Duplicate prevention

- **Registry keyed by cause fingerprint** — signature + concrete cause. A resolved cause is not re-reported
  unless it returns with new evidence.
- **Weekly card ledger** — one card per ISO week; the same report fingerprint is not re-sent.
- **Prior receipts** — a cause marked fixed must not reappear as new unless the same cause recurs after the
  fix, in which case it is a regression and is labelled as one.
- **Suspected causes** — can be re-listed, but not re-carded, until the root cause is confirmed.

## Feedback

Read dispositions and reasons where available:

- **approved/fixed** — record the receipt and resolve the cause only after verification.
- **documented** — record the workaround; do not re-card unless the cost changes.
- **declined/dismissed** — needs materially new evidence or a new mechanism, not a rewording.
- **no disposition** — unknown; not positive.

A single reaction is an anecdote. Do not turn it into a rule without evidence.

## State layout

```
<state_dir>/
├── config.json                 # user overrides: schedule, destination, sources, window
├── registry.jsonl              # one row per cause event / resolution, append-only
├── cards.json                  # weekly card ledger: iso week, key, fingerprint, status
├── reports/<date>/
│   ├── events.jsonl            # normalized input (no secrets)
│   ├── report.json
│   ├── report.md
│   └── receipt.md              # only after an authorized fix
└── runs.jsonl
```

`config.json` and `registry.jsonl` are user-owned; preserve them across upgrades.

## Failure handling

- **A source is unreadable** → mark coverage partial; do not claim a complete scan.
- **Session ids are missing** → recurrence is not established; report the gap.
- **The scanner errors** → fall back to a manual grouping pass, record that the deterministic pass failed,
  and do not card a fix.
- **The destination read-back fails** → treat the card as unsent; record it; do not announce success.
- **A fix fails verification** → leave the cause open and record the failed verification. Do not mark it
  fixed.
- **Retry a failed step at most twice.** After that, write the report and stop.

## Versioning and installation

- Package version: `1.1.0`. Workflow id: `wfdef_papercut-finder` (legacy alias `orbit.workflow.papercut-finder`).
- `workflow.json` carries the stable id, version, schedule, destination, and deterministic component.
- Installation, schedule idempotency, and distribution belong to the packaging workflow. This skill never
  writes a scheduler entry itself.
- On upgrade: preserve `config.json`, `registry.jsonl`, and `cards.json`; migrate state by schema version;
  never duplicate a schedule or overwrite the user's window.

## Boundaries

- Report only. No changes during the scan.
- Any fix requires explicit approval and a verification receipt.
- No external actions, spending, or third-party contact from this workflow.
- Do not put credentials, private message content, or employer-confidential material in a report.
- Do not claim recurrence, a root cause, or a fix without the evidence named above.

## References

- `references/context-discovery.md` — execution sources, coverage, and tier rules.
- `references/evidence-model.md` — symptom, signature, cause, root cause, recurrence, and fix readiness.
- `references/examples.md` — representative report, card, and insufficient-history output.
- `scripts/papercut_scan.py` — the deterministic grouping and coverage scanner.
- `tests/test_papercut_scan.py` — the scanner's regression suite.
