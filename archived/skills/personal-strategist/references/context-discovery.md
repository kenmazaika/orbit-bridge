# Context discovery — personal strategist

The workflow must work with a rich workspace, a modest one, or almost nothing. It discovers sources rather
than requiring a profile. This reference defines the ladder, the coverage table, and the tier rules.

## 1. Candidate source ladder

Probe in this order. Stop reading a category when it is clearly irrelevant to the day's question; do not
ingest everything.

### A. Goals and preferences

- Agent memory, profile notes, pinned instructions.
- A charter, goals file, or "about" document.
- A README, roadmap, or strategy note in an active project.
- An intent map or planning document, **if one exists**. Do not require this structure.
- Explicit user statements in recent conversations.

What to extract: the live goal, the constraint, the belief the user is acting on, and what they said they
do **not** want. Keep the source and the quote.

### B. Active projects and workspaces

- Repositories and project directories with recent activity.
- Task boards, issue trackers, open work, handoffs, unresolved recommendations.
- Documents with recent edits that are not generated artifacts.

What to extract: the project's intended outcome, its next action, its last real change, and any gap between
what the notes say and what the files show.

### C. Recent activity

- Conversation/session history.
- Commits, shipped changes, published artifacts.
- Decisions, rejections, and reversals.
- Notes written by the user, not by a cron job.

What to extract: 3–6 concrete items with a date or path. A recent modification is a signal, not an insight.

### D. Knowledge systems

- Markdown/Obsidian vault, wiki, docs, permanent notes, a research index.
- Prior workflow outputs and their feedback.

What to extract: prior conclusions, reusable assets, and contradictions. Do not copy an entire knowledge
base into context; use progressive disclosure.

### E. Product history

If the runtime exposes it: Feed/Inbox/Work/Artifact history, dispositions, reactions, published items.

What to extract: what has already been said, what the user acted on, what they rejected, and what is still
open. This is the strongest duplicate-prevention source.

### F. Feedback

- Reactions: useful, already knew, not relevant, acted on.
- Dispositions: moved to work, marked read, dismissed, declined, executed.
- Explicit replies with a reason.

What to extract: reasons, not just outcomes. A disposition without a reason is a weak signal; no signal is
unknown, never positive.

## 2. Probe first, read second

Use `shared/context_probe.py` when available:

```bash
python3 shared/context_probe.py --config context-sources.json
```

The config lists candidate sources with a name, kind, and path. The probe reports `available`, `empty`,
`missing`, or `unreadable`, plus an mtime. It **does not read contents**, so running it cannot leak private
material into the prompt.

If the script is not installed, perform the same checks manually: does the path exist, is it readable, is
it non-empty, how fresh is it? Do not claim a source was read when it was only probed.

## 3. Coverage table

Write this before generating candidates. It is part of `00-context.md`.

| Source | Status | What it gave this run |
|---|---|---|
| goals / preferences | integrated · available-but-empty · unavailable | the live goal, with a quote or path |
| active projects | … | the project and its next action |
| recent activity | … | 3–6 concrete items |
| knowledge system | … | prior conclusions or assets |
| product history | … | prior items, reactions, open work |
| feedback | … | reasons, dispositions, or "none" |

Rules:

- `available-but-empty` is not proof of absence. Say what was empty.
- `unavailable` is a stated gap. Never reconstruct it from imagination.
- Publication must never depend on an unavailable source. If the only goals source is unavailable, the
  workflow is at most **moderate**, not rich.

## 4. Tier rules

### Rich

At least one goals/preferences source and one activity/projects source are integrated, plus prior output or
feedback.

Behaviour: full pipeline, all eligible lenses, five candidates, normal gate.

### Moderate

One or two categories, but not both goals and activity; or the only goals source is inferred from a README
or commit history.

Behaviour:

- three candidates, not five;
- no strategic-challenge lens unless a real goals source is present;
- every goal statement labelled `inferred`;
- prefer questions about a concrete artifact over questions about identity or direction;
- note the missing category in the coverage table.

### Sparse

No usable source, or only empty/unreadable sources.

Behaviour:

- do not run the normal pipeline;
- do not publish an "insight";
- produce one context-building artifact: a short coverage note plus up to three one-line questions, or one
  concrete proposal for a source to connect;
- at most once per 7 days, deduped in the seen ledger;
- record the run as `skipped — context insufficient`.

A context-building artifact is useful when it is specific: "I can see a repository and recent commits, but
no statement of what you are optimizing for. Which of these is the goal: shipping the feature, growing the
audience, or reducing maintenance?" is better than "Please configure your profile."

## 5. Questions are a last resort

Do not open with a questionnaire. Ask only when:

- a decision is genuinely blocked, and
- the answer changes the output, and
- the question can be answered in one line.

Never ask for information that is already discoverable. Never ask the user to restate their goals if a
goals document exists. Never make the workflow's first act a form.

## 6. Provenance labels

Every statement about intent carries one label:

- **observed** — read directly from a source, with a path/quote.
- **inferred** — a conclusion from evidence; say what evidence.
- **assumed** — a working assumption, stated so it can be corrected.
- **unknown** — not available.

`inferred` never becomes `observed` by repetition. A note that depends on an `assumed` goal must say so.

## 7. Privacy

- Read only sources the user has made available to the agent.
- Do not read credential stores, private keys, or unrelated personal files.
- Summarize; do not copy large private passages into a Feed item.
- If a source looks like it contains secrets, skip it and record it as intentionally excluded.
