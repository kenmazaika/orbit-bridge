# Stage A — the commission form contract

The commission is the only thing Stage B sees. It must be neutral, self-contained, and complete enough to
research without the selector's reasoning.

## The four eligibility tests

A candidate is eligible only if all four pass. They are pass/fail, applied **before** scoring. A high score
cannot rescue a failure.

### E1 — Named belief or decision

Name one specific current belief or pending decision, in one sentence, that a finding could confirm or
overturn.

- Pass: "I assume a separate research context produces more independent findings than a single pass,
  because the selector's framing anchors the researcher."
- Fail: "Research independence." / "This could be useful." / a topic name.

### E2 — Move condition

State the evidence that would move that belief or decision, and the direction of the move.

- Pass: "If blind research produces the same findings as an informed pass on 5 of 6 held-out questions, the
  separation is not earning its cost and should be dropped."
- Fail: "Better understanding." / "If it seems useful." / a question with no possible answer that changes
  anything.

### E3 — Disconfirmation is possible

Name at least one plausible, checkable finding that would contradict the current belief or the premise.

- Pass: "A controlled comparison showing no difference in finding diversity between the two contexts."
- Fail: every plausible finding merely confirms what the user already thinks.

### E4 — Not already covered

Against the question ledger, published items, and this run's seeds: the same mechanism *and* application are
not already covered, and the difference from the closest prior item is stated.

- Pass: "Closest prior item argued for separation; this asks for measured outcomes of separation."
- Fail: a re-worded version of an answered question.

Drop a candidate that fails any test, before scoring. List the failed test in the audit file. Never lower a
test to keep a favoured candidate alive.

## The commission object

```json
{
  "question": "What can be learned about <mechanism or example>, and under what conditions does it work?",
  "lens": "strategy | inspiration | cross-domain | artifact",
  "application_context": "A short factual description of the goal, audience, current approach, or artifact.",
  "belief_or_decision": "The one current belief or pending decision this could change.",
  "move_condition": "The evidence that would move it, and the direction of the move.",
  "disconfirming_finding": "The finding that would most surprise the user by weakening the premise.",
  "closest_prior": "The closest existing question or published item.",
  "difference_from_prior": "How this differs in mechanism or application.",
  "boundaries": "What is out of scope.",
  "deliverable": "What a useful answer looks like."
}
```

Rules:

- The question asks what can be learned and under what conditions it works — not "make the case for X".
- The application context is factual. It may name a goal, audience, surface, or artifact. It may not contain
  the preferred answer, private maps, personal jargon, or the selector's reasoning.
- The brief stands alone. If it needs the audit file, rewrite it.
- No scores, candidate tables, or discovery metadata in the commission.

## Validation

```bash
python3 scripts/validate_commission.py --commission run/stage-a/commission.json
```

The validator checks:

- every field is present and non-trivial;
- `lens` is one of the four;
- the object is well-formed JSON.

It does **not** check whether the belief is real, the move condition is plausible, the disconfirmation is
genuine, or the question is good. It checks form only.

## The unvalidated label

The four-field form is carried from evidence that it changes the artifact (6/6 vs 2/5 present, no measured
coverage cost). The source evaluation did **not** establish a quality improvement for the resulting question
or answer, and the judge used there failed predictive validity against real decisions. The form contract is
therefore included as a **form contract**, not as a proven improvement. Do not describe it as improving
research quality.

## Common failure modes

| Failure | Fix |
|---|---|
| The question is a topic ("agent memory") | Add the belief, the move condition, and the surprise. |
| The "belief" is a restatement of a goal | Name the assumption behind the goal, not the goal. |
| The move condition is "it would be useful" | State the evidence and the decision it changes. |
| The disconfirmation is the same as the confirmation | Find a finding that would actually weaken the premise. |
| The closest prior item is missing | Search the ledger and published items; if none, say so explicitly. |
| The application context leaks the answer | Describe the situation, not the conclusion you want. |
| The brief needs the audit to make sense | Move the necessary factual context into the brief. |

## Audit file (never shown to Stage B)

`run/stage-a/audit.md`:

```markdown
# Discovery audit — <title>
## Why this candidate
## Sources actually opened (paths) and what they showed
## Eligibility screen
| # | Candidate | E1 | E2 | E3 | E4 | Eligible? |
## Candidates considered (eligible only)
| # | Candidate | Lens | Useful | Disc | Evid | App | Var | Total |
## Candidates dropped as ineligible (test failed, one line each)
## Scores for the winner
## Diversity review (last ~14 items)
## Seeds consumed
## What would make this the wrong thing to pursue
```
