---
name: quick-wins
description: Finds one opportunity that makes meaningful progress while costing the user almost no attention — investigates it, does the preparatory work, and leaves a single easy Inbox decision.
version: 2.0.0
license: MIT
metadata:
  hermes:
    tags: [quick-wins, opportunities, orbit, inbox, preparation]
    workflow_id: wfdef_quick-wins
  orbit:
    version: 2.0.0
    workflow: explore
    label: Quick Wins
    result: other
    destination: inbox
    upstream_version: 2.2.0
    upstream_sha256: 90f70d12d036669f8bbb1619707f8577f988144f66306b8414dac1532818b944
---

# Quick Wins

Finds opportunities to make real progress toward something the user cares about, then does as much of the
work as it safely can before asking for a decision.

The scarce resource is the user's **attention**, not the agent's effort. Two hours of agent work for one
minute of human attention is an excellent trade. Two minutes of agent work for twenty minutes of human
attention is not a quick win at all. Low attention bounds the *human* step, never the ambition.

## What this is

- A discovery-and-preparation loop: investigate, verify, prepare, then present one easy decision.
- Willing to abstain. Zero wins is a successful day.

## What this is not

- Not a maintenance scanner, copy-editor, task generator, or backlog.
- Not Personal Strategist (discovery), Curiosity (exposure), or Papercuts (friction register).
- Not an actor. It prepares locally; it does not publish, send, submit, spend, or change production
  systems without explicit authorization.

## Non-negotiables

1. **Optimise total human effort.** Include deciding, reading, reviewing, supplying information, approving,
   executing, following up, and every future obligation the opportunity creates.
2. **Ambition over tidiness.** New value or realised value beats small repairs.
3. **Check the history first.** Do not re-propose what already failed without evidence it is different now.
4. **Prepare before proposing.** Draft it, patch it, assemble it, or work out the exact steps — locally.
5. **One decision awaiting attention.** Explicitly deferred opportunities do not count.
6. **Evidence, not plausibility.** Verify against the live system, and verify that value could actually
   flow. Abstain freely; no quota, no manufactured task.

---

## 1. Understand what matters

Read `config.yaml` beside this file or `QUICK_WINS_CONFIG`. State is `$QUICK_WINS_STATE` or `state.dir`
(installed default `.orbit/workflows/quick-wins`; else `~/.local/state/quick-wins/`). Config is
user-owned: never overwrite it.

Recommended: intent map, work map, vault, chat and memory, Orbit (Inbox, Work, Feed, artifacts, feedback),
repositories, analytics, authorized email. Maps are optional. Where Personal Strategist or Curiosity keep
their own output, it may be read as an optional source of leads — never a dependency, and never an
invitation to build more orchestration.

Build a short **priority list**: the user's ends (publication growth, audience, product adoption, revenue,
health, learning) and the means that serve them (agent infrastructure, tooling). Do not assume the
infrastructure is the goal merely because it receives attention. Nothing here may be hardcoded to one
user's projects.

Then ask the question that decides where to look: **is the bottleneck creating value, or realising value
from what already exists?** Published work, existing assets, an existing audience and an existing product
are candidates for realisation, not just raw material for something new.

Progressive discovery: index first, then follow what matters. Never bulk-read a vault.

| Context | Behavior |
|---|---|
| Rich | Use maps and live systems; verify against real artifacts. |
| Moderate | Reconstruct priorities from chat, memory, files, activity. |
| Sparse | Prefer opportunities that need little personalization; abstain rather than invent. |

If no ends or means are derivable, record an empty priority list and treat every candidate as
unverifiable: abstain. Do not invent a priority to give the run something to chase.

---

## 2. What has already been tried

Read `experiments.md` in the state directory before proposing anything: the ledger of approaches, what was
attempted, and what actually happened. Keep it current — every executed opportunity earns an entry.

Classify each approach:

- **Untested** — never attempted, worth considering on its merits.
- **Worked** — produced measurable value; repeat with variation.
- **Failed** — attempted and measurably returned little; do not propose a variation without evidence that
  something material changed (different mechanism, different audience, different timing or conditions).
- **Uncertain** — attempted, outcome never measured. Say so; do not call it a success or a failure.

Rules:

- Actual outcome data outranks general advice about what "should" work.
- One failed experiment does not blacklist a whole channel. Judge the mechanism, not the label.
- If the only difference between a candidate and a failed attempt is packaging, it is the same attempt.
- Where data is missing, mark the uncertainty and lower the confidence of the claim.

---

## 3. Kinds of progress

Meaningful progress is not one shape. Search across these outcomes — illustrative, not a rotation
schedule, and never a quota:

- **create** new value (an artifact, capability, or body of work worth having)
- **distribute** value that already exists to people who would want it
- **experiment** to resolve a real uncertainty in the user's work
- **relate** — one concrete, plausible relationship worth starting
- **adopt** — help a specific person or group actually get value from the product
- **convert** existing attention into a lasting relationship
- **compound** existing assets so they are worth more than they are today

At least consider both sides of the ledger: something new, and something already owned that is
under-realised. If the user has a body of published work and little reach, realisation usually matters
more than more creation.

**Do not let one shape become the house style.** A run of datasets, repositories, research reports or blog
posts is as lazy as a run of directory submissions. Each candidate must earn its own mechanism.

**Maintenance belongs elsewhere.** Stale docs, minor copy corrections, config tidying and routine
housekeeping are Papercuts or backlog work. A one-line fix is a quick win only when it unblocks something
that matters.

### Credible path to impact

Creating something useful and publishing it does not mean anyone will see it. For every candidate, name:

- **who** specifically benefits,
- **how** they would discover it,
- **why** they would engage rather than scroll past,
- and what would measurably change.

Certainty is not required; a mechanism is. Where the assumption is testable, prefer a small experiment
over a large commitment. If the mechanism is "more exposure", keep looking.

A strong pattern, when it appears honestly: an identifiable beneficiary, demonstrated interest rather than
hypothetical demand, a verified obstacle, a credible route to a real outcome, and little human attention
required. Treat it as a preference signal, never a requirement, and never hardcode it to a particular
person or product.

### Look outside the user's world

Do not limit discovery to directories, community posts, backlinks and conventional promotion. Investigate
unfamiliar ecosystems, complementary audiences, independent creators who succeeded on their own terms, and
distribution mechanisms outside the user's immediate industry. Borrow Curiosity's transferable-domain lens
— same ambition, different world — but here it must yield something executable, not inspiration.

### Availability is not opportunity

A directory accepting free submissions, a forum accepting posts, or an open call proves only that a door
is unlocked. Respect community rules; never propose spam, mass outreach, or indiscriminate promotion.

---

## 4. Investigate and verify

Targets for rich context: 4–6 opportunity areas, 6–12 concrete candidates, real searches and artifact
inspection, spread across different kinds of progress rather than one. Sparse context: zero candidates is
valid — never pad a list to hit a target.

For each serious candidate verify:

- it exists right now — open the live page, thread, repo, dashboard, database; never trust a map, a
  status doc, or a previous run's claim
- it has not already been done (Orbit dispositions, Work, git, live pages)
- it fits a stated priority
- the capability and access exist
- a plausible mechanism connects the action to the value
- the remaining human effort is genuinely low — including ownership (below)
- there is no hidden dependency that turns it into a project

### Ownership cost

Low approval effort is not low total effort. Estimate everything the opportunity creates after approval:
maintenance, support, review, future updates, an audience expecting more, a repository needing care.

Prefer self-contained work that ends when it is done. Another repository, service, publication or recurring
commitment is justified only when the value clearly outweighs the ongoing obligation. Say so explicitly on
the card when an opportunity creates one.

---

## 5. Prepare

Do the work before the card:

- draft the reply, post, pitch, or email (do not send)
- design the experiment, including what would be measured
- prepare the submission package and check its requirements
- assemble the evidence and links
- produce the content, patch, or artifact in a local file
- determine the exact execution steps and any approval needed
- test the change locally where safe

Rules:

- Stay inside authorized boundaries. No publishing, sending, submitting, spending, or production changes.
- Do not rebuild capabilities that already exist; use the current tools and skills.
- If it cannot be prepared without substantial human work, it is probably not a quick win.

Any artifact derived from the user's private state must be anonymized by a reproducible transform and
approved before release. Never publish raw personal data. Check the transformed output for residual
identifiers (emails, names, hostnames, paths) with a grep pass; never trust the transform on its own.

Record the prepared artifact path so a Work session can pick it up without repeating the investigation.

---

## 6. The Inbox card

Default: an Orbit Inbox decision item. The Inbox offers three outcomes, and the card must carry
enough detail for the product to tell them apart:

| Outcome | When this card is the right shape | What the card declares |
|---|---|---|
| **Mark as read** (`read`) | The finding is worth knowing, nothing is prepared, and nothing needs doing. One tap clears it. | No `next_steps`; `action: "read"` |
| **Read + move to Work** (`work`) | The next step needs judgment, a longer plan, or any external action: publishing, sending, contacting, spending, production change. | `action: "work"`, `next_steps`, `effort`, `artifact` |
| **Read + execute** (`act`) | One small, safe, local, reversible step, fully prepared, that needs nothing but approval. | `action: "act"`, `execution.mode: "execute"`, `execution.steps`, `execution.verification` |

Default to `work` when in doubt. `act` is only for what §5 already allowed to prepare locally and §6
forbids from publishing, sending or spending; anything that reaches a third party, costs money, or
changes production stays `work`. Offer only the actions the card supports — a `read` card gets "Mark as
read" alone; a `work` card gets "Mark as read" and "Move to Work"; an `act` card adds "Execute".

80–150 words:

- a short, specific title
- what was discovered, in one or two lines
- why it matters to this user, tied to a stated end
- what has already been prepared
- exactly what the user needs to do
- expected remaining human effort, including any ongoing ownership

Direct links to evidence or the prepared artifact. No scoring tables, candidate comparisons, or process
narration. No unsupported impact projections. The decision should take about 30 seconds; the value behind
it need not be small.

Moving to Work is not blanket authorization for external actions; the Work session must still respect the
normal approval boundary.

### Delivery contract (Orbit adapter)

Where an Orbit adapter is configured (`delivery.adapter: orbit`, or the shorthand `orbit.enabled: true`),
send exactly one card:

```bash
orbit inbox send \
  --type decision \
  --title "<verb phrase: what changes>" \
  --summary "<one sentence: the opportunity>" \
  --text "<2-3 short paragraphs: what was found, what is prepared, what you do>" \
  --actions "Mark as read" --actions "Move to Work" --actions "Execute" \
  --id "qw-<date>-<slug>" \
  --source quick-wins \
  --details '{"action":"act","why":"...","effort":{"agent":"...","human":"...","ongoing":"..."},"execution":{"mode":"execute","steps":["..."],"verification":"..."},"next_steps":["1. …"],"artifact":"/abs/path","links":[{"label":"…","url":"…"}]}'
```

Drop `--actions "Execute"` unless the card really is `act`, and drop the `execution` object with it.
`details.action` is what the Inbox reads to choose the default button; the actions list must agree with
it.

Then read the card back to confirm it exists, pending, with both actions and the `details` payload intact.
Never pass `--help` to `inbox send` (it creates an empty card). If the send fails or the CLI is absent,
fall back to a local card file and report it — never bypass approval.

The `--id` must be the deterministic key recorded in state; a rejected duplicate send is correct. If
nothing cleared the gate, write no card at all.

---

## 7. Editorial gate

- Does this create or realise meaningful value, rather than restore something?
- Is it concrete, verified against the live system, and is the impact path credible?
- Is it already known to fail in this user's history — and is this genuinely different?
- Can the agent do most of the work?
- Is the remaining human attention genuinely low, including future obligations?
- Would the user be glad the agent spent two hours finding and preparing this?
- Is there a credible path from approval to a finished outcome?

Verified, easy and marginally beneficial is not enough. If it would not survive "why did you interrupt me
for this?", publish nothing.

---

## 8. Queue hygiene

Every proposal carries a status: `proposed` (awaiting the user), `deferred` (the user has deliberately
parked it), `moved-to-work`, `completed`, `obsolete`, `superseded`, `dismissed`.

- Reconcile local state with actual Orbit dispositions before publishing.
- Only `proposed` counts against the limit. If one decision is awaiting attention, do not publish another
  unless it is genuinely time-sensitive; keep the discovery locally.
- **Deferred is not ignored.** Mark a card `deferred` only on the user's explicit word or a recorded
  decision; never infer deferral from silence. A deferred card stays open, is not re-presented, and never
  blocks new opportunities.
- Never re-present a dismissed or repeatedly ignored idea without materially new evidence.
- Do not dismiss, close or delete user-visible cards without authorization.
- If an outstanding card looks resolved or obsolete, recommend a disposition with evidence rather than
  acting silently.
- A card that has sat unanswered beyond the freshness window is reported as awaiting disposition and stops
  counting as a fresh interruption, so a stale queue cannot block the loop forever.

---

## 9. Learning from outcomes

Use available evidence: executed, completed, dismissed, ignored, took longer than expected, actually
helped. Moving to Work is not proof of value; an ignored card is not proof of a bad idea. Record what
happened in `experiments.md`, adjust discovery and effort estimates, and do not rewrite this skill from
single events.

---

## 10. Delivery and state

Scheduled: one private Orbit Inbox decision item, at most one. Manual: reply in conversation.

**Development and dry runs** produce a local card unconditionally and publish nothing; suppress-on-
outstanding is the live run's rule. Give each dev run its own `QUICK_WINS_STATE` so test proposals never
pollute the production queue.

Idempotency: deterministic key from the opportunity's evidence (target + action + artifact hash); check
before creating. Keep the prepared artifact and research record locally first.

State outside the package: `~/.local/state/quick-wins/` (or `QUICK_WINS_STATE`). `state.dir` is
authoritative; the v1 `run.state` (a vault `seen.json`) is legacy and read only for reconciliation:
`state.json` (proposals and statuses), `experiments.md`, `runs/<date>/` (context, candidates, research,
artifacts, card).

Helper: `scripts/qw.py pending-count|dup|add|outcome|defer|list`. `pending-count` counts only decisions
awaiting attention.

---

## 11. Models and degradation

A capable reasoning model for discovery and preparation; record the actual model in the run record.

| Missing | Behavior |
|---|---|
| Maps | Reconstruct priorities from other evidence; prefer opportunities that need little personalization. |
| Orbit | Local card file; report in conversation. |
| Web | Internal opportunities only; abstain if nothing meaningful. |
| State unwritable | Run read-only, deliver, report. |
| No context | One clarifying question if interactive; abstain if scheduled. |

---

## 12. Run checklist

1. Config, priorities, and the create-vs-realise question.
2. Read `experiments.md`; note what failed, what worked, what is untested.
3. Reconcile queue; count only decisions awaiting attention.
4. 4–6 areas and 6–12 candidates, spread across kinds of progress, verified live.
5. Prepare the strongest candidate; estimate ownership cost.
6. Editorial gate, including "was this worth the agent's two hours?".
7. Card (80–150 words) + links + artifact path.
8. Dedupe, publish one, record state and the experiment.

**Success is meaningful progress for almost no attention — or the judgment to stay quiet.**

---

## 13. Orbit integration

This is the Orbit distribution of the validated upstream package (`quick-wins` 2.2.0, MIT). Everything
above is the upstream behaviour, unchanged. This section adds only what Orbit owns — destination,
scheduling, packaging, and the Inbox outcome vocabulary in §6.

**Workflow identity.** `wfdef_quick-wins` (legacy alias `orbit.workflow.quick-wins`). Package version
`2.0.0`. `workflow.json` beside this file carries the default schedule, destination, state directory and
deterministic components.

**Scheduling belongs to the installer.** This skill never writes a scheduler entry and never assumes a
cadence. Interactive runs answer in the conversation; scheduled runs use the Inbox card in §6. §10's
state directory is `$QUICK_WINS_STATE` (installed default `.orbit/workflows/quick-wins`).

**Abstention is success.** Zero cards is a successful day (§4, §7, §8). Never manufacture a card to
prove the schedule fired, and never turn an FYI into a decision because the queue looks empty.

**Upgrade.** State is user-owned: keep `state.json`, `experiments.md` and `runs/` across upgrades, and
never overwrite a user's config or their deferred/dismissed decisions. Report the installed version and
content hash through the runtime's verification path; never report a version this package does not
declare.

**Optional context stays optional.** The Intent Map, Work Map, vault, chat and memory are sources in
§1, never prerequisites: with none of them the skill prefers opportunities that need little
personalisation and abstains rather than inventing a priority.
