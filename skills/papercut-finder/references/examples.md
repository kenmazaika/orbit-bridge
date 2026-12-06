# Representative outputs — papercut finder

Structurally faithful to real weekly reports, cards, and receipts. Identifying details have been removed.
These show shape and judgment, not evidence about any particular environment.

---

## 1. Report excerpt — the broad signature decomposed

```markdown
# Weekly papercuts — 2026-11-27

Coverage: complete · 47 sessions · 7 days · sessions, jobs, memory, registry all read.
Raw error events: 141. Kept after noise filter: 118. Causes: 14. Recurring: 6.

## Actionable (recurrence + confirmed root cause)

### 1. `path-missing` — 3 sessions, 3 occurrences
**Cause:** `/old/map.md`
**Symptom:** `sed: can't read /old/map.md: No such file or directory`
**Root cause:** the scheduled job still references the pre-rename path (`confirmed`)
**Proposed fix:** point the job at the current path and read the job definition back.

### 2. `cmd-missing` — 27 sessions, 28 occurrences
**Cause:** `jq: command not found`
**Symptom:** `/bin/bash: line 1: jq: command not found`
**Root cause:** `jq` is not installed on the host (`confirmed`)
**Proposed fix:** install `jq` and verify one representative JSON pipeline.

## Recurring, root cause not confirmed

### 3. `path-missing` — 12 sessions, 12 occurrences
**Cause:** `/tmp/missing-*.txt`
**Symptom:** `open /tmp/missing-....txt: No such file or directory`
**Root cause:** suspected — temp files are read after a cleanup step (`suspected`)
**No fix proposed.** Needs a source inspection next week.

### 4. `rate-limit` — 3 sessions, 15 occurrences
**Cause:** `search-provider: HTTP 429`
**Symptom:** `HTTP 429 (rate limit)`
**Root cause:** unknown
**No fix proposed.** The 15 occurrences are a burst inside 3 sessions, not 15 sessions.

## Single-session bursts (not papercuts)

- `path-missing` `/wrong/repo/dir` ×7 in 1 session — a wrong working directory during one task.
- `json-parse` `Expecting value` ×19 in 1 session — one bad payload retried.
- `json-parse` `Extra data` ×4 in 1 session — a different bad command.
- `timeout` ×12 in 1 session — one slow browser call.

## Decomposition note

The raw report called this "path-missing ×61". That count combined at least four different causes across 47
sessions. After splitting by concrete path and checking the source, only one path cause was a single
fixable defect. The rest are separate findings or unknown.
```

The important move is the last paragraph: the broad signature is explicitly refused as a defect.

---

## 2. The card

**Title:** Weekly papercuts — 2 confirmed, 2 suspected

**Summary:** Two papercuts have a confirmed root cause and a durable fix: a retired job path that still
fails (3 sessions) and a missing `jq` dependency (27 sessions). Two other recurring causes are suspected
and are not in the fix bundle.

**What the agent will do on approval:** fix the two confirmed causes, verify each with a read-back or a
representative run, and record a receipt. Suspected causes are not touched.

**What the human does:** choose one: approve the two confirmed fixes · fix only #1 (the path) · document
only · none.

**Details:**

```json
{
  "confirmed": [
    {"cause": "/old/map.md", "sessions": 3, "fix": "point the job at the current path and read it back"},
    {"cause": "jq: command not found", "sessions": 27, "fix": "install jq and verify a JSON pipeline"}
  ],
  "suspected": [
    {"cause": "/tmp/missing-*.txt", "sessions": 12, "note": "needs source inspection"},
    {"cause": "search-provider: HTTP 429", "sessions": 3, "note": "15 occurrences in 3 sessions; unknown mechanism"}
  ],
  "coverage": {"status": "complete", "sessions": 47, "days": 7}
}
```

The card does not offer "fix the top 3". It offers a confirmed bundle, a single confirmed item, documentation,
or none. The suspected causes are visible but not actionable.

---

## 3. Insufficient history

```markdown
# Weekly papercuts — 2026-12-06

No card. Coverage is insufficient.

- Sessions observed: 3 (minimum for a fix card: 5).
- Window: 4 days (minimum: 7).
- Sources: session transcripts available; job history unavailable; memory notes available.
- Registry: empty (first run).

What I can say:
- `cmd-missing` `jq` appeared in 2 sessions. It recurs, but the sample is too small and the job history is
  missing, so I am not treating it as a confirmed weekly papercut.
- One `path-missing` cause appeared twice in one session; that is a burst, not recurrence.

What would make the next report eligible: a full 7-day window, at least 5 sessions, and read access to the
job history. No fix is proposed this week.
```

This is a successful run. It does not fabricate a trend to justify a card.

---

## 4. Receipt after an approved fix

```markdown
# Papercut repair — 2026-11-27

## Changed
- **Job path:** the scheduled job now reads `work/intent-map.md`, not the retired map path.
- **Missing dependency:** installed `jq 1.7`.
- **Grouping:** the report now splits broad signatures by concrete cause and deduplicates per session.

## Verified
- The job definition read-back contains the current path and no retired reference.
- `jq --version` returns `jq-1.7`; a representative JSON pipeline returns the expected result.
- A dry report produces cause-specific rows instead of one broad count.

## Resolved
- `4722b3c8ef` — fixed: `jq` installed and exercised.
- `181d0db053` — fixed: the job path is corrected and read back.

## Remaining
Other path, JSON parsing, rate-limit, timeout, and `magick` causes remain open because this work did not
establish or repair their individual root causes.
```

Only verified causes are marked fixed. The rest stay open, even though the report is now cleaner.

---

## 5. A bad grouping, rejected

```markdown
## REJECTED — "path-missing ×61, one defect"

The count is real; the grouping is not. The 61 sightings span at least four concrete causes:

- a retired path in one scheduled job (3 sessions);
- temp files read after cleanup (12 sessions);
- a wrong working directory in one task family (7 sessions);
- unrelated one-off missing files (39 events, unknown).

Proposed fix "reconcile all hardcoded paths" would touch unrelated systems and is not a single decision.
The report is re-grouped by concrete cause before it reaches the user.
```

This is the failure the evidence model exists to prevent.
