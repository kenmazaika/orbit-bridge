# Editorial gate — curiosity loop

The gate protects the user's attention. It runs after research, in a separate context that may see the
commission, the research record, the Stage A audit, and the user's focus. It judges relevance and
credibility; it is allowed the context the researcher was denied.

It scores and decides. It does not publish, edit state, or rewrite the research.

## Criteria

Score 1–5 each.

| # | Criterion | Weight | 5 means | 1 means |
|---|---|---|---|---|
| 1 | Usefulness to the user's actual work | 30% | Changes a strategy, creative direction, decision, or reading of a live opportunity | Could be sent unchanged to anyone |
| 2 | Evidence quality and credibility | 25% | Primary, checkable, contradictions handled, uncertainty stated | Thin, secondary-only, or overreach |
| 3 | Novelty of mechanism or perspective | 20% | A mechanism or example the user almost certainly does not have | Recycled advice |
| 4 | Quality of application / transfer | 15% | Specific surface, adaptation described, limits of transfer named | A project name pasted into a generic recommendation |
| 5 | Clarity and usefulness of the read | 10% | Leads with the finding, skimmable, no padding | Heading soup, process narration |

`weighted = (0.30·use + 0.25·evid + 0.20·novelty + 0.15·application + 0.10·clarity) / 5 × 100`

## Gate

Publish only if:

- weighted ≥ **80%**;
- usefulness ≥ **4**;
- evidence ≥ **4**;
- no unresolved major factual issue;
- not a repeat of a recent published item without new evidence, mechanism, or application.

Otherwise REJECT. A rejection is a successful run.

## Hard rejections

- It reads like an industry report that would fit almost anyone.
- The "application" is a generic recommendation with the user's project name inserted.
- The analogy is asserted rather than explained, or the example's outcome is unverifiable.
- The headline promises more than the evidence establishes.
- A number that drives the conclusion is single-source and presented as settled.

A well-supported **negative** finding can pass if it genuinely changes the user's options. A polished,
well-cited article can fail for lack of relevance.

## Output

`editorial.md`:

```markdown
# Editorial decision — <title>

| Criterion | Score | Justification |
|---|---|---|
| Usefulness to the user's actual work | n/5 | … |
| Evidence quality and credibility | n/5 | … |
| Novelty of mechanism or perspective | n/5 | … |
| Quality of application / transfer | n/5 | … |
| Clarity | n/5 | … |
| **Weighted** | **nn%** | |

**Decision:** PUBLISH | REJECT
**Duplicate of:** <slug or none>
**Reason:** <one or two sentences>
```

On PUBLISH, also write `article.md`:

- title is a claim or a question worth reading, not a topic label;
- abstract is 2–3 sentences: the finding and why it matters;
- body carries the evidence, mechanism, examples, limits, and implications, with inline sources;
- sources are numbered with full URLs.

## Calibration warning

Do not treat this rubric as a validated absolute ruler. In the source evaluation, a comparable content
rubric rejected 12/12 real answers and published 1/4 human-killed controls; it failed its own negative
control. This gate is a structured editorial screen, not a measurement of quality. Where a score is close,
prefer the evidence and the user's attention over the number.

Do not inflate scores to keep a publishing cadence. A no-publish day is valid.
