---
name: personal-strategist
description: Daily evidence-led strategy note from your own work.
version: 1.1.0
author: Orbit
license: MIT
metadata:
  hermes:
    tags: [workflow, proactive, strategy, feed, research]
    workflow_id: wfdef_personal-strategist
  orbit:
    version: 1.1.0
    workflow: explore
    label: Personal Strategist
    result: other
---

# Personal Strategist

A private analyst with one reader: the user. It reads what they actually did, forms one research question
that could change a decision, investigates it outside their own material, and writes at most one short
note. Publishing is the delivery mechanism, not the goal.

**The character to preserve:** relevance, novelty, and evidence. No motivational filler, no generic
best-practice advice, no "you've got this", no task list. A day with nothing worth saying publishes
nothing, and that is a successful run.

## Use when

- The user wants a proactive strategic note that is grounded in their own work.
- They want a daily workflow that turns recent activity into one decision-relevant finding.
- They want a private Feed item, not a public blog post, a newsletter, or a task manager.

## What it is not

- Not a content generator, SEO engine, or public-writing workflow.
- Not a task generator. The output is one new understanding plus one implication, not homework.
- Not a generic industry digest. If the note could have been written for any user without knowing their
  work, it fails.
- Not an autonomous actor. It recommends; it does not execute, publish externally, spend, or contact anyone.

## Contract at a glance

| Key | Default | Meaning |
|---|---|---|
| Destination | `feed` | The host product's private Feed (an Orbit dispatch). Fallback: `written-to-outbox`, never described as published. |
| Schedule | Daily, 07:00 user-local | One run per day; the schedule is configurable and owned by the installer. |
| Volume | ≤1 note/day; 4–6/week target; zero valid | Two only if exceptional and genuinely different. |
| Length | 300–500 words | Shorter is fine when the evidence is thin. |
| Gate | ≥20/25, no dimension <3, grounding ≥4, novelty ≥3 | Plus the automatic fails below and the adversarial pass. |
| State | `.orbit/workflows/personal-strategist/` | User config, seen ledger, runs, last-run, citation-gate results. |
| Runtime | Hermes or OpenClaw | The workflow is a skill plus scripts; it does not depend on a specific scheduler API. |

## Context discovery

Do not assume a vault, a project name, a file layout, or a private object model. Discover what exists,
state what is missing, and adapt. Full ladder: `references/context-discovery.md`.

At the start of every run, probe candidate sources without reading everything:

1. **Goals and preferences** — agent memory, profile notes, pinned goals, a charter, a README/roadmap, a
   planning document, an intent map if one exists.
2. **Active projects and workspaces** — repositories, project directories, task boards, open work,
   documents with recent edits.
3. **Recent activity** — conversation/session history, commits, notes, decisions, published artifacts.
4. **Knowledge systems** — a Markdown/Obsidian vault, a wiki, docs, permanent notes, if present.
5. **Product history** — Feed/Inbox/Work/Artifact history through the runtime's API, if present.
6. **Prior workflow output and feedback** — the seen ledger, run records, reactions, dispositions.

Use `shared/context_probe.py` if it is installed alongside the skill; otherwise perform the same checks
manually. Record a coverage table before generating candidates:

| Source | Status | What it gave this run |
|---|---|---|
| goals | integrated / available-but-empty / unavailable | … |
| projects | … | … |
| activity | … | … |
| prior output | … | … |

A missing source is a stated gap, never a silent assumption. Publication must never depend on an
unavailable source.

### Tier behaviour

| Tier | What is available | Behaviour |
|---|---|---|
| **Rich** | At least one goals source and one activity/project source, plus prior output or feedback | Full pipeline. All eligible lenses. |
| **Moderate** | One or two categories, not both goals and activity | Narrower pipeline: 3 candidates, no strategic-challenge lens unless a goals source is present, and every inferred goal labelled `inferred`. |
| **Sparse** | No usable source, or only empty/unreadable sources | Do not run the normal pipeline and do not publish an "insight". Produce one context-building artifact: a short coverage note plus up to three one-line questions, or a single proposed source to connect. At most once per 7 days. |

Adaptive, not a questionnaire: ask only when a decision is blocked and the answer changes the output.
Never ask the user to fill in a long profile before the workflow can run.

**Provenance labels.** Every claim about the user's intent carries one of `observed`, `inferred`,
`assumed`, or `unknown`. `inferred` never becomes a fact by repetition.

## Pipeline

### 1. Frame the material

Write `00-context.md` (≤15 lines):

- **Focus in play** — the live goal or priority this period actually touched, with its source and label.
- **Recent work** — 3–6 concrete items with a date, path, or artifact name.
- **Decisions** — what changed direction.
- **Open problems** — what is being fixed repeatedly, or is stuck.
- **Assets** — existing work that could be reused.
- **Coverage gaps** — what could not be read.

Write `00-material.md` as the decision input: the specific notes, log entries, commit messages, artifact
names, open decisions, prior outputs, and feedback that this run is allowed to reason from. Compute
`00-material.hash` over that material only — never over the whole environment.

**Noise filter:** routine syncs, generated artifacts, cron logs, and a file being recently modified are
signals, not insights. Evidence is a user instruction, a decision, a repeated failure, a shipped change,
or a published artifact.

### 2. Generate candidates

Five **research questions**, not article topics. Each carries:

```markdown
### C1 · <question>
- **Trigger** — the specific recent work (path / date / quote)
- **Focus link** — which observed goal, project, or constraint this serves
- **Reality checked** — the artifact, record, or live evidence actually opened
- **Opportunity** — the specific gap, contradiction, pattern, or overlooked connection
- **Answer would change** — the decision, experiment, or asset it affects
- **Evidence that would kill it** — what result means "not worth publishing"
- **Lens** — distribution/reuse · systems/reliability · strategic challenge
```

A candidate with no trigger is invalid. "Grow the audience" is not a trigger; "the post shipped on
2026-11-10 and the analytics show 0 key events" is.

Automatic fails:

- a summary or inventory of the user's own material presented as an insight;
- a restatement of their stated goals without a new fact, pattern, contradiction, or connection;
- a recommendation for a capability their own notes document as already live, unless the evidence shows a
  specific failure in it;
- generic best-practice advice that could have been written without knowing their work;
- a speculative opportunity with no artifact, observation, or measurable evidence;
- a task list whose main output is work for the user.

### 3. Gate

Score every candidate 0–5 on the five dimensions in `references/rubric.md`:

| Dimension | Question |
|---|---|
| Goal alignment | Does this serve a specific observed goal or constraint? |
| Personal grounding | Is it built on a specific artifact plus verified live evidence? |
| Novelty | Does it add a fact, pattern, contradiction, or connection the user has not already stated? |
| Leverage | Could one implication matter within the next 30 days? |
| Evidence and actionability | Are observed facts separated from interpretation and hypothesis? |

Pass: total ≥20/25, no dimension <3, grounding ≥4, novelty ≥3, not a substantive duplicate, and survives
the adversarial pass in stage 4. If nothing clears the gate, write `04-skip.md` and stop. That is a
successful run.

### 4. Research

Independently investigate the selected question:

- **Outside the user's material.** At least one finding they could not reconstruct from their own notes,
  with a URL.
- **Artifact evidence.** At least one concrete artifact, code path, workflow, document, metric, or observed
  result. Name what was checked.
- **Adversarial pass.** Search for the case against the hypothesis. Record it under **Counter-evidence**.
- **Two-source rule for numbers.** Any number that drives the recommendation needs a second independent
  confirmation or is labelled `[single source]`.
- **Observed vs. inferred.** Separate what was observed, what it is interpreted to mean, and what remains a
  hypothesis.

If the premise collapses, do not salvage it. Re-rank the remaining candidates against what the research
established and continue with the new winner. Skip only when no candidate survives.

Write `03-research.md`:

```markdown
# Research — <question>
## Question
## What I found        (3–6 bullets, each with a link or an artifact reference)
## Counter-evidence
## What this changes
## Confidence         (high / medium / low, with why)
```

### 5. Write and validate

Write the note in `04-note.md`:

```markdown
## What I noticed
<the specific recent work, named — a post, a commit, a session, a number>

## What I found
<the research, with links; mark hypotheses as hypotheses>

## Why it matters
<what it changes for the user's stated goal>

## Evidence
- Observed: <specific artifact, code path, workflow, metric, or configuration>
- Interpretation: <what the observation suggests>
- Hypothesis / uncertainty: <what remains unproven>

## What I'd do
<one clear implication or experiment; not a task list>
```

Title: a specific claim, never a subject. No SEO, no call to action, no closing summary.

Then run the deterministic citation gate **before** publishing:

```bash
python3 scripts/citation_gate.py \
  --draft run/04-draft.json \
  --sources context/sources \
  --derived context/analysis.md
```

`04-draft.json`:

```json
{
  "decision": "publish",
  "body": "<the note body>",
  "novelty_claim": "<the one-sentence gap this note establishes>",
  "citations": [
    {
      "quote": "<verbatim from a stage-1 source>",
      "source_file": "records.md",
      "record_id": "## 3. INTENT",
      "doi": "10.1038/nature14539",
      "work_title": "Deep learning",
      "work_authors": ["LeCun"]
    }
  ]
}
```

`doi` (or `source_url`) is the locator of the external work the citation relies on; `work_title` (and
optionally `work_authors`) is how the draft describes that work. The gate resolves the locator and checks
that the work that resolves is the work the draft says it cited. Every external URL in the body must be one
of these declared locators — an unchecked link cannot reach the reader.

See `references/output-contract.md` for the full citation and output contract. The gate checks quote
verbatim, source resolution, record **or enclosing section** locator, numerals, quote-in-body, that every
body URL is a declared locator, that each locator resolves (a 404 is a rejection), and that the resolved
title/author match the cited work. It cannot check the one-sentence gap, novelty, or quality, and it cannot
check whether body prose characterises the paper correctly; do not describe it as doing so.

If the gate rejects: do not publish. Fix the citation once and re-run. If it still rejects, write
`04-skip.md` with the gate result and stop. If the gate **holds** (exit 3 — the locator could not be resolved
at gate time and is not cached), do not publish either: write `04-held.md` with the gate JSON and the reason,
so the finding stays held rather than becoming a published claim. A held citation is retried on a later run,
or replaced. Offline runs use the resolution cache; with no cache, the result is a hold. Never bypass the
gate, never strip the locator to force a pass, and never publish with the gate unavailable.

### 6. Publish or abstain

Publish only if the rubric still holds after research and the gate passes. Use the destination adapter:

- `feed` — write the item JSON, then deliver it deterministically:

```bash
python3 scripts/deliver.py publish --destination feed \
  --item runs/<date>/item.json --state state --key workflow:personal-strategist:<slug>
```

The adapter creates and publishes an Orbit dispatch through the product API and reads it back
(`GET /api/v1/dispatches/:slug`). Only a read-back produces `delivered-to-feed` (exit 0). A local write is
`written-to-outbox` (exit 4) and is never described as published; a refusal or a read-back mismatch is
`delivery-failed` (exit 5). Retry an unconfirmed item with `deliver.py reconcile`, never by hand.

Use an idempotency key derived from the workflow id and slug:
`workflow:personal-strategist:<slug>`. A read-back failure means the run is unpublished: report it, record
the decision, and announce nothing.

Then write `05-decision.md`:

```markdown
# Decision — <date>
- Outcome: published | skipped
- Lens: <lens>
- Winning question: <question>
- Score: initial <n>/25 · final <n>/25
- Reason: <one line>
- Slug: <slug>
- Destination id: <id or none>
- Gate: PASS | N/A | REJECT (<reason>) | HOLD (<unresolved locator>)
```

Update the seen ledger and `last-run.json`.

## Output contract

- One note, 300–500 words, with the five-section shape above.
- The body must carry the argument: the user's own material, the gap, and at least one external URL. Do not
  hide the argument in metadata fields the reader never sees.
- Citations are structured metadata attached to the item; the note body still has to make sense without
  opening them.
- No rubric scores, candidate lists, or process notes in the published item.
- Optional announcement: title · one-sentence insight · one implication · link. Never a motivational
  summary.

## Abstention contract

Write `04-skip.md` and record the decision when:

- there is no material change since the last run and no genuinely new evidence;
- no candidate clears the gate;
- the winner is a substantive duplicate of a recent note or an unresolved recommendation;
- context is sparse and the workflow cannot form a grounded question;
- the citation gate rejects after one rework;
- the citation gate holds an external source it cannot verify; the held reason is recorded and the note is
  not published;
- the destination is unavailable after one retry.

The skip record names the reason, the closest candidate and score, the coverage, and the gate result. Do
not publish a "nothing today" insight, do not fill the schedule, and do not send a motivational note.

**Idempotency uses the material hash, never the whole-environment hash.** If the hash is unchanged and
there is no new evidence, skip. The hash is a hint, not a veto: if the material contains genuinely new
evidence, proceed and say why in `00-context.md`.

## Duplicate prevention

Three checks before selecting:

1. **Seen ledger** — slug, title, normalized claim, date, status, destination id.
2. **Live destination** — check by slug and by claim fingerprint. A published item cannot re-enter through
   a malformed local row.
3. **Prior feedback** — `acted_on`/`useful` on a similar note means it landed; do not re-recommend unless
   the situation materially changed. `already_knew` means do not re-explain. `rejected` needs materially
   new evidence, not a rewording. No signal is **unknown**, not positive.

An open research question from the curiosity loop is not a duplicate and not a blocking decision. Only a
published artifact or a seen-ledger row counts as duplication.

## Feedback

Read whatever the destination exposes: reactions, dispositions, replies, or explicit user labels. Turn a
reason into a standing rule only when a reason was actually given; never ask the user to justify a
decision. Keep rules small and dated. A single reaction is an anecdote, not a rule.

If there is no feedback channel, treat feedback as unavailable in the coverage table. Do not invent
engagement.

## State and idempotency

```
<state_dir>/
├── config.json                 # user overrides: focus, schedule, destination, sources, windows
├── seen.jsonl                  # one row per published/skipped candidate
├── last-run.json               # date, outcome, score, slug, destination id, material hash
├── runs.jsonl                  # append-only run history
└── runs/<date>/
    ├── 00-context.md
    ├── 00-material.md
    ├── 00-material.hash
    ├── 01-candidates.md
    ├── 02-question.md
    ├── 03-research.md
    ├── 04-note.md | 04-skip.md
    ├── 04-draft.json
    ├── 05-decision.md
    └── 06-gate.json
```

`config.json` is user-owned and must survive upgrades. Never overwrite it from the package.

## Failure handling

- **A source is unreadable** → record it as unavailable, continue if the remaining context supports a
  grounded candidate, and name the gap in the note's uncertainty section.
- **The gate script is missing or errors** → fail closed: no publish. Record `gate unavailable` in the
  skip record.
- **The gate holds a locator** → fail closed: no publish. Record the held reason, retry on a later run when
  the locator resolves (the resolution cache keeps verified locators usable offline), or replace the
  citation. Never remove the locator to make the gate pass.
- **The destination read-back fails** → treat the item as unpublished; do not announce success; record it.
- **The run dies mid-way** → the next run reads the state, sees any unresolved intent, and reconciles
  before publishing. Never publish twice.
- **Retry a failed step at most twice.** After that, skip with an honest reason.

## Versioning and installation

- Package version: `1.1.0`. Workflow id: `wfdef_personal-strategist` (legacy alias `orbit.workflow.personal-strategist`).
- `workflow.json` carries the stable id, version, schedule, destination, and deterministic components.
- Installation, upgrade, schedule idempotency, and distribution are owned by the packaging workflow. This
  skill never writes a scheduler entry itself.
- On upgrade: preserve `config.json`, `seen.jsonl`, and `runs/`; migrate state by schema version; never
  silently duplicate a schedule or clobber a user's focus.

## Boundaries

- Private Feed or local outbox only. Never a public blog, outreach, email send, purchase, or production
  change.
- Recommendations are advice, never executed automatically.
- No paid services, no new vendors, no credentials or employer-confidential material in a note.
- Read only sources the user has made available. Summarize; do not exfiltrate.

## References

- `references/context-discovery.md` — the full source ladder and tier rules.
- `references/rubric.md` — the five-dimension gate and automatic fails.
- `references/output-contract.md` — note, citation, and destination contracts in detail.
- `references/examples.md` — representative published note, skip record, and gate result.
- `scripts/citation_gate.py` — the deterministic pre-publication gate (local quote checks plus external
  locator existence/identity resolution, with a cache and an explicit hold state).
- `tests/test_citation_gate.py` — the gate's regression suite (29 cases; resolution runs against a local
  stub resolver, no network).
