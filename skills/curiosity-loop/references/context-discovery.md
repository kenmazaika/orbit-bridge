# Context discovery — curiosity loop (Stage A)

Stage A discovers and commissions. Stage B deliberately does not use this ladder; its only inputs are the
commission, its protocol, and external sources. Keeping discovery on one side of the boundary is what makes
the two-stage design real.

## 1. What to look for

Weight the probe toward the material that can turn a topic into a question that could change something:

1. **Goals and live decisions** — what the user is trying to make happen, what belief they are acting on,
   what decision is pending.
2. **Actual artifacts** — 2–4 real things: a recent document, product surface, workflow, page, dataset,
   open decision, draft, or experiment. Sample them; do not ingest an entire knowledge base.
3. **Prior questions and published items** — the novelty ledger. Compare mechanism *and* application.
4. **Seeds** — links or notes the user supplied. They are leads, not conclusions; consume unread seeds
   first.
5. **External scan** — deliberately outside the usual neighbourhood. Not another roundup of the same field.

## 2. Probe, then read

Use `shared/context_probe.py` if installed, or perform the same checks manually: exists, readable, non-empty,
fresh. Do not claim a source was read when it was only probed.

```bash
python3 shared/context_probe.py --config context-sources.json
```

## 3. Coverage table

Write it in the Stage A audit:

| Source | Status | What it gave this run |
|---|---|---|
| goals / decisions | integrated · available-but-empty · unavailable | the live goal or pending decision |
| actual artifacts | … | the specific artifact sampled |
| prior questions | … | closest mechanism + application |
| published items | … | closest prior item |
| seeds | … | consumed or unread |
| external scan | … | the outside field touched |

An unavailable source is a stated gap. A commission that depends on it is not eligible.

## 4. Tiers

### Rich

Goals plus actual artifacts are available. Four lenses; 4–6 candidates; full eligibility screen and gate.

### Moderate

One category is strong, the other thin. Three candidates; application context must be concrete; any goal
statement is labelled `inferred`; prefer artifact/decision and teardown lenses over a broad strategy claim.

### Sparse

No goals and no usable artifact. Do not commission a personalised question. Options:

- a coverage note with up to three one-line questions;
- one seed suggestion the user can accept or reject;
- no output at all.

At most once per 7 days, deduped in the ledger. Record `skipped — context insufficient`. Never invent a
persona or an application context to make the pipeline run.

## 5. Sampling actual artifacts

Read the real thing, not a summary:

- a recent document and its call to action or conclusion;
- a product surface and its live state;
- a workflow and its last result;
- a dataset and its schema;
- an open decision and the evidence already gathered.

If access fails, say so. Do not describe an artifact you could not open.

## 6. Novelty ledger

The ledger records, per question or published item:

- id, slug, date, status;
- the question or claim;
- the mechanism;
- the application context;
- the source domain;
- the closest prior item and the stated difference.

Before commissioning, compare **mechanism and application**, not titles. A question about the same mechanism
in a different application can be new; the same mechanism in the same application is a duplicate even if
the wording differs.

## 7. Seeds

Seeds are operator-supplied links or notes. Consume unread seeds first, but treat them as leads:

- record the seed id as consumed;
- verify the claim independently;
- do not let a seed bypass E1–E4;
- a seed that only confirms what the user already believes is not a question.

## 8. Privacy

Read only sources the user made available. Do not read credential stores or unrelated personal files.
Summarize; do not copy private material into the commission or the published item.
