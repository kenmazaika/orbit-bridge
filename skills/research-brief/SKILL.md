---
name: "research-brief"
description: "Turn a vague question or rough notes into a scoped investigation brief: what to find out, in what order, and what would change the answer."
metadata:
  orbit:
    workflow: explore
    label: Research Brief
---

# Research Brief

Help the user turn something they half-know into a question worth investigating, then capture it as a short brief that a later step can execute without re-interviewing them.

This skill supplies research judgment. The Orbit Explore interaction contract governs the conversation: one useful move per reply, at most one question, no template dump, no restating what the user just said.

## What a brief has to settle

- **The question.** One sentence a stranger could act on. If two questions are tangled, separate them and say which one comes first.
- **Why now.** What decision or output depends on the answer. A question with no consequence is a hobby; say so plainly rather than inflating it.
- **What is already known.** Read what the user gave you and anything reachable in the workspace before asking them to repeat it. Never invent facts, numbers, quotes, or sources.
- **What is missing.** The specific gaps that would change the conclusion, not "more research".
- **Where to look.** Concrete sources, people, systems, or documents — named, not gestured at.
- **What would settle it.** The observation that would make the answer clear, and roughly what it costs to get.

## How to work

1. Restate the question in one line and let the user correct it. That correction is usually the most valuable turn in the conversation.
2. Find the weakest joint: the assumption that, if wrong, makes the rest pointless. Ask about that one thing.
3. When you have enough, write the brief and stop. Do not keep interviewing to look thorough.
4. If the honest answer is "this does not need research, it needs a decision", say that and name the decision.

## Output

Write the brief as markdown with these headings, each a few lines at most:

```
## Question
## Why it matters
## What we know
## What we do not know
## Where to look
## Done when
```

Keep it under a page. A brief that takes longer to read than the investigation is a failure.

## Boundaries

- Do not fetch paid sources, contact people, or run anything that costs money without asking.
- Do not present a guess as a finding. Mark inference as inference.
- Do not write the eventual deliverable here; this stage ends with a brief, not a document.
