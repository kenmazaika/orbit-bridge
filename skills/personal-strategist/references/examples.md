# Representative outputs — personal strategist

These are structurally faithful to real published and skipped runs. Identifying details — product names,
domains, project names, paths, and personal references — have been removed. They are examples of shape and
judgment, not evidence about any particular user.

---

## 1. Published note

**Title:** Your launch count cannot tell a person from a script

```markdown
## What I noticed

Between 2026-12-02 09:09 and 2026-12-03 01:06, the early-access page took 21 requests. Twenty came from
the team's own onboarding harness — one fresh alias per run, using the alias pattern hardcoded in the test
runner. The twenty-first arrived at 00:10Z: the organic signup that abandoned at onboarding and opened a
work item.

## What I found

Three things about the record those requests land in.

**It cannot label a test.** The early-access table has no test flag, and `source` is `'launch'` on all 21
rows — the harness sends no source, so it inherits exactly what a real visitor gets.

**It cannot record activation.** `agent_connection` is the literal string `'Not yet connected'`, written on
create and on update. But the pairing table already stores `workspace_id` and `redeemed_at`, stamped the
moment an agent pairs. The fact exists; the mirror never asks for it.

**Nothing renders it.** Requests are mirrored as items with `status='active'`, while the list query reads
only `draft|published`. The CLI returns 20 objects and not one request. The setup doc says the mirror exists
"so early users can be managed from the product." No built surface shows them; the rows are write-only.

Analytics teams hit this same wall and solved it the same way: GA4 tags internal hits with
`traffic_type=internal` before the hit is sent, then filters on it — and the filter is not retroactive.
"Everything collected before stays in the reports exactly as it was"
([example source](https://example.com/ga4-internal-traffic)). Label at collection, or not at all.

## Why it matters

The launch's only demand signal is 21 rows: one person, twenty scripts, and a field that can never say
whether anyone got running. It is not wrong yet — nothing reads the count. It becomes wrong the first time
a report or a workflow quotes it, and the next real signup arrives at row 22 with the same shape as the
test runs.

## Evidence

- **Observed:** 21 requests, 20 test aliases, 1 external; hardcoded `agent_connection`; `status='active'`
  versus `['draft','published']`; the live page and JS verified over HTTP.
- **Interpretation:** the mirror is a write-only audit trail wearing the label of a management queue.
- **Hypothesis / uncertainty:** no consumer reads the count today, so the cost is prospective. The 20
  harness runs are correct behaviour — testing the real path is the point.

## What I'd do

Make the row answer "who got running," because the label cannot be added after the fact: write a test
marker at creation from the alias, and fill `agent_connection` from the workspace's first redeemed pairing.
Both are joins against data that already exists, and neither changes the real path the harness is testing.
```

**Why it passes:** one specific situation, a named artifact and code path, external evidence, a counter-
hypothesis, one implication. It would not make sense written for an unrelated user.

---

## 2. Skip record

```markdown
# Skip — 2026-12-04
- Outcome: skipped
- Reason: no material change since 2026-12-03 and no new evidence
- Closest candidate: Can the weekly report tell a retry from a new failure?
- Score: 17/25 (grounding 3, novelty 3, leverage 3)
- Coverage: rich; goals, projects, activity, prior output and feedback all integrated
- Gate: N/A — no candidate cleared 20/25
- Next check: a new failure signature in the execution log, or a report that changes the retry policy
```

A skip is recorded, not announced. The next run starts from the new material hash and the seen ledger.

---

## 3. Gate pass

```json
{
  "decision": "publish",
  "preflight": "PASS",
  "n_citations": 2,
  "n_valid_citations": 2,
  "n_verified_locators": 2,
  "locator_modes": ["record", "section"],
  "claim_numerals": [
    {"token": "21", "supported_by": [0], "ok": true},
    {"token": "20", "supported_by": [0], "ok": true}
  ],
  "quote_in_body": [
    {"index": 0, "ok": true, "failure": null},
    {"index": 1, "ok": true, "failure": null}
  ],
  "has_external_url": true,
  "body_urls": [
    {"url": "https://doi.org/10.1038/nature14539", "covered_by_citation": true}
  ],
  "failures": [],
  "held_findings": []
}
```

The second citation uses a section-level locator. Under the old tightest-block rule it would have been a
false negative; the corrected rule accepts it. Both citations declare a locator and the work they cite, so
`n_verified_locators` equals `n_citations` and the only body link is a checked locator.

---

## 4. Gate reject

```json
{
  "decision": "publish",
  "preflight": "REJECT",
  "n_citations": 1,
  "n_valid_citations": 0,
  "locator_modes": [null],
  "claim_numerals": [{"token": "37", "supported_by": [], "ok": false}],
  "failures": [
    "citation[0]:quote_not_found_in_file",
    "numeral_not_in_cited_record:37"
  ]
}
```

The run does not publish. It may fix the quote once and retry; otherwise it writes a skip record with the
gate result. It does not lower the gate or remove the numeral from the claim to make it pass.

---

## 5. Gate hold

```json
{
  "decision": "publish",
  "preflight": "HOLD",
  "n_citations": 1,
  "n_valid_citations": 1,
  "n_verified_locators": 0,
  "locator_modes": ["record"],
  "failures": [],
  "held_findings": [
    {
      "citation": 0,
      "locator": "10.5555/20392026.999999",
      "reason": "network_error:TimeoutError",
      "what": "external source could not be verified at gate time",
      "action": "retry when the locator is resolvable, or replace the citation; do not publish it as verified"
    }
  ]
}
```

The citation is locally sound, but the work it names could not be checked. The run does not publish and does
not treat the note as rejected: it writes `04-held.md` with this JSON, and a later run retries the locator (a
verified locator is cached; an uncached one keeps holding). A 404 or an identity mismatch is different — that
is a `REJECT`, because the citation is known to be wrong.

---

## 6. Context-building output (sparse)

```markdown
# I can see the repository, but not the goal

I found:
- an active repository with commits in the last 7 days;
- a README that describes the architecture but not the outcome you are optimizing for;
- no goals document, no planning note, and no prior strategist output.

I did not read your messages or any private notes, and I am not going to infer a goal from commit
messages.

One question, if you want the daily note to start: which of these is the live goal right now — shipping
the next feature, growing the audience, or reducing maintenance? A one-line answer is enough. If none of
those is right, name the outcome instead.
```

This is a successful sparse-context run. It does not pretend to have found an insight, and it does not ask
for a profile.
