# Quick Wins — selection rubric

Score each dimension 1–5. Weighted total is normalised to 100. Two floors decide the outcome before the
total matters.

| Dimension | Weight | 1 | 3 | 5 |
|---|---|---|---|---|
| Strategic alignment | 20% | unrelated to any live goal | supports a goal indirectly | directly advances a named live goal |
| Potential impact | 25% | cosmetic | measurable but modest | changes an outcome the user cares about |
| Human attention (inverted) | 20% | 5 → needs hours of human work | 3 → needs a decision plus a small task | 1 → needs one approval or one short answer |
| Agent autonomy | 15% | agent can only advise | agent does most, human verifies | agent investigates, builds, tests, verifies end to end |
| Confidence | 10% | speculation | plausible, some evidence | verified against the live system |
| Feasibility | 5% | needs capabilities that do not exist | doable with effort | doable with what exists today |
| Risk | 5% | irreversible, external, or costly | reversible with care | reversible, internal, no commitments |
| Timeliness | 5% | no reason for now | mildly time-sensitive | decays if not done this week |

## Weighted formula

`score = Σ(dimension_score / 5 × weight) × 100`

Recommend only at **≥80** with all floors met.

**Attention is not a judgment call.** The value is looked up from the three recorded questions in
`attention-floor.md` (`scripts/attention_floor.py`). It is 1 or 2 when the floor passes and 3 when it fails;
there is no 4 or 5 to reason about, because a candidate that fails the floor is never scored for a card.
Record the three answers with their evidence in `02-attention.json` before scoring, and do not re-derive
them on a later run of the same candidate.

## Floors (hard)

- **Impact ≥4** — below this it is busywork, however cheap.
- **Human attention ≤2** — recorded, not judged: 3 means the human is doing the work.
- **Confidence ≥3** — unverified opportunities must be investigated further, not recommended.
- **Risk acceptable** — no irreversible or external action bundled into a "quick win".

A floor failure cannot be rescued by a high total. A candidate that fails a floor is out.

## Anti-patterns (auto-reject)

- Generic advice ("improve SEO", "post more consistently", "network more").
- Anything requiring the human to research, draft, or coordinate before the agent can start.
- Cosmetic-only changes with no outcome attached.
- A recommendation the agent could have executed itself.
- Building new infrastructure when an existing system already does it.
- The same proposal as last week without new evidence.
- A "human decision" that is really an approval for a config edit the agent can make and verify.
- A card whose only human action is "approve" with no real choice, spend, external send, public claim, or
  choice between named options.

## Attention scale (recorded, not chosen)

| Score | Meaning | Recorded as |
|---|---|---|
| 1 | One approval, one short answer, or one click. | Q1 yes · Q2 approval/choice · Q3 no |
| 2 | One decision plus a small input (a choice between named options). | Q1 yes · Q2 approval/choice · Q3 yes |
| 3 | A decision plus a small task, the human produces something, or the human must investigate first. | Q1 no, Q2 task/production/none |

The full tree and the record format are in `attention-floor.md`. If the human would have to investigate
before the agent can start, Q1 is `no` and the opportunity fails — no number to argue about.

## The one-sentence test

Can the card say, in one sentence, what the human must do? If not, it is not a quick win.
