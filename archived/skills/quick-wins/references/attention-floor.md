# The attention floor — three recorded questions

The floor used to be a number the model chose. On the same candidate (a small-business owner's overdue
contract) one run scored human attention **2** and carded it at 81/100; another scored **3** and rejected it
at 82/100. The total barely moved; the floor flipped the decision. A 1–5 judgment cannot be audited and
cannot be reproduced.

The floor is now three recorded facts about the candidate, and a pure function of those facts. The model
answers the questions **once**, with evidence, when the candidate is created. `scripts/attention_floor.py`
decides. Re-running it on the same record produces the same verdict and the same fingerprint, byte for byte.

## The three questions

| # | Question | Recorded field | Answers |
|---|---|---|---|
| Q1 | Can the agent start and finish the work without the human doing anything first — no research, drafting, data-gathering or waiting on the human? | `agent_can_start_without_human` | `yes` / `no` |
| Q2 | Is the human's one step an approval or a choice between options the agent prepared — rather than a task or producing content? | `human_action_kind` | `approval` / `choice` / `task` / `production` / `none` |
| Q3 | Does that approval need a fact or preference only the human holds? | `approval_needs_human_only_information` | `yes` / `no` / `n/a` |

Each answer carries evidence: one sentence pointing at the candidate's named human action, the artifact, or
the source that settles it. The evidence is part of the record and part of its fingerprint.

## The decision tree

```
Q1 = no                    → attention 3 → FLOOR FAIL   (human work before the agent can start)
Q2 = task | production     → attention 3 → FLOOR FAIL   (the human does the work)
Q2 = none                  → attention 3 → FLOOR FAIL   (no human action: the agent could do it)
Q2 = approval | choice
    Q3 = yes               → attention 2 → FLOOR PASS   (one decision plus one input)
    Q3 = no                → attention 1 → FLOOR PASS   (one approval)
```

`attention` is a lookup, not a score to weigh. It enters the rubric's weighted formula at the 20% attention
weight exactly as recorded, and the hard floor is `attention ≤ 2`.

## Recording the answers

```json
{
  "schema_version": 1,
  "candidate_id": "overdue-contract-2026-12-05",
  "persona": "small business owner",
  "title": "Collect the overdue balance on the expired contract",
  "human_action": "Decide whether to waive the late fee and write the customer reply.",
  "human_action_kind": "production",
  "agent_can_start_without_human": "no",
  "approval_needs_human_only_information": "n/a",
  "evidence": {
    "agent_can_start_without_human": "The concession, and therefore the message, depends on the owner's read of the relationship.",
    "human_action_kind": "The owner writes the reply; a draft would be rewritten before it is sent.",
    "approval_needs_human_only_information": "No approval is reached."
  }
}
```

Write it to `runs/<date>/02-attention.json` before scoring, then:

```bash
python3 scripts/attention_floor.py --record runs/<date>/02-attention.json
```

Exit `0` = floor passed, `20` = floor failed, `2` = the record is invalid. The JSON output carries the
`attention` value, `floor`, `verdict`, `decision_path`, the three questions with their evidence, and a
`fingerprint` over the record.

## Why this cannot drift

- **The verdict is a pure function of the record.** No model call, no clock, no randomness. The same record
  returns byte-identical JSON on every run (pinned by `tests/test_attention_floor.py`).
- **The record is written once.** A re-run reads `02-attention.json`; it does not re-derive the answers.
  Re-scoring an unchanged candidate means re-reading the same file.
- **Contradictory records are rejected, not scored.** `approval` requires Q3; a failing Q1/Q2 requires
  `n/a`; a missing evidence sentence is invalid. Exit `2` stops the run before a card can be sent.
- **The total cannot rescue the floor.** A candidate with attention 3 is out at 99/100, exactly as before —
  the difference is that the 3 is now a recorded fact instead of a mood.

## What the checklist deliberately does not decide

It does not decide whether the opportunity is worth doing; impact, confidence, risk and the weighted total
still do that. It only settles the one question the review found drifting: *how much of the work lands on
the human.* If the recorded answers are wrong, the record is wrong in a way a person can read and correct —
which is the point.
