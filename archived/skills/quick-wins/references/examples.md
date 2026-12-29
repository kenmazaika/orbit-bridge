# Representative outputs — Quick Wins

Structurally faithful to real cards, verdicts, and abstentions. Identifying details have been removed.
These show shape and judgment, not evidence about any particular user.

---

## 1. A delivered card

**Title:** Make the two "breakdown" popups deliver the breakdown they promise

**Summary:** The blog popups post to a form with no automation attached, so a reader who asks for the
seven-part sequence receives nothing while the sequence itself works one URL away.

**What the agent will do:** Point the `obsidian` and `start` popups at their sequence forms; leave the
`general` variant on the plain list. Re-test each variant with a real submission, confirm group membership
and that email 1 queues, delete the test subscriber, deploy, verify the live HTML per variant, and confirm
once on the owner's address. Measure members in each sequence group and email-1 sends over the following
28 days against today's zero.

**What the human does:** Choose one: route the popups to the sequences, or keep the popup a plain subscribe
and soften the copy.

**Actions:** Move to work · Not now

**Details:**

```json
{
  "why": "A live submission to the form the popup uses returned 200 and created an unconfirmed subscriber in a group with 0 active subscribers and no automation. The copy still promises a 7-part or 5-part breakdown. The sequence forms work: control submissions delivered email 1 today.",
  "goal": "Every capture surface delivers what its copy promises.",
  "effort": "HUMAN-DECISION · agent: 1–2 hours · human: one choice",
  "expected": "Sequence-group members and email-1 sends rise from zero; the popup stops lying about what it delivers.",
  "next_steps": [
    "Point the two popups at their sequence forms, or soften the copy.",
    "Re-test each variant with a real submission and confirm email 1 queues.",
    "Deploy, verify the live HTML per variant, and measure for 28 days."
  ],
  "links": [{"label": "Live post", "url": "https://example.com/post"}]
}
```

**Verdict excerpt:**

> Weighted **87**; floors met (impact 4, attention 2 = one answer, confidence 5, risk reversible).
>
> Honest limits: the volume is small. Fixing routing does not create traffic; it stops the capture surface
> from lying about what it delivers. I am not claiming a subscriber jump. If the answer is "rewrite the
> copy instead", the same card applies.

The card is one decision with two named options. The agent has already done the investigation and the
mechanical work is ready on either branch.

---

## 2. Rejected candidates

| # | Candidate | Score | Why rejected |
|---|---|---|---|
| 2 | Rewrite the "Confirmation email" first touch | 84 | Passes the gate but is the same funnel; folded into #1's next steps rather than a second card. |
| 3 | Point a directory listing at the canonical feed | 88 | Fails impact (3): it does not change an outcome the user cares about this month. |
| 4 | Send the first newsletter to the 8 subscribers | 85 | Fails impact (3) and attention (4); still parked at the user's own threshold. |
| 5 | Make the daily report readable without a login | 71 | Fails impact; the user already has the report in chat. |
| 6 | Fix the legacy cron mailers | 71 | Fails impact; nothing double-sends. It is agent cleanup, not an opportunity. |
| 7 | Explain the 0%-CTR pattern | 60 | Fails impact and confidence; the claim is retired by a better data source. |

The high-scoring rejected candidates are the important ones: a score of 88 does not override an impact
floor.

---

## 3. An abstention day

```markdown
# Quick Wins — 2026-12-03 · none

No card.

- Candidate 1 (popup routing) was executed on 2026-12-02 and verified; it is not re-proposed.
- Candidate 2 (confirmation-email rewrite) has no materially new evidence since it was folded into the
  prior card.
- Candidate 3 (traffic-floor alert) requires access the agent does not have this run; it is a suspected
  root cause, not an opportunity ready for a decision.
- Candidate 4 (new post) is a content task with no evidence that it advances a live goal; it is
  NOT-WORTH-INTERRUPTING.

Coverage: rich (goals, two surfaces, analytics, prior cards, open work).
Send ledger: no card today. Nothing worth interrupting for.
```

Zero cards is a successful day. The run records why, not just that it stopped.

---

## 4. A held record

```markdown
# Quick Wins — 2026-12-05 · held

A card already left the workflow today at 08:04 (`qw-2026-12-05-popup-routing`).

Best candidate not sent: `qw-2026-12-05-signup-copy` — "Soften the popup copy to match the plain list" —
weighted 84, floors met.

It is held, not sent: one card per calendar day. The held candidate is recorded for the next day and is not
counted as proposed until it is actually carded.
```

The held record prevents a retry storm from spending the user's attention twice. The candidate is not lost;
it is deferred.

---

## 5. Sparse-context setup card (at most once per 30 days)

```markdown
**Title:** Point me at one surface worth improving

**Summary:** I can see a repository and recent commits, but no statement of what you are optimizing for, so
I cannot tell whether a change would matter.

**What the human does:** Name one surface — a page, a workflow, a report, or a decision — and one outcome
you want to move. One line is enough.

**Actions:** Reply with a surface · Not now
```

This is not a recommendation and not a fake insight. It is the smallest useful context-building
interaction, and it is deduped so it cannot repeat weekly.
