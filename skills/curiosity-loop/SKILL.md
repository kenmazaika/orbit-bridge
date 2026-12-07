---
name: curiosity-loop
description: Two-stage research loop: pick a question, research it blind.
version: 1.1.0
author: Orbit
license: MIT
metadata:
  hermes:
    tags: [workflow, proactive, research, feed, two-stage]
    workflow_id: wfdef_curiosity-loop
  orbit:
    version: 1.1.0
    workflow: explore
    label: Curiosity Loop
    result: other
---

# Curiosity Loop

A research workflow with two deliberately separated stages:

- **Stage A** finds at most one question worth the user's attention and commissions a neutral brief.
- **Stage B** starts in a fresh context, reads only that brief plus its own protocol and live sources, and
  researches it independently.

The separation is the point. The researcher must not inherit the reasoning that produced the commission.
Do **not** collapse the two stages into one prompt, one context, or a generic "research this topic" pass.
If the runtime cannot provide a fresh Stage B context, the workflow reports that it cannot run rather than
faking independence.

## Use when

- The user wants a proactive research workflow that produces one genuinely new question, not a digest.
- They want question selection and research execution judged separately.
- They want a private Feed artifact, not a task, an inbox card, or a public blog post.

## What it is not

- Not a generic facts digest, news roundup, or "explain this industry" loop.
- Not a task generator. It never creates a task, ticket, or inbox card.
- Not a single-stage researcher. Selection and execution stay separate.
- Not a quality claim. The Stage A form contract improves form compliance; its subjective benefit is
  **unvalidated**. See `references/stage-a-commission.md`.

## Contract at a glance

| Key | Default | Meaning |
|---|---|---|
| Destination | `feed` | One private Feed dispatch, or nothing. Local fallback is `written-to-outbox`, never "published". |
| Stage A schedule | Daily, 06:00 user-local | Discovery and commissioning. At most one commission per day. |
| Stage B schedule | Daily, 07:30 user-local | Independent research, editorial gate, finalize. |
| Finalize sweep | Daily, 08:30 user-local (optional) | Deterministic backstop for a PUBLISH verdict whose Stage B died before finalize. |
| Volume | ≤1 question/day; zero valid | A no-question day is a successful Stage A run. |
| Gate | Weighted ≥80%, usefulness ≥4, discovery ≥4, evidence ≥3 | Plus the editorial gate's weighted ≥80%, usefulness ≥4, evidence ≥4, no major factual issue, not a duplicate. |
| State | `.orbit/workflows/curiosity-loop/` | Question ledger, commissions, audits, research, editorial verdicts, runs. |
| Runtime | Hermes or OpenClaw | Stage separation is a context boundary, not a specific API. |

## The separation invariant

| Stage A may read | Stage B may read |
|---|---|
| goals, projects, activity, notes, product history, prior questions, seeds | the commission file |
| its own audit notes | the Stage B protocol (`references/stage-b-research.md`) |
| external sources for discovery | live external sources |
| prior published items for novelty | the editorial gate's criteria |

Stage B must **not** read the Stage A audit file, the selector's context notes, the user's goals document,
the full question history, or previous runs. If a tool result surfaces them, ignore the content. Independence
means independent judgment, not ignorance of the use case: the commission may describe the application
context, and that is intentional.

The editorial gate runs after Stage B and may see the commission, the research record, the Stage A audit
file, and the user's focus. It judges relevance, so it is allowed context that the researcher was denied. It
scores; it does not publish or change state.

## Context discovery (Stage A only)

Use the same adaptive ladder as the other workflows, but weight it toward:

1. **Goals and live decisions** — what the user is trying to make happen, and what belief or decision a
   finding could move.
2. **Actual artifacts** — 2–4 real things: a recent document, product surface, workflow, page, dataset, or
   open decision. Sample them; do not ingest a whole knowledge base.
3. **Prior questions and published items** — the novelty ledger. Compare mechanism *and* application.
4. **Seeds** — links or notes the user supplied. Consume unread seeds first; they are leads, not conclusions.
5. **External scan** — deliberately outside the usual neighbourhood. Not another roundup of the same
   industry.

Full ladder and tier rules: `references/context-discovery.md`.

### Tiers

| Tier | Behaviour |
|---|---|
| **Rich** | Goals and actual artifacts are available. Four lenses, 4–6 candidates, full gate. |
| **Moderate** | Only one category is strong. Three candidates; application context must be concrete; label inferred goals. |
| **Sparse** | No goals and no usable artifact. Do not commission a personalised question. Write a coverage note with up to three one-line questions or one seed suggestion; at most once per 7 days. |

Never invent a persona, a goal, or an application context. If the commission would be generic, it is not
eligible.

## Stage A — discovery and commissioning

### 1. Read

Read the live goals, the 2–4 actual artifacts, the prior-question ledger, recent published items, and
unread seeds. Record what was actually opened in the audit file.

### 2. Four lenses

| Lens | Starting point | What makes it land |
|---|---|---|
| **Strategy** | A live goal, bottleneck, or assumption | A materially different way to reach it |
| **Inspiration / teardown** | A real external publication, product, creator, or community | A specific technique or design worth adapting |
| **Cross-domain transfer** | A mechanism outside the immediate field | The analogy explained, and where it breaks |
| **Artifact / decision** | A specific document, surface, workflow, or pending choice | Better evidence or a better approach for work already underway |

Generate 4–6 candidates spanning at least three lenses. Diversity is pressure, not a quota: a weak
cross-domain analogy does not win because the lens is due.

Each candidate records:

- the lead;
- the lens;
- the artifact, goal, audience, or decision it touches;
- the belief or decision it could change;
- the evidence that would move it, and in which direction;
- the finding that would surprise the user;
- the likely external evidence;
- the new mechanism versus prior questions and items;
- what finding would kill it.

Reject generic topical questions, obvious advice dressed as research, recycled mechanisms, unsupported
predictions, and anything whose "application" is mentioning the product in the last paragraph.

### 3. Eligibility screen (before scoring)

These are pass/fail. A high score cannot rescue a failure. Record the answers in the audit file.

| # | Test | Passes only if |
|---|---|---|
| **E1** | Named belief or decision | It names one specific current belief ("I assume X because Y") or pending decision, in one sentence, that a finding could confirm or overturn. A topic name or "it could be useful" does not pass. |
| **E2** | Move condition | It states the evidence that would move that belief or decision, and the direction: "if the evidence shows W, the move is V instead of the current course." If no concrete finding could change what the user believes or does, it is ineligible. |
| **E3** | Disconfirmation is possible | It names at least one plausible, checkable finding that would contradict the current belief or the premise. If every plausible finding merely confirms what the user already thinks, it is ineligible. |
| **E4** | Not already covered | Against the question ledger, prior publications, and this run's seeds: the same mechanism *and* application are not already covered, and the difference from the closest prior item is stated. A re-worded answered question is ineligible. |

Drop a candidate that fails any test, before scoring, and list the failed test in the audit file.

> **Unvalidated label.** This four-field form changed the commission artifact in the source evidence
> (6/6 vs 2/5 present, no measured coverage cost), but it did **not** establish a quality improvement for
> the resulting question or answer. The form is a contract, not a proven improvement.

### 4. Score and select

Score only candidates that passed E1–E4. Use 1–5 per criterion:

| # | Criterion | Weight | 5 means |
|---|---|---|---|
| 1 | User usefulness | 30% | Could change a strategy, creative direction, decision, or reading of a live opportunity |
| 2 | Discovery value | 25% | A substantive new mechanism, example, or counterintuitive insight |
| 3 | Evidence availability | 20% | Credible external evidence exists and can be independently investigated |
| 4 | Concrete application | 15% | A specific goal, audience, surface, or decision makes the connection explicit |
| 5 | Portfolio variety | 10% | Meaningfully different lens/mechanism/source versus the last ~14 items |

Gate: eligible on E1–E4, weighted ≥80%, usefulness ≥4, discovery ≥4, evidence availability ≥3. A
no-question day is a successful run. Never lower the gate or the eligibility screen to fill the slot.

Diversity check: review the last ~14 published items for lens, subject, application, mechanism, and source
domain. If one lens exceeds half, or cross-domain has been absent for seven publications, widen the scan
rather than publish a weak candidate. Log any exception.

### 5. Write the commission and the audit

`commission.json` is the only thing Stage B sees:

```json
{
  "question": "<what can be learned about X, and under what conditions does it work>",
  "lens": "strategy | inspiration | cross-domain | artifact",
  "application_context": "<a short factual description of the goal, audience, current approach, or artifact>",
  "belief_or_decision": "<the one belief or decision this could change>",
  "move_condition": "<the evidence that would move it, and the direction>",
  "disconfirming_finding": "<the finding that would most surprise the user by weakening the premise>",
  "closest_prior": "<the closest existing question or published item>",
  "difference_from_prior": "<how this differs>",
  "boundaries": "<what is out of scope>",
  "deliverable": "<what a useful answer looks like>"
}
```

Rules:

- The commission must stand alone. If it needs the audit file, rewrite it.
- It may describe the application context; that is not a leak. It may not contain the selector's preferred
  answer, private maps, personal jargon, or a summary of the selector's reasoning.
- Validate the form:

```bash
python3 scripts/validate_commission.py --commission run/stage-a/commission.json
```

Exit `0` = form complete, `1` = form incomplete. This checks **form only**. It is not a quality score.

Write `run/stage-a/audit.md` (never shown to Stage B):

```markdown
# Discovery audit — <title>
## Why this candidate
## Sources actually opened (paths) and what they showed
## Eligibility screen
| # | Candidate | E1 belief/decision | E2 move condition | E3 disconfirming finding | E4 closest prior coverage | Eligible? |
## Candidates considered (eligible only)
| # | Candidate | Lens | Useful | Disc | Evid | App | Var | Total |
## Candidates dropped as ineligible (test failed, one line each)
## Scores for the winner
## Diversity review (last ~14 items)
## Seeds consumed
## What would make this the wrong thing to pursue
```

Register the commission in the question ledger with a stable id and slug. At most one commission per day.

## Stage B — independent research

### 1. Claim

Claim today's commission, or wait a bounded time for a late Stage A. If there is no qualifying commission,
write `run/stage-b/00-none.md` and stop. That is a successful quiet run.

### 2. Read only the allowed inputs

- the `commission.json` path returned by the claim;
- `references/stage-b-research.md` and `references/editorial-gate.md`;
- live external sources.

Do not open the audit file, the user's goals, the Work/Feed history, prior runs, or the selector's notes.
If a tool surfaces them, ignore the content.

### 3. Research

Work like a journalist with a deadline and a sceptical editor:

- **Plan first.** Write 4–7 lines: sub-questions, what settles each, where it lives, what would falsify the
  emerging answer.
- **Search widely, read primary.** Prefer the paper, filing, pricing page, repository, changelog, dataset, or
  documentation over commentary. Secondary sources orient; they do not settle.
- **Verify the example, not just the claim.** Confirm the artifact exists, what it actually does, and what
  its outcome evidence really shows. Separate causal evidence, observed implementation, self-reported
  results, and inference.
- **Seek contradiction.** Look for evidence against the emerging answer and for competing explanations.
- **Test the transfer.** Name the mechanism, and name where the analogy breaks in this context.
- **Go one level deeper than page one.** The value is in what a summary would miss.
- **Never fabricate.** No invented sources, numbers, quotes, or studies. A missing source is data.

Depth target: 8–20 substantive sources, or a focused teardown supported by a few strong primary artifacts
plus independent checks. The exception must be explicit in the research file. A three-result summary is not
research.

### 4. Write the research record

```markdown
# Research — <question>
**Commission:** <id> · **Completed:** <date>
## Question
## Direct answer            (3–8 sentences, confidence stated)
## Significant findings    (6–12: claim, evidence, source)
## Evidence                (URL + what it establishes; primary flagged)
## Example teardown        (what the real artifact actually does; verified vs claimed)
## Counter-evidence and competing explanations
## Limits of the transfer  (what would not carry over)
## Limitations and unresolved uncertainties
## Sources                 (numbered, full URLs)
## Confidence              (low/medium/high, one line each)
```

It must stand alone for a reader who never sees the commission.

### 5. Editorial gate

Run the gate in a separate context that may see the commission, the research record, the Stage A audit, and
the user's focus. It judges relevance and credibility; it is allowed the context the researcher was denied.
Score 5 criteria (usefulness 30, evidence 25, novelty 20, application 15, clarity 10). Publish only at
weighted ≥80%, usefulness ≥4, evidence ≥4, no unresolved major factual issue, and not substantially
duplicative. A decision not to publish is a successful run.

Write `editorial.md` with the scores, the justification, and `Decision: PUBLISH | REJECT`. On PUBLISH,
write the article:

```markdown
# <claim-shaped title>
<abstract: 2–3 sentences, the finding and why it matters>
<body: the argument, examples, mechanism, limits, and implications, with inline sources>
## Sources
1. <full URL> — what it establishes
```

### 6. Finalize — mandatory

Whatever the verdict, finalize in the same run:

- PUBLISH: create and publish one Feed item through the deterministic adapter, with a stable
  idempotency key derived from the commission slug:

```bash
python3 scripts/deliver.py publish --destination feed \
  --item stage-b/article.json --state state --key workflow:curiosity-loop:<slug>
```

  The adapter writes the article to `state/outbox/`, creates and publishes a dispatch, and reads it back
  (`GET /api/v1/dispatches/:slug`). Only the read-back produces `delivered-to-feed` (exit 0). A local
  write is `written-to-outbox` (exit 4) and is never recorded as published; a refusal or read-back
  mismatch is `delivery-failed` (exit 5). If the run is not `delivered-to-feed`, it has failed: report it,
  and do not claim success. Retry an unconfirmed article with `deliver.py reconcile` — never hand-roll a
  second publish.
- REJECT: record the verdict and close the question. No Feed item.

The finalize step is the only path to a terminal state. It is idempotent: if a previous attempt half-
succeeded, it detects the live item and closes the local record instead of duplicating it. Do not hand-roll
a publish around it.

**Backstop:** an optional deterministic sweep may re-deliver a PUBLISH verdict whose run died before
finalize, by running `scripts/deliver.py reconcile` over the state directory. It is a safety net, not a
licence; always attempt finalize first.

## Output contract

- One Feed item per published question, or nothing.
- Title is a finding or a question worth reading, not a topic label.
- Abstract is 2–3 sentences; body carries the evidence, mechanism, examples, limits, and implications.
- Sources are numbered with full URLs. Every factual claim that matters is traceable to a source.
- No selector reasoning, audit metadata, scores, or process notes in the published item.

## Abstention contract

| Situation | Output |
|---|---|
| No candidate passes E1–E4 or the gate | `stage-a/none.md`; no commission; successful run |
| No qualifying commission for Stage B | `stage-b/00-none.md`; successful quiet run |
| Research collapses the premise | `research.md` records why; editorial REJECT; no item |
| Editorial REJECT | `editorial.md` with scores and reason; no item |
| Isolation unavailable | Do not run Stage B; report the operational failure. Do not fake independence. |
| Publish/read-back failure | Operational failure; report loudly; do not claim published |

A no-question day is not a failure. Never manufacture a question to fill a schedule.

## Duplicate prevention

Before selecting a commission:

1. **Question ledger** — prior ids, slugs, question text, mechanism, application, status.
2. **Published items** — check by slug and by mechanism + application, not just title.
3. **Seeds** — consumed idempotently; a seed already used is not a new lead.
4. **Closest prior** — the commission states the closest prior question or item and how it differs.

A re-worded answered question is not eligible. A related question is eligible only when the mechanism or
application is materially different and the difference is stated.

## Feedback and learning

Read whatever the destination exposes after publication: reactions, dispositions, replies, and the editorial
verdict history.

- **Acted on / useful** — the item landed; do not re-commission the same mechanism and application unless
  the situation materially changed.
- **Rejected by the editor** — the reason is a signal about relevance or evidence, not a rule from one case.
  If the same reason recurs across independent commissions, record a small dated lesson for Stage A.
- **No signal** — unknown, never positive. Do not treat silence as validation.
- **Seeds** — mark consumed; a seed already used is not a new lead.

A single reaction is an anecdote. Do not overfit the next commission to one disposition, and never ask the
user to justify a decision.

## Failure handling

- **Stage A tool failure** → retry twice, then write `stage-a/none.md` with the failure; do not commission a
  half-formed question.
- **Stage B research failure** → retry the failed step at most twice, then write an honest `Confidence: low`
  section naming the gap, or mark the question `failed` with a reason. Never leave it `researching` forever.
- **Editorial gate unavailable** → do not publish. Record the run as failed; the optional sweep may pick up
  a verdict only if a verdict was actually written.
- **Finalize failure** → report it; do not swallow it as a quiet success.
- **Destination read-back failure** → treat the item as unpublished; record the failure.

## Versioning and installation

- Package version: `1.1.0`. Workflow id: `wfdef_curiosity-loop` (legacy alias `orbit.workflow.curiosity-loop`).
- `workflow.json` carries the stable id, version, three schedules, destination, and deterministic component.
- Installation, schedule idempotency, and distribution belong to the packaging workflow. This skill never
  writes a scheduler entry itself.
- On upgrade: preserve the question ledger, commissions, research, and editorial records; migrate state by
  schema version; never duplicate a schedule or overwrite the user's focus.

## Boundaries

- Private Feed only. Never a public blog, outreach, email, or purchase.
- No task, ticket, or inbox card.
- No external write except the one Feed item through finalize.
- Read only sources the user made available. Do not exfiltrate private material into a published item.

## References

- `references/context-discovery.md` — Stage A source ladder and tier rules.
- `references/stage-a-commission.md` — the E1–E4 form contract and the unvalidated label.
- `references/stage-b-research.md` — the independent research protocol.
- `references/editorial-gate.md` — the five-criterion gate.
- `references/examples.md` — representative commission, research record, and editorial verdict.
- `scripts/validate_commission.py` — form-only validator.
- `tests/test_validate_commission.py` — form regression suite.
