# Quick Wins — selection rubric

Score each dimension 1–5. Weighted total is normalised to 100. Two floors decide the outcome before the
total matters.

| Dimension | Weight | 1 | 3 | 5 |
|---|---|---|---|---|
| Strategic alignment | 20% | unrelated to any live goal | supports a goal indirectly | directly advances a named live goal |
| Potential impact | 25% | cosmetic | measurable but modest | changes an outcome the user cares about |
| Human attention (inverted) | 20% | needs hours of human work | needs a decision plus a small task | needs one approval or one short answer |
| Agent autonomy | 15% | agent can only advise | agent does most, human verifies | agent investigates, builds, tests, verifies end to end |
| Confidence | 10% | speculation | plausible, some evidence | verified against the live system |
| Feasibility | 5% | needs capabilities that do not exist | doable with effort | doable with what exists today |
| Risk | 5% | irreversible, external, or costly | reversible with care | reversible, internal, no commitments |
| Timeliness | 5% | no reason for now | mildly time-sensitive | decays if not done this week |

## Weighted formula

`score = Σ(dimension_score / 5 × weight) × 100`

Recommend only at **≥80** with all floors met.

## Floors (hard)

- **Impact ≥4** — below this it is busywork, however cheap.
- **Human attention ≤2** — 3 or worse means the human is doing the work.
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

## Attention scale

| Score | Meaning |
|---|---|
| 1 | One approval, one short answer, or one click. |
| 2 | One decision plus a small input (a sentence, a link, a choice between two named options). |
| 3 | A decision plus a small task. |
| 4 | An afternoon of human work. |
| 5 | Hours or days of human work. |

If the human would have to investigate before the agent can start, the attention score is 3 or worse and
the opportunity fails.

## The one-sentence test

Can the card say, in one sentence, what the human must do? If not, it is not a quick win.
