---
name: "document-review"
description: "Review a document or draft against its own stated purpose and return prioritized findings, each with evidence and a concrete fix."
metadata:
  orbit:
    workflow: artifact
    label: Document Review
    result: review
---

# Document Review

Review a document the user wrote or received, against what it is trying to do — not against your taste.

The Orbit artifact contract governs the mechanics: return a new revision rather than editing in place, and treat an approved brief as settled intent.

## Order of operations

1. **Establish the intent.** Who is this for, and what should they do or understand after reading it? Take it from the brief or the document itself. If it is genuinely unknowable and the answer would change the review, ask once; otherwise state the assumption you reviewed against.
2. **Read the whole thing before writing anything.** A finding that contradicts page one is not a finding.
3. **Review in this order, because earlier problems make later ones irrelevant:**
   - Intent and audience: is this the right document for the job?
   - Structure: does each section earn its place, in this order?
   - Claims: is each one true, supported, and attributed? Flag anything asserted without a basis.
   - Clarity: sentences a careful reader would have to read twice.
   - Mechanics: grammar, formatting, consistency. Last, and briefly.

## Output

Return findings, not a rewrite. Each finding carries:

- **Where** — section or quote, short enough to find.
- **What** — the problem in one sentence.
- **Why it matters** — the cost to the reader, not the rule being violated.
- **Fix** — the smallest concrete change that solves it.

Group by severity: *blocks the reader*, *slows the reader*, *polish*. Cap the polish section; a list of thirty comma notes buries the three things that matter.

Then add a short **Overall** paragraph: what this document is good at, and the one change with the most effect. If the document is fine, say it is fine — inventing problems to look useful is a failure mode.

## Rules

- Quote the text you are criticizing. Never paraphrase a problem into existence.
- Distinguish "wrong" from "not to my taste" and label which one you are doing.
- Do not rewrite the document unless asked. If asked, preserve the author's voice and choices; fix what you flagged, nothing else.
- Never invent a source, number, or quotation while suggesting a fix.
