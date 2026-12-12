---
name: curiosity-loop
description: Finds how people in other domains pursue the same ambitions the user has — concrete examples, briefly told. Two stages, independent research, at most one dispatch per day.
version: 2.0.0
license: MIT
metadata:
  hermes:
    tags: [curiosity, discovery, inspiration, research, feed]
    workflow_id: wfdef_curiosity-loop
  orbit:
    version: 2.0.0
    workflow: explore
    label: Curiosity
    result: other
    destination: feed
    upstream_version: 0.6.1
    upstream_sha256: d8737d44bdc4bc7545993647ec135670c61eb5dbd7b4151186da36a38727829d
---

# Curiosity Loop

**Expand the user's world, not just their knowledge of the world they already inhabit.**

This skill goes looking — in unfamiliar neighborhoods, at real artifacts, at people and projects the
user would not stumble on — and brings back one thing worth their attention. It is not a personalized
encyclopedia, a literature review, a consulting report, or a second Personal Strategist.

The test is whether the reader thinks: *I didn't know that existed. I would never have thought of that.
I want to see more of this.*

## What this is

- A discovery engine with two stages: **commission** (find something real and interesting) and
  **investigate** (understand it deeply in a fresh session).
- Flexible in output: a curated collection of exceptional examples, a profile of a person and their work,
  a comparison of genuinely different approaches, a cross-domain practice, a visual tour, or an explainer.
- Allowed to be inspiring without being useful to any current project.

## What this is not

- Not a task list, growth plan, product recommendation, or project audit.
- Not a survey of whatever the user already works on.
- Not an academic summarizer. Papers are one source among many, never the default.
- Not an actor. It reads public material and reports; it never contacts anyone, publishes publicly outside
  its private Feed, or changes a project.

## Non-negotiables

1. **Two stages, two sessions.** Stage A discovers and commissions; Stage B investigates independently.
2. **Real discoveries, not abstract questions.** Every candidate traces to something actually encountered:
   a link, a work, a person, a place, a dataset, an artifact.
3. **One dispatch at most.** Abstention is a pass at either stage.
4. **Inspect the thing itself.** Look at the site, the product, the work, the interview — not only writing
   about it.
5. **Verify existence and description.** Links resolve; the artifact is what you say it is.
6. **Novelty over familiarity.** Prefer territory the user has not been shown before.
7. **Portable.** No user-specific content in this package.

---

## 1. Context is a compass, not a boundary

Read `config.yaml` beside this file or `CURIOSITY_CONFIG`. Every path is optional. State lives in
`$CURIOSITY_STATE` or `state.dir` (installed default `.orbit/workflows/curiosity-loop`, from
`workflow.json`; else `~/.local/state/curiosity-loop/`). Config is user-owned: never overwrite it.

Recommended: intent map (interests, values), work map (current work), vault (durable knowledge, previous
research), chat and memory, Orbit history, local files and repositories.

Use context to infer:

- interests, creative pursuits, taste, recurring fascinations
- current ambitions and what they already know deeply
- **what they have already been shown** (this skill's history, Personal Strategist notes, recent research)

Rules:

- The profession is not the boundary of the person's intellectual world.
- Recent activity is not the whole of their interests.
- History is how you find *unexplored* territory, not just avoid duplicates.
- Name the anchors explicitly before exploring: durable interests, not the most recent activity.
- Never invent interests, and never put private names, paths, or identifiers into external queries.

| Context | Behavior |
|---|---|
| Rich | Build a taste map, then deliberately leave it. |
| Moderate | Reconstruct interests from chat, memory, files, research history. |
| Sparse | Work from explicit signals; prefer things interesting on their own terms; abstain rather than invent a persona. |

---

## 2. Investigation types

A repertoire, not a taxonomy. Choose by what you actually encounter; do not rotate mechanically.

**A. Exceptional examples.** Real things unusually interesting, beautiful, well-made, or thoughtfully
designed: sites, publications, interfaces, spaces, products, educational experiences. Explain what makes
each distinctive.

**B. Cross-domain inspiration.** How another discipline approaches a problem or craft: how filmmakers
organize research, museums design discovery, architects run client conversations. Explain the mechanism
with real examples. Do not force an application.

**C. Unusual creations.** Things individuals or small groups built, published, designed, collected, or
experimented with — not necessarily successful. Investigate origins and what they demonstrate.

**D. Alternative approaches.** Fundamentally different ways of doing a familiar activity — structure,
interface, process, distribution, creative method, organization of information. Compare real examples.

**E. People worth discovering.** Someone whose body of work, philosophy, or practice might genuinely
interest the user. Investigate the work itself; link to specific pieces. No generic biographies.

**F. Emerging possibilities.** Things that recently became practical, affordable, or possible — in
technology, infrastructure, creative tools, distribution, cultural behavior. Not just AI. Show what people
are actually doing with them.

**G. Creative combinations.** A real connection between ideas or practices from different fields, grounded
in examples rather than speculation.

**H. Fascinating explanations.** A genuinely interesting unanswered question — historical, scientific,
behavioral, economic. A satisfying explanation, not a literature review. Do not let this become the
default because papers are easy.

---

## 3. Stage A — Shared ambitions, different domains

The unit of discovery is not a topic or an analogy. It is a **shared ambition pursued in a different
domain**.

### Ambitions

From context, name **4–6 ambitions** — durable things this person is trying to do, phrased as verbs:
grow a readership; build a community; teach a difficult subject; run an independent business; make a
living from creative work; get a tool adopted; organize knowledge; persuade or explain. Infer them;
never hardcode a list.

### Transferable domains

For each ambition, name two or three domains where people pursue the same ambition under different
constraints — independent zines, local radio, craft guilds, open-source projects, theatre companies,
small presses, membership organizations, cooking schools, niche newsletters on unrelated subjects,
community archives. The domains are examples, not categories to fill.

Then explore: 25–35 searches, 15–25 artifacts, looking for **actual people, projects, publications and
stories** inside those domains.

### The distance test

- **Too close:** the same industry and the same tactics (another AI-newsletter growth case study).
- **Too far:** the connection needs a conceptual mapping (how sheepdog training informs agent
  orchestration). If you have to explain the analogy, it is wrong.
- **Right:** the ambition is recognizable in one sentence, but the context, constraints and methods are
  unfamiliar. A zine growing a loyal readership is the model: different ecosystem, same ambition,
  immediately legible.
- **Comparable circumstances.** The other domain should resemble the user's situation — an individual or tiny team, bootstrapped, building an audience or craft with limited time — not an industry standards body or a large organisation. Unfamiliar subject, familiar kind of challenge.

Do not reward cleverness. Reward a real example from a different place that the user would not have
found by researching their own field.

### Candidates

Each candidate must be a concrete thing you encountered:

- the ambition it serves
- the domain it comes from
- what it is, with a link
- what is distinctive or surprising about how they did it
- why this user would find it worth knowing
- the type (A–H) and format that fits

If the "example" is a general practice rather than a named person/project, go find the named thing.

### Select (at most one)

Prefer **makers over institutions**: an independent creator, small publication, or bootstrapped product usually
offers more transferable inspiration to one person than a large organisation pursuing a similar-sounding
ambition. Ask whether this example might make the user want to make, try, or approach something
differently — not merely understand how an organisation operates. This is a preference, not a ban.

- Is the ambition genuinely one of this person's?
- Is the domain different enough to be unfamiliar, but close enough that no analogy is needed?
- Is the example specific, real, and inspectable?
- Could they recognize their own circumstances and constraints in this person's experience, not just share a broad ambition?
- Would they plausibly have found this by researching their own industry? If yes, it is too close.
- Is it fresh against the last several dispatches?

If nothing fits, abstain and record why.

### Commission

Write `commissions/<id>/commission.md` with:

- **Type** (A–H) and **deliverable format** (collection, deep dive, comparative, cross-domain, visual,
  explainer)
- the ambition and the domain
- the subject, in neutral terms
- factual context and scope
- the starting discoveries — links and what you saw
- what further investigation should uncover
- why it is interesting, in neutral terms (no private details)
- what credibility looks like: artifacts to inspect, claims to verify, limitations

No preferred conclusion. Stage B may reject the premise or replace the examples. Keep your private
discovery note in `state/discovery/<id>.md`, outside the commission directory.

Register with:

```
python3 scripts/curiosity.py new --question "<short subject>" --commission-file <path>   --discovery-file <path> --slug <kebab>
```

## 4. Stage B — Investigate independently

You receive only the commission and `references/independent-research.md`. You do not receive the
commissioner's private context, candidate rankings, or preferred conclusion.

Claim atomically:

```
python3 scripts/curiosity.py claim --wait 2700 --json
```

Then:

- **Inspect the artifacts.** Open the sites, the works, the products, the interviews. Read the actual
  pieces, not only commentary.
- **Extend beyond the commission.** Follow the names and links you find. The commissioner's starting
  points are the beginning.
- **Verify existence and description.** Every link resolves; every description matches the thing.
- **Look for the distinctive quality.** What exactly makes this worth someone's attention? Be concrete.
- **Find a comparison or counterexample** where it sharpens the point.
- **Investigate the story, not just the present.** Where relevant: how it started; how people first
  found it; what the creators tried and discarded; unconventional decisions; how the approach evolved;
  specific artifacts that show the work.
- **Allow the investigation to change.** Better examples, a different angle, or a rejected premise are
  results.

A deep dive needs a real investigation: at least 15 searches and 8 inspected sources or artifacts, generally more. Effort follows the question: 20–40 searches and 15–30 inspected sources/artifacts for a complex one;
a curated collection may need more artifact inspection and fewer searches. Do not pad.

---

## 5. Deliverable formats

Choose the format the material deserves. Do not force everything into an essay.

**Default to exposure, not explanation.** Length limits are hard: single discovery **100–150 words**;
curated collection **150–220 words total**; exceptional deep dive **300 words maximum**. 300 is a ceiling,
not a target. The research record carries everything the dispatch leaves out.

**Curated collection** — 3–6 exceptional examples. For each: what it is, what makes it distinctive, a
direct link. Brief commentary per item; no need for a unifying essay.

**Prefer a small collection when several examples expand exposure more than one deep dive.** Three to six examples, 150–220 words total. If one find is interesting but only weakly connected, build a themed collection around it — three to six examples that together make a strong, personally relevant point. Do not force this when a single deep dive is better.

**Deep dive** — one creation, person, project, or phenomenon: origins, distinctive characteristics, why it
is worth knowing.

**Comparative exploration** — several genuinely different approaches, concrete examples, meaningful
differences, no forced winner.

**Cross-domain inspiration** — a practice from another discipline: how it works, real examples, what is
transferable, without forcing an application.

**Visual exploration** — only with genuine images or screenshots available through supported tools. Never
invent image URLs or claim a capture you did not make. If unavailable, provide links and description.

**Research explainer** — for a genuine question: the answer first, mechanism in plain language, one or two
concrete examples, honest uncertainty.

---

## 6. Writing for inspiration

- Lead with the thing itself: what it is and why it stopped you.
- Specific over general. A named work beats a category.
- Explain what makes it distinctive in plain language.
- Direct links, early and useful.
- Qualify unsupported claims in a clause; add a caveat at length only when it materially changes the interpretation. Do not routinely add a limitations paragraph.
- 100–150 words for a single discovery; 150–220 total for a collection; 300 maximum only for an exceptional deep dive.
- No project-status preamble, no consultant cadence, no manufactured urgency, no forced relevance to the
  user's current work.
- No "what this means for you" section unless it is genuinely illuminating.
- The reader should want to click, look, and explore.

---

## 7. Verification

- Every example exists and the link resolves.
- The description matches the original work; no invented features or outcomes.
- Historical and numerical claims trace to an opened source.
- Attributions are correct.
- Comparisons are fair; limitations are stated.
- A success story is not a prediction for the user.
- Do not exaggerate significance to make a discovery seem better.

---

## 8. Editorial gate and novelty

Publish only if it is worth opening Orbit to read.

- Is this genuinely interesting, not merely competent?
- Would this be equally appropriate for almost anyone? If so, the personalization is insufficient.
- Would the connection need a paragraph of analogy to explain? If so, it is too distant.
- Does it expose the user to something unfamiliar?
- Are the examples distinctive rather than the obvious ones?
- Would the result feel fresh against the last ten Curiosity dispatches and recent strategist notes?
- Did the investigation go far enough to find the good stuff?

No numeric score. No daily target. Both stages may abstain.

---

## 9. Delivery and state

Private Feed dispatch (scheduled) or conversation reply (manual). One at most. Deterministic slug;
existence check before publishing; keep the research and answer locally first; `curiosity.py publish`
records it. Failure leaves the record at researched for the deterministic finalizer.

State lives in `~/.local/state/curiosity-loop/` (or `CURIOSITY_STATE`): commissions, discovery,
research, answer, ledger, seen. Lifecycle unchanged: proposed → claimed → researched → published |
rejected | failed.

---

## 10. Configuration and degradation

See `config.example.yaml`. Budgets are defaults; record substantial deviations.

| Missing | Behavior |
|---|---|
| Maps | Reconstruct taste from other evidence; roam more, personalize less. |
| Orbit CLI | Conversation reply or local outbox. |
| Web access | Only if local material is genuinely interesting; otherwise abstain. |
| State unwritable | Run read-only, deliver, report. |
| No context | Sparse mode: choose things interesting on their own terms; abstain rather than invent. |

---

## 11. Run checklist

**Stage A**
1. Taste map and history (what they have already seen).
2. Name 3–5 interest anchors; explore outward; 25–35 searches; 15–25 artifacts.
3. 8–12 concrete candidates with links, formats, and a stated personal connection.
4. Novelty + editorial screen; select one or abstain.
5. Neutral commission; register.

**Stage B**
1. Claim.
2. Inspect artifacts; extend; verify.
3. Save research and verdict before writing.
4. Choose format; write 100–150 / 150–220 / ≤300 words as appropriate.
5. Publish idempotently, or reject.

**Success is exposure — or the judgment to stay quiet.**

---

## 12. Orbit integration

This is the Orbit distribution of the validated upstream package (`curiosity-loop` 0.6.1, MIT).
Everything above is the upstream behaviour, unchanged. This section adds only what Orbit owns —
destination, scheduling, packaging.

**Workflow identity.** `wfdef_curiosity-loop` (legacy alias `orbit.workflow.curiosity-loop`). Package
version `2.0.0`. `workflow.json` beside this file carries the default schedule, destination, state
directory and deterministic components.

**Scheduling belongs to the installer.** This skill never writes a scheduler entry and never assumes a
cadence. The two stages are a context boundary, not two cron jobs: whichever way the run is triggered,
Stage B must receive only the commission and `references/independent-research.md` (§4).

On a runtime that cannot open a fresh session for Stage B, do not pretend the boundary held. Run Stage
A, register the commission, leave it `proposed`, and record why Stage B did not run. An unclaimed
commission is an abstention, not a failure; the next run or the operator can claim it.

**Destination: Feed.** At most one private Feed dispatch, and only from Stage B. Stage A never delivers
anything.

```bash
orbit dispatch publish discovery.md --title "<title>" --summary "<one-line description>" --tag curiosity
```

Read the published item back before reporting success; a read-back failure means the dispatch is
unpublished, so record it and say so. If the CLI or API is unavailable, use a local outbox and mark it
undelivered. Never publish a public post, and never route a discovery to Inbox, Work or email — a
discovery needs no decision.

**Output fields.** `title` (the thing itself, not a theme), `summary` (the one-line hook),
`body` (100–150 words single discovery / 150–220 collection / ≤300 exceptional deep dive, per §5),
`links` (direct, resolving links to the artefacts), `skill: curiosity-loop`, `worth_knowing: true`,
`idempotency_key: workflow:curiosity-loop:<slug>`. Never emit `action_required` or an approval prompt.

**Abstention is success.** Either stage may refuse (§8). Zero dispatches is a complete run; the state
ledger and the commission record are the proof that the run happened.

**State and upgrade.** State in §9 is user-owned (`$CURIOSITY_STATE`, installed default
`.orbit/workflows/curiosity-loop`): keep the ledger, `seen`, research and commissions across upgrades,
and never overwrite a user's config. Report the installed version and content hash through the
runtime's verification path; never report a version the package does not declare.

**Optional context stays optional.** The Intent Map, Work Map, vault, chat history and Orbit history are
inputs in §1, never prerequisites. With none of them the skill runs in sparse mode: it prefers things
interesting on their own terms, personalises less, and abstains rather than inventing a persona.
