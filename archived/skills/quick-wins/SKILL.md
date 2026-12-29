---
name: quick-wins
description: One high-leverage, low-attention decision per day, or none.
version: 1.1.0
author: Orbit
license: MIT
metadata:
  hermes:
    tags: [workflow, proactive, inbox, delegation, quick-wins]
    workflow_id: wfdef_quick-wins
  orbit:
    version: 1.1.0
    workflow: explore
    label: Quick Wins
    result: other
---

# Quick Wins

Find opportunities that are high-impact **relative to the human attention they require**, then hand the
human one decision, not a project.

The name is misleading. "Quick" does not mean small or fast for the agent. An opportunity that costs the
agent two hours and the human one approval is excellent. One that costs the agent five minutes but the human
an afternoon is not.

**This is not a task generator.** It is opportunity discovery and delegation. Zero recommendations is a
valid, successful run.

**Real relevance is required.** The opportunity must touch the user's actual project, surface, or work — a
named page, workflow, job, draft, dataset, or decision — not a generic improvement that could apply to
anyone.

## Use when

- The user wants proactive opportunities surfaced as a single decision card.
- They want the workflow to do the investigation and present one approval, not a backlog.
- They want a daily Inbox surface that stays quiet when nothing is worth interrupting for.

## What it is not

- Not a task manager, sprint planner, or "here are 10 things to do" generator.
- Not a license to execute external actions. Approval is not authorization for publishing, spending,
  destructive changes, or contacting third parties.
- Not a quota. One is a ceiling, not a target.
- Not a reward for the agent doing more work. The unit of value is the human's attention saved.

## Contract at a glance

| Key | Default | Meaning |
|---|---|---|
| Destination | `inbox` | One decision card with one human action. |
| Schedule | Daily, 08:00 user-local | At most one new card per **calendar day**, however many runs fire. |
| Volume | ≤1 card/day; zero valid | A quota of one is not a target of one. |
| Gate | Weighted ≥80, impact ≥4, attention ≤2 from the recorded checklist, confidence ≥3, risk acceptable | Hard floors; a high total cannot rescue a floor failure. |
| State | `.orbit/workflows/quick-wins/` | Send ledger, seen proposals, runs, dedupe state. |
| Runtime | Hermes or OpenClaw | The guard is a portable script; the destination is an adapter. |

## Context discovery

Do not assume a specific product, repository, or analytics stack. Discover what exists:

1. **Goals and preferences** — the live goals, constraints, and what the user said they do **not** want.
2. **Active surfaces** — the actual page, repository, workflow, job, draft, dataset, or product surface
   that could advance a goal.
3. **Actual evidence** — open the thing. A URL, a file, a number, a quote from the live system. The maps
   are direction, not inventory.
4. **Prior cards and dispositions** — what was proposed, what was accepted, what was dismissed, and why.
5. **Open work** — anything already in progress that would make this a duplicate or a distraction.

Full ladder: `references/context-discovery.md`.

### Tiers

| Tier | Behaviour |
|---|---|
| **Rich** | Goals and at least one live surface are available. Full pipeline, 3–7 candidates. |
| **Moderate** | One category is strong. Narrow to 2–4 candidates; label inferred goals; require live evidence. |
| **Sparse** | No goals and no usable surface. Do not send a recommendation. Write a coverage note and, at most once per 30 days, one setup card asking for the single missing input. |

Never manufacture a candidate to satisfy the schedule. Never present a generic improvement as if it were
grounded in the user's work.

## Pipeline

### 0. Guard first

Before discovery, read the send ledger and the destination:

```bash
python3 scripts/quickwins_guard.py check \
  --state state/quickwins.json \
  --date 2026-12-05 \
  --key qw-2026-12-05-<slug>
```

Interpretation:

| Result | Exit | Action |
|---|---|---|
| `allow` | 0 | Proceed. |
| `held` | 11 | A card already left the workflow today. Write `00-held.md`, name the best candidate, stop. |
| `duplicate` | 10 | This key was already delivered. Stop. |
| `reconcile` | 12 | An intent, outbox-only write, unknown outcome, or legacy unverified `sent` exists. Read the destination by idempotency key, then record the true state before doing anything else. |
| `denied` | 13 | State is unreadable or corrupt. Send nothing. |

If the destination cannot be read, treat the state file as the source of truth and send nothing. A send
with an unknown outcome is never retried blindly.

### 1. Context brief

Write `00-context.md` (≤12 lines): the 2–3 live goals, the surfaces that could advance them, what was
actually opened, prior card/disposition state, and coverage gaps. Label inferred goals.

### 2. Generate candidates

Generate 3–7 candidates. For each, write the evidence actually gathered — a URL, a file, a number, a quote
from the live system. **No evidence, no candidate.**

Good candidates are specific: "the signup form on the highest-traffic post posts to a list with no
automation attached, so a reader who asks for the sequence receives nothing" is a candidate. "Improve
conversion" is not.

### 3. Effort classification

Classify each candidate as exactly one:

- **AGENT-COMPLETABLE** — the workflow can finish it under the user's standing authorization, with no human
  choice. If standing authorization is not configured, treat it as HUMAN-DECISION with the action "approve
  execution".
- **HUMAN-DECISION** — the outcome turns on a choice only the user can make: priority, wording, spend,
  publishing, contacting a person, or any step outside standing authorization. This is the only class that
  may become a card.
- **NOT-WORTH-INTERRUPTING** — fails a floor, evidence too weak, or busywork. Drop before scoring.

Every candidate row carries `effort` and a one-line justification. Every card's `details.effort` begins
`HUMAN-DECISION ·`. If any step needs the user, the class is HUMAN-DECISION — never AGENT-COMPLETABLE. This
narrows what may be carded; it never widens authorization.

### 4. Score

Before scoring, record the three attention questions for each candidate in `02-attention.json` and run the
deterministic floor:

```bash
python3 scripts/attention_floor.py --record runs/<date>/02-attention.json
```

The script returns the attention value (1 or 2 pass; 3 fails) and a stable fingerprint. Do not score
attention by judgment: the value is a lookup from `references/attention-floor.md`, and the same record must
produce the same verdict on every run. A record that contradicts itself — an `approval` with no Q3 answer,
or a failing candidate that carries one — exits `2` and stops the run.

Then use `references/rubric.md`. Weighted score across strategic alignment (20), potential impact (25), human
attention (20, inverted, from the recorded checklist), agent autonomy (15), confidence (10), feasibility
(5), risk (5), timeliness (5), normalised to 100.

Hard floors:

- **impact ≥4** — below this it is busywork, however cheap;
- **human attention ≤2** — from the recorded checklist; 3 means the human is doing the work;
- **confidence ≥3** — unverified opportunities must be investigated further, not recommended;
- **risk acceptable** — no irreversible or external action bundled into a "quick win".

Recommend only at **≥80** with all floors met.

### 5. Dedupe — three checks

Before sending, check all three:

1. **State ledger** — every proposal ever made, with disposition and subject fingerprint.
2. **Live destination** — open cards and recent outbox items; match on subject fingerprint, not just title.
3. **Open work/artifacts** — anything already in progress that this would duplicate or distract from.

Rules:

- The same opportunity may not be re-proposed unless circumstances materially changed: new evidence, a new
  surface, or an explicit "not now" rather than "no".
- A candidate whose subject duplicates an open card is **held**, not sent.
- An unanswered card is neither approval nor rejection.
- A retired card may not be re-proposed without materially changed evidence.

### 6. Send once, with retry protection

1. Choose a stable key: `qw-<date>-<slug>`.
2. Record `intent` **before** the destination call:

```bash
python3 scripts/quickwins_guard.py record \
  --state state/quickwins.json --date <date> --key <key> --subject "<subject>" --status intent
```

3. Send the card through the deterministic destination adapter, with the key as the
   destination idempotency key:

```bash
python3 scripts/deliver.py publish --destination inbox \
  --item runs/<date>/card.json --state state --key <key>
```

   The adapter writes the card to `state/outbox/`, posts it to the product Inbox, then reads
   it back (`GET /inbox/:id`). Its exit code is the state: `0` delivered-to-inbox,
   `4` written-to-outbox (not confirmed), `5` delivery-failed.
4. Record exactly the state it returned, with the destination id from the read-back:

```bash
python3 scripts/quickwins_guard.py record --state state/quickwins.json \
  --date <date> --key <key> --subject "<subject>" \
  --status delivered-to-inbox --destination-id <id from the read-back>
```

   If it returned `written-to-outbox`, record that instead. Never record `delivered-*` from a
   local write alone — the guard refuses it without a destination id. `sent` is not a state.

If the destination call times out, do not resend. Record `unknown` and reconcile next run by reading the
destination for the key. A local outbox write is `written-to-outbox` and is reported as held locally, never
as delivered.

**Per-day cap:** at most one new card per calendar day, however many runs fire. Every later run writes
`00-held.md` and stops.

### 7. Record

Write `01-verdict.md` with the one recommendation, score, floors, evidence, what the human does, what the
agent will do on approval, honest limits, and the rejected candidates. Append to `state/seen.json`. Commit
or persist the run according to the runtime's convention.

## The card contract

One card, readable on a phone in under 20 seconds. The card is the approval surface; `details` is the work
handoff.

```markdown
**Title:** <verb phrase: what changes>
**Summary:** <one sentence: the opportunity>
**What the agent will do:** <the actual work, 2–3 short paragraphs max>
**What the human does:** <one approval, one spend, one external send, one public claim, or one choice
between two named options>
**Actions:** Move to work · Not now
```

`details`:

```json
{
  "why": "<the goal + the evidence that this is real>",
  "goal": "<the outcome, one line>",
  "effort": "HUMAN-DECISION · <agent effort> · <human effort>",
  "expected": "<what improves, and how it would be measured>",
  "next_steps": ["1. …", "2. …", "3. …"],
  "links": [{"label": "…", "url": "…"}]
}
```

Rules:

- Title is the change, not the topic: "Give the post a working signup CTA", not "Newsletter".
- Never put the rubric, the candidate list, or raw research in the card.
- Evidence lives in `details.why` and `details.links` — one line each, not a report.
- Say what the human must do in one sentence. If it is more than one approval or one answer, the
  opportunity fails the attention floor and should not be sent. That sentence is the evidence Q2 is
  answered from.
- If the card asks for approval to execute work the agent can do, say so plainly. Do not disguise a config
  edit as an unavoidable human decision.

## Duplicate prevention

Three checks before any card:

1. **State ledger** — every proposal, its subject fingerprint, disposition, and key.
2. **Live destination** — open cards and recent outbox items, matched on subject fingerprint rather than
   exact title.
3. **Open work/artifacts** — anything already in progress that the card would duplicate or distract from.

Rules:

- The same opportunity may not be re-proposed unless circumstances materially changed: new evidence, a new
  surface, or an explicit "not now" rather than "no".
- A candidate whose subject duplicates an open card is held, not sent.
- An unanswered card is neither approval nor rejection.
- A retired card may not be re-proposed without materially changed evidence.

Full ledger schema and aging rules: `references/dedupe-and-cap.md`.

## Aging lifecycle

At the start of every run, age every proposal still pending with no disposition:

| Age | Action |
|---|---|
| 0–2 days | Leave it. It does not block a new card today; do not nudge and do not duplicate. |
| 2 days, materially new evidence on the same opportunity | Re-surface **once**: one replacement card citing the original id and the new evidence; mark the old entry `superseded`; the re-surface spends today's one-card budget. |
| 2 days, no materially new evidence | Leave it. Do not nudge, do not duplicate. |
| 3+ days | Retire it locally: `status: retired-unanswered`, with the check date and reason. A human-only close stays human-only; the local record stops blocking the slot. |

An unanswered card is never counted as consent. A retired card is never silently re-sent.

## Abstention contract

Write `00-none.md` and stop when:

- no candidate clears the gate or a hard floor;
- the best candidate is not worth interrupting for;
- context is sparse and no grounded opportunity exists;
- the guard says a card already left today;
- the destination is unavailable and the fallback cannot deliver;
- the candidate duplicates an open card or open work.

A schedule is not a reason to produce a recommendation. Zero cards is a successful day.

## Feedback and learning

Read dispositions and reasons where the destination exposes them: moved to work, marked read, dismissed,
declined, executed, no action, acknowledged. Distinguish:

- **accepted/executed** — the opportunity landed; do not re-propose unless materially changed.
- **dismissed/declined** — needs materially new evidence, not a rewording.
- **no disposition** — unknown; not positive.
- **reason given** — turn it into a small dated rule; never ask the user to justify a decision.

A single disposition is an anecdote, not a rule. Do not overfit the next card to one reaction.

## State layout

```
<state_dir>/
├── config.json                 # user overrides: focus, schedule, destination, sources
├── quickwins.json              # send ledger: held / written-to-outbox / delivered-to-inbox / delivery-failed
├── outbox/                     # exact card payloads whose destination is not confirmed
├── delivery.json               # append-only destination-state ledger written by scripts/deliver.py
├── seen.json                   # every proposal, subject fingerprint, disposition
└── runs/<date>/
    ├── 00-context.md
    ├── 00-candidates.md
    ├── 00-held.md | 00-none.md
    ├── 02-attention.json         # the three recorded questions, one per candidate
    └── 01-verdict.md
```

`config.json` and `seen.json` are user-owned; preserve them across upgrades.

## Failure handling

- **Guard denied** → send nothing; report the state problem.
- **Destination send fails** → record `failed`; retry once if the failure is definite and transient. If the
  outcome is unknown, record `unknown` and reconcile next run.
- **Read-back fails** → treat the card as unconfirmed; do not announce success; reconcile by key.
- **State write fails after send** → record `unknown`; next run reconciles by key.
- **Retry a failed step at most twice.** After that, hold the day with a reason.

## Versioning and installation

- Package version: `1.1.0`. Workflow id: `wfdef_quick-wins` (legacy alias `orbit.workflow.quick-wins`).
- `workflow.json` carries the stable id, version, schedule, destination, and deterministic component.
- Installation, schedule idempotency, and distribution belong to the packaging workflow. This skill never
  writes a scheduler entry itself.
- On upgrade: preserve `config.json`, `seen.json`, and the send ledger; migrate state by schema version;
  never duplicate a schedule or overwrite the user's focus.

## Boundaries

- Advice and one decision card. Never execute an external action without explicit authorization.
- No paid services, no new vendors, no secrets in a card.
- No manufacturing, no repeats without new evidence, no busywork, no hidden work.
- Approval is not authorization for publishing, spending, destructive changes, or contacting third parties.
  Those keep their own checkpoints.

## References

- `references/context-discovery.md` — source ladder and tier behaviour.
- `references/rubric.md` — the weighted gate, floors, and anti-patterns.
- `references/attention-floor.md` — the three recorded questions and the deterministic attention value.
- `references/dedupe-and-cap.md` — the send ledger, per-day cap, retry protocol, and aging rules.
- `references/examples.md` — representative card, abstention, and held record.
- `scripts/quickwins_guard.py` — the deterministic cap and retry guard.
- `scripts/attention_floor.py` — the deterministic attention floor.
- `tests/test_quickwins_guard.py` — the guard's regression suite.
- `tests/test_attention_floor.py` — the floor's decision tree and repeat-run determinism.
