# Orbit delivery scenarios

Eight worked examples of the routing rules in `../SKILL.md`. Each one answers the same four
questions: **what belongs in Orbit**, **where**, **how the person interacts with it**, and
**what to avoid**. Load this when you are about to deliver a sprint, a recommendation, an
informational update, or an article.

The one rule behind all of them: the person's attention is the scarce resource. One home per
result, one entry point per batch of attention, and nothing created just to look busy.

---

## 1. Research sprint

A sprint produces a research report, evidence, several datasets, and recommendations.

**What belongs in Orbit**

- A coherent Files package: the report, `00-START-HERE.md`, and the evidence behind it.
- One Inbox completion notice that links the index.
- Separate actionable Inbox items only where there is a real decision to make.

**Where**

- Files: `/Sprints/NN - <Sprint Name>/` with `00-START-HERE.md` at the root, the report in
  `Reports/` (or at the root when there is only one), datasets and evidence in `Evidence/`.
- Inbox: one `--type message --kind sprint-completion` item, `--primary-ref` pointing at
  `00-START-HERE.md`, the folder plus at most two or three key files as secondary refs.
- Inbox: one atomic decision item per real recommendation, or one `approval-batch` when the
  recommendations are one coherent decision.

**How the person interacts**

They open the completion item on their phone, tap the primary link, read `00-START-HERE.md`
(two screens), and follow the ordered links that matter to them. If there is a decision they
tap it, read the one-line question, and answer or move it into Work to plan it.

**Avoid**

- An Artifact for the report or the completion report.
- One Inbox message per document, or the whole report pasted into the completion item.
- A folder per file, or a second copy of the report in another surface.
- A separate notification for each step the sprint took.

---

## 2. Engineering sprint

A sprint implements several changes and produces validation evidence.

**What belongs in Orbit**

- Curated supporting files: the completion report, validation evidence, test counts, a
  short list of what changed.
- One Inbox completion notice linking the primary report.
- Separate Inbox decisions only when follow-up authorization is needed (deploy, spend,
  anything external).

**Where**

- Source code: the repository, not Orbit. That is the durable copy.
- Files: the sprint folder with `00-START-HERE.md`, the report, and an evidence file (or a
  small `Evidence/` folder for logs and screenshots that are worth reading).
- Inbox: one `sprint-completion` item with the primary ref on the report or index. Follow-up
  authorization goes in its own item: "Deploy to production" with the checklist and what has
  not happened yet (nothing deployed, nothing merged to main).

**How the person interacts**

They read the completion notice, open the report, scan what changed and how it was verified,
and only then decide whether to authorize the follow-up. The decision item is answerable on
its own without reopening the sprint.

**Avoid**

- Committing build output, screenshots or logs to Orbit instead of the repo.
- Bundling "please authorize deploy" into the completion notice.
- An Artifact for the report; an Artifact is for a document under revision.
- Claiming something works without the test output that shows it.

---

## 3. Distribution sprint

A sprint discovers or prepares multiple distribution opportunities.

**What belongs in Orbit**

- One grouped decision: `approval-batch` with each destination as an identifiable item, the
  drafts or venue notes linked, and evidence attached as Files.
- Nothing sent. The person authorizes each specific action before it is executed.

**Where**

- Files: one folder for the sprint with the opportunities document and the draft material.
- Inbox: one `--type decision --kind approval-batch` item. Title states the objective
  ("Approve submissions for three newsletters"), `--items-file` lists the destinations with
  stable ids, `--primary-ref` points at the opportunities document, secondary refs point at
  drafts.
- A particularly consequential or unusual destination gets its own Inbox item, not a row in
  the batch.

**How the person interacts**

They read the objective, scan the item rows, open a draft if they want, and reply with what to
skip ("skip 3") or move it into Work. Work shows the items as rows they can include, skip or
hold; the approved scope is what executes, and nothing outside it can run.

**Avoid**

- Sending, posting, submitting or emailing anything without explicit per-action approval.
- Creating a new blog-writing Artifact for every opportunity to hold the draft; drafts are
  Files unless the person is actively revising the article with you.
- Twelve separate Inbox items for one coherent review.
- Blanket approval of unrelated changes hidden inside the batch.

---

## 4. Blog article

The person and the agent are iteratively developing an article.

**What belongs in Orbit**

- An Artifact for the article itself: the thing being revised, with a revision history.
- Supporting research in Files, linked from the article or the Work session.

**Where**

- Artifacts: one artifact per article, revised in place (`orbit artifact revise <id> --file
  draft.md`, or the `artifact` field in a Work turn). This is the case the Artifact surface
  exists for.
- Files: interview notes, sources, datasets, images — a folder the person can open from the
  artifact or the Work session.
- Work: the session where the drafting and editing conversation happens; it keeps the link to
  the artifact and to the research folder.

**How the person interacts**

They open the artifact on their phone, read the current version, leave a comment or a
direction, and the agent revises the same document. Versions are comparable.

**Avoid**

- A new Artifact for each revision.
- Replacing the artifact with a File report at the end; the artifact is the living document.
- Pasting the whole research pack into the artifact body instead of linking a Files folder.

---

## 5. Single actionable recommendation

The agent has one concrete task to recommend.

**What belongs in Orbit**

- One concise, yesable Inbox item: `--type decision`, the action in the title, the reason in
  one or two lines, one primary ref, `--actions` for the reply words, and `--instruction` that
  says what a reply does and what has not happened.
- A natural path into Work, and default execution once approved.

**Where**

- Inbox: the item itself. "Submit the existing Hermes article to The Pragmatic Engineer" —
  nothing has been sent.
- Work: the person moves it there, sees the origin card, refines or approves the plan. The
  plan is a **Default action**: no specialized skill, no Artifact, the agent does the task with
  its normal tools and reports the result.

**How the person interacts**

One tap to approve from Inbox, or move to Work to adjust. The item is comprehensible on its
own without any other message.

**Avoid**

- An Artifact, or a writing workflow, attached to an ordinary operational task.
- A vague title ("Newsletter opportunity") that hides the action.
- Sending two items for one decision, or following it up with a reminder after one day.

---

## 6. Informational update

The agent has something useful to tell the person and does not need a decision.

**What belongs in Orbit**

- One dispatch in Feed: what happened, why it matters, what the person might do next (if
  anything). Nothing to answer.

**Where**

- Feed: `orbit dispatch publish note.md --title "..." --summary "..."` (add `--draft` unless
  the person asked for it to be published). Feeds hold asynchronous reading: digests,
  observations, "worth knowing" findings.
- Inbox only if the update genuinely changes what the person must do — and then it is a
  decision, not an FYI.

**How the person interacts**

They read it when they have a moment. Nothing waits on them; there is no reply to give.

**Avoid**

- Turning an FYI into a task ("Review this and confirm") to have something in Inbox.
- A decision item with no decision in it.
- A separate dispatch per finding; one digest reads better than four pings.

---

## 7. Completed sprint requiring no decisions

The sprint finished and there is nothing for the person to decide or authorize.

**What belongs in Orbit**

- Durable sprint outputs, in the agent's own storage.
- One curated Files package with `00-START-HERE.md`.
- One concise completion notice in Inbox linking the index.

**Where**

- Files: the sprint folder and its index.
- Inbox: one `sprint-completion` item with the primary ref on the index.

**How the person interacts**

They read the notice, open the index when it suits them, and move on. There is no item to
clear.

**Avoid**

- Invented follow-up tasks or placeholder decisions merely to populate Inbox or Work.
- An "FYI, nothing to do" decision item with choices.
- An Artifact for the completion report.
- Repeating the report inside the completion item.

---

## 8. Simple ordinary action

The person asked for one ordinary task — the canonical example is "submit the existing
article to this newsletter".

**What belongs in Orbit**

- The instruction to act, if it needs the person's approval; the result, in Work, when it is
  done.

**Where**

- Inbox: the short yesable item (see scenario 5) when approval is needed.
- Work: the session that executes it. The plan omits `skill` and `deliverTo` — a **Default
  action** with no Artifact. Orbit records the approved scope and the result.
- A file the person should read afterwards goes to Files with `orbit files push`.

**How the person interacts**

Approve and start; the agent does the task and reports back in the session. If it needs a
destination later, they can name it.

**Avoid**

- A writing workflow or an Artifact attached to a submission or operations task.
- Asking the person to pick a skill when the plan needs none.
- Reporting the action as done before the result is actually in.
