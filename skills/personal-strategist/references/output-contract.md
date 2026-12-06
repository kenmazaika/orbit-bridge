# Output and citation contract — personal strategist

## 1. The note

300–500 words, five sections, no rubric scores and no process narration.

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

Rules:

- **Title is a claim, not a subject.** "Who already links to the write-up, and why they would link to
  yours" beats "Backlink strategy".
- No SEO framing, no call to action, no closing summary, no "in conclusion".
- The body carries the argument. Do not move the novel claim into a metadata field the reader never sees.
- One implication, not a backlog. If the main output is work for the user, cut it.
- Shorter is fine. Padding to hit 300 words is a failure.

## 2. Citation record

A draft is a JSON object:

```json
{
  "decision": "publish",
  "body": "<the note body>",
  "novelty_claim": "<the one-sentence gap this note establishes>",
  "citations": [
    {
      "quote": "<verbatim from a stage-1 source>",
      "source_file": "records.md",
      "record_id": "## 3. INTENT"
    }
  ]
}
```

Rules:

- `quote` is verbatim from a **stage-1** source (material the run actually read), not from the research
  dossier.
- `source_file` is relative to the sources root and must resolve inside it.
- `record_id` names the containing record **or an enclosing section**. The corrected locator accepts both;
  the tighter rule produced false negatives on section-level citations.
- Every numeral in `novelty_claim` must appear in a cited record or quote.
- The quote must appear in the note body.
- The body must contain at least one external `http(s)` URL.

Derived files (the research dossier, analysis notes) are **not citable**. Pass them with `--derived`.

## 3. The gate

```bash
python3 scripts/citation_gate.py \
  --draft run/04-draft.json \
  --sources context/sources \
  --derived context/analysis.md
```

Exit codes: `0` pass or skip, `1` reject, `2` bad input.

On reject:

1. fix the citation once;
2. re-run the gate;
3. if it still rejects, write `04-skip.md` with the gate JSON and stop.

Never publish with the gate unavailable, never edit the gate to fit a draft, and never describe the gate as
checking novelty or the one-sentence gap. It checks citations, numerals, quote placement, and the external
URL. Those are the only claims it can defend.

## 4. Destination adapter

The skill does not assume a specific API. An adapter must provide:

| Operation | Requirement |
|---|---|
| `create(item, idempotency_key)` | Creates one item. The same key must not create a second item. |
| `read(id or slug)` | Returns id, title, body, status, and citations. |
| `exists(slug or claim fingerprint)` | Used by duplicate prevention. |
| `feedback(id)` | Returns reactions/dispositions, or an explicit "unavailable". |

Feed item fields:

```json
{
  "title": "<claim>",
  "description": "<one line>",
  "category": "<optional>",
  "body": "<markdown note>",
  "citations": [{"quote": "...", "source_file": "...", "record_id": "..."}],
  "idempotency_key": "workflow:personal-strategist:<slug>"
}
```

Publishing is complete only when a read-back returns the matching id, title, and a published status. An
unauthenticated HTTP 200 is not proof. If the read-back fails, the item is unpublished: record it, report
it, announce nothing.

The destination adapter is deterministic: `scripts/deliver.py publish --destination feed` writes the item
to `state/outbox/`, creates and publishes a dispatch in the product Feed, and reads it back
(`GET /api/v1/dispatches/:slug`). Its exit code is the destination state:

| Exit | State | Meaning |
|---|---|---|
| 0 | `delivered-to-feed` | The product API read back the published dispatch. |
| 4 | `written-to-outbox` | The item is durable locally; the Feed is **not** confirmed. |
| 5 | `delivery-failed` | The Feed refused, or read back a different item. |
| 3 | `held` | Nothing was sent (abstention, duplicate, cap). |

`written-to-outbox` is never described as published. A later run may retry with the same
idempotency key; `deliver.py reconcile` re-posts every unconfirmed outbox entry and only then records
`delivered-to-feed`.

## 5. Decision record

Every run writes `05-decision.md`, including skips:

```markdown
# Decision — <date>
- Outcome: published | skipped
- Lens: <lens>
- Winning question: <question>
- Score: initial <n>/25 · final <n>/25
- Reason: <one line>
- Slug: <slug>
- Destination id: <id or none>
- Gate: PASS | N/A | REJECT (<reason>)
- Material hash: <hash>
```

Every run also appends one row to `runs.jsonl` and updates `last-run.json`.

## 6. Skip record

```markdown
# Skip — <date>
- Outcome: skipped
- Reason: no candidate cleared the gate | duplicate | no material change | context insufficient | gate rejected | destination unavailable
- Closest candidate: <question>
- Score: <n>/25 (<failed dimensions>)
- Coverage: <rich | moderate | sparse; missing sources>
- Gate: <PASS | N/A | REJECT and why>
- Next check: <what new evidence would justify a run>
```

A skip is not a failure. It is the correct output when the evidence does not support a note.

## 7. Announcement

Optional and short:

```
<title>
<one-sentence insight>
<one implication>
<link or "delivered to your Feed">
```

No motivational framing, no "great news", no emoji. On a skip, no announcement unless the user explicitly
configured a status line.
