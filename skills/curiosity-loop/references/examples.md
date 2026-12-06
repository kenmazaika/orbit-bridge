# Representative outputs — curiosity loop

Structurally faithful to real commissions, research records, and editorial verdicts. Identifying details
have been removed. These show shape and judgment, not evidence about any particular user.

---

## 1. Commission (form-complete)

```json
{
  "question": "Under what conditions does a two-stage research loop outperform a single-pass researcher, and which measured outcomes distinguish the two?",
  "lens": "cross-domain",
  "application_context": "A daily research workflow that asks one question per day. It currently lets the same context select the question and answer it.",
  "belief_or_decision": "The current one-stage design assumes the selector's framing does not anchor the research. If it does, the two-stage split is worth its coordination cost.",
  "move_condition": "If independent research on held-out questions produces materially different findings from an informed pass, keep the split; if the findings converge on most questions, drop the split and simplify.",
  "disconfirming_finding": "A controlled comparison showing that a fresh research context produces the same or weaker findings than the informed context would weaken the premise.",
  "closest_prior": "A prior note argued that question selection and research execution should be separated.",
  "difference_from_prior": "This asks for measured outcomes of the separation rather than repeating the design argument.",
  "boundaries": "Focus on public evaluations, published ablations, and documented production designs. Exclude vendor marketing and advice posts with no outcome data.",
  "deliverable": "A verified finding with examples, the mechanism, the conditions where it holds, the conditions where it breaks, and implications for the workflow."
}
```

This passes `validate_commission.py` on form. It does not prove the question is good.

---

## 2. Stage A audit excerpt

```markdown
## Eligibility screen

| # | Candidate | E1 belief/decision | E2 move condition | E3 disconfirming finding | E4 closest prior coverage | Eligible? |
|---|---|---|---|---|---|---|
| 1 | Two-stage vs single-pass research | selector framing may anchor research | if findings converge on 5/6, drop the split | a controlled comparison shows no difference | prior note argued for separation; this asks for outcomes | yes |
| 2 | What makes a teardown useful | no specific belief named | — | — | — | no (E1, E2) |
| 3 | How much of agent performance is harness | which harness components matter most | if tool-schema ablations dominate, invest there | an ablation showing no component effect | earlier question asked whether harness matters at all | yes |
| 4 | The next distribution channel | no pending decision | — | — | — | no (E1) |

## Candidates considered (eligible only)

| # | Candidate | Lens | Useful | Disc | Evid | App | Var | Total |
|---|---|---|---|---|---|---|---|---|
| 1 | Two-stage vs single-pass research | cross-domain | 5 | 4 | 4 | 4 | 4 | 86 |
| 3 | Harness component attribution | artifact | 4 | 5 | 5 | 4 | 3 | 86 |

## Winner

Candidate 1. It answers a decision the workflow is already making every day: whether the split earns its
cost. Candidate 3 is stronger on discovery but its application is a second-order question about a different
system.
```

The two candidates tie on the weighted score; the selector chooses on decision relevance, and records why.

---

## 3. Stage B research excerpt

```markdown
# Research — Under what conditions does a two-stage research loop outperform a single-pass researcher?

**Commission:** q-20261205-two-stage · **Completed:** 2026-12-05

## Direct answer

The evidence supports a narrower claim than the design assumes: separating question selection from
research execution reduces anchoring when the selector has a preferred answer and the research has a
verifiable outcome. It does not reliably improve findings when the task is exploratory or when the
researcher already has independent domain context. Confidence: medium.

## Significant findings

1. **Anchoring is measurable in judgment tasks, not in open-ended synthesis.** Controlled studies of
   judgment find that prior framing shifts estimates; studies of open-ended synthesis rarely report a
   comparable outcome. (Source 2, Source 5.)
2. **Independence is a property of information, not of a separate chat window.** Two contexts that share the
   same retrieval set and the same prompt still converge. (Source 3, observed implementation.)
3. **The coordination cost is real.** A second stage adds latency and a handoff artifact; the benefit must
   be large enough to survive that cost. (Source 4, self-reported production design.)

## Counter-evidence and competing explanations

- Some teams report that a single strong researcher with a clear brief outperforms a split, because the
  handoff loses tacit context. (Source 6.)
- The apparent benefit may come from the *brief* forcing the selector to name a belief and a move
  condition, not from the separation itself. This is the strongest competing explanation and the current
  evidence cannot distinguish it.

## Limits of the transfer

The studies are mostly judgment tasks, not daily research workflows. The transfer to a one-question-per-day
workflow is an inference, not a measured result.

## Confidence

Medium: several independent sources converge on the anchoring mechanism; the outcome evidence for the full
workflow is thin.
```

Note the competing explanation: the brief may be doing the work, not the separation. That is a real
alternative, not a rhetorical concession.

---

## 4. Editorial reject

```markdown
# Editorial — What makes a teardown useful?

- Decision: REJECT
- Usefulness: 3
- Evidence: 3
- Novelty: 2
- Application: 2
- Clarity: 3
- Weighted: 53
- Duplicate check: closest item is a prior note on research formats; this restates it with new examples.

## Justification

The research is competent but the finding is a list of properties (specificity, primary sources, a named
mechanism) that the user already applies. There is no new mechanism, no measured outcome, and the
application is a generic "write better teardowns". The one interesting observation — that a teardown's
value comes from what it disproves, not what it describes — is a single-source inference and is not
developed enough to carry an item.
```

A reject records the scores and the reason. It does not become a task or a consolation note.

---

## 5. Published item

**Title:** Independence is a property of information, not of a separate chat window

```markdown
Two contexts that retrieve the same sources and answer the same prompt will converge, even if they never
share a message. The useful separation is not "a fresh window"; it is "a different evidence set and a
different question". That distinction changes what a two-stage workflow should isolate: the brief and the
retrieval, not just the conversation.

The evidence is strongest for judgment tasks with a verifiable outcome, and weakest for exploratory
synthesis. If the second stage reads the same material as the first, expect agreement, not independence.
```

Abstract is 2–3 sentences; the body carries the mechanism, the condition, and the limit. Sources are
attached as metadata, not dumped into the abstract.

---

## 6. No-commission day

```markdown
# Stage A — 2026-12-06

No commission.

Six candidates were generated across three lenses. Four failed E1 (no named belief or decision) or E2 (no
move condition). Two passed the screen but scored 74 and 71, below the 80 gate. The closest was a teardown
of a public workflow; its application was real but the discovery value was low.

Coverage: rich (goals, two artifacts, prior questions, published items, seeds).
No question is better than a weak question. Next run starts from the updated ledger.
```

A no-question day is a successful Stage A run. It is recorded, not padded.
