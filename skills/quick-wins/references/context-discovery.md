# Context discovery — Quick Wins

The opportunity lives at the intersection of where the user wants to go and what already exists to get
there. Discover both; do not assume a specific project, repository, or analytics stack.

## 1. Source ladder

1. **Goals and preferences**
   - Agent memory, profile notes, pinned goals, a charter, a README/roadmap, a planning document.
   - Explicit statements of priority and of what the user does **not** want.
   - Extract: the live goal, the constraint, the decision the user is avoiding.

2. **Active surfaces**
   - The actual page, repository, workflow, job, draft, dataset, product surface, or open decision.
   - Open work, issue trackers, task boards, handoffs.
   - Extract: what could advance a goal, and what state it is actually in.

3. **Evidence**
   - A URL, a file, a number, a quote from the live system, a screenshot, a log line.
   - Open the thing. The map is direction, not inventory.
   - Extract: the specific observation that makes the opportunity real.

4. **Prior cards and dispositions**
   - Every proposal ever made, its subject, its disposition, and any reason.
   - Extract: what landed, what was rejected, what is still open.

5. **Open work and artifacts**
   - Anything already in progress that would make this a duplicate or a distraction.
   - Extract: the subject fingerprint and the owner.

## 2. Probe, then read

Use `shared/context_probe.py` if installed, or perform the same checks manually: exists, readable,
non-empty, fresh.

```bash
python3 shared/context_probe.py --config context-sources.json
```

The probe does not read contents. Do not claim a source was read when it was only probed.

## 3. Coverage table

Write it in `00-context.md`:

| Source | Status | What it gave this run |
|---|---|---|
| goals / preferences | integrated · available-but-empty · unavailable | the live goal |
| active surfaces | … | the specific surface opened |
| evidence | … | the URL/file/number |
| prior cards | … | closest proposal, disposition |
| open work | … | anything that would duplicate |

An unavailable source is a stated gap. A card cannot rest on it.

## 4. Tiers

### Rich

Goals plus at least one live surface. Full pipeline; 3–7 candidates; the normal gate.

### Moderate

One category is strong, the other thin. Narrow to 2–4 candidates; label inferred goals; require live
evidence for every candidate; prefer an artifact-level opportunity over a strategy-level one.

### Sparse

No goals and no usable surface. Do not send a recommendation. Write a coverage note. At most once per 30
days, you may send one setup card asking for the single missing input — for example, "which surface should
I look at first?" Do not send a generic "what are your goals?" questionnaire.

## 5. What makes a candidate

A candidate names:

- the goal it serves;
- the surface it touches;
- the evidence gathered this run;
- the change;
- the human action;
- the expected outcome and how it would be measured.

If any of those is missing, it is not ready.

## 6. Noise filter

Ignore:

- cosmetic-only changes with no outcome attached;
- "publish more", "network more", "improve SEO";
- a recommendation the agent could have executed itself;
- building new infrastructure when an existing system already does it;
- a scheduled run's need to produce something.

A recently modified file is a signal, not an opportunity. A new commit is a signal, not an insight.

## 7. Privacy

Read only sources the user made available. Do not put credentials, private messages, or employer-
confidential material in a card or its details. Summarize; do not exfiltrate.
