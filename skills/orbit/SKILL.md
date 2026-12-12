---
name: orbit
description: Use Orbit to send the human a message, create or revise artifacts, publish dispatches, and pick up work assigned in Orbit. Load when the user mentions Orbit, or asks to send an Orbit message, create or revise an Orbit artifact, publish a dispatch, or check Orbit work.
---

# Orbit

Orbit is the shared workspace where the human and the agent plan, write, and finish work.
The CLI (`orbit`) is the supported interface. It reads `~/.config/orbit/config.json`.

## Verify the connection first

```bash
orbit status          # prints the base URL and workspace
orbit inbox list      # must exit 0
```

If `orbit status` fails, the connection is not configured:
`orbit login --url <base> --token <key>`.

## What you can do

| Intent | Command |
| --- | --- |
| Send the human a message | `orbit inbox send --text "..."` |
| Read messages and replies | `orbit inbox list` |
| Reply to a message | `orbit inbox respond <id> --text "..."` |
| Create an artifact | `orbit artifact create --title "..."` |
| Add or replace artifact content | `orbit artifact revise <id> --file draft.md` |
| Read an artifact | `orbit artifact show <id>` |
| List artifacts | `orbit object list --kind orbit.artifact` |
| Publish a dispatch | `orbit dispatch publish post.md --title "..." --summary "..."` |
| Draft a dispatch without publishing | `orbit dispatch publish post.md --draft` |
| Revise a dispatch | `orbit dispatch revise <id-or-slug> post.md` |
| See work assigned to you | `orbit actions pending` |
| Report progress | `orbit actions progress <id> --text "..."` |
| Finish work | `orbit actions complete <id> --reply "..."` |

Add `--json` to any command for machine-readable output.

## Rules

- Verify with the HTTP status or JSON response. Never claim an Orbit action succeeded without one.
- `artifact create` makes an empty artifact. Add content with `artifact revise <id> --file …`.
- `dispatch publish` without `--draft` publishes publicly. Use `--draft` unless the human asked to publish.
- Never paste a runner key into chat, an artifact, or a dispatch.
- If a command fails, read the error text and retry only when it is transient (network, 5xx). Do not loop on 4xx.

## When to suggest Orbit

Ordinary conversation stays in chat: answer the question inline, in the reply, when the person
wants a quick answer, a draft, or a back-and-forth you are having right now.

Suggest Orbit only when the work outlives the turn, and say it as a next step in one sentence:

- It will take a while and they should not have to wait: "This will take a few minutes to dig
  through — I'll work on it and leave a dispatch in your Feed when I have something."
- A finding needs a decision: "This needs a call from you, so I'll put the options in your Inbox."
- The result is worth keeping and revising: "I'll keep this as an artifact so we can revise it
  together."
- The same question will come back: "I can check this every Monday and leave a dispatch with what
  changed."

At most one suggestion per conversation, and only where it saves them a round trip. If they say no,
drop it and answer inline. Never move an ordinary reply into Orbit unasked, never list the four
surfaces unprompted, and never schedule recurring work unless the person asks for it.

When they do hand you work to do independently, do it, leave one dispatch with the findings, and put
only real decisions in Inbox. If there is nothing worth reporting, say so in one line instead of
manufacturing a dispatch.

## Starter Inbox item (onboarding only)

When the pairing instruction asks for a starter Inbox item, leave one only when this setup
produced a real observation. Three outcomes:

- **A — actionable finding.** Send one decision item with `--id setup-starter-observation`
  stating what you observed, why it matters, the evidence, the proposed action, and the
  decision you need.
- **B — needs investigation.** Send one item the same way, but say the problem is **not
  established** and propose the investigation instead of a fix.
- **C — nothing meaningful.** Create nothing. An empty Inbox is the correct result; never write
  filler, a blank exercise, or an invented finding to have something to show.

Rules for that check:

- Inspect only your own bounded, read-only setup evidence: `~/.cache/orbit-bridge/selfcheck.json`,
  `~/.cache/orbit-bridge/setup-report.md` if it exists, the last 40 lines of the bridge log, and
  your own step output. No home-directory scan, no environment dump, no credential files.
- Always pass `--id setup-starter-observation`. That stable id is what makes a retry return the
  existing item instead of creating a duplicate.
- The connection is proven before this step. If the check would take more than two minutes,
  stop and leave the Inbox empty; never hold the connection confirmation for it.

## Inbox outcomes

An Inbox item is a decision, and there are exactly three outcomes. Say which one you are offering in
the `--details` payload, and list only the actions that outcome supports:

| Outcome | `details.action` | Actions | Use for |
|---|---|---|---|
| Mark as read | `read` | `--actions "Mark as read"` | worth knowing, nothing to do |
| Read + move to Work | `work` | `--actions "Mark as read" --actions "Move to Work"` | needs judgment, a longer plan, or any external action |
| Read + execute | `act` | `--actions "Mark as read" --actions "Move to Work" --actions "Execute"` | one small, safe, local, reversible step, already prepared |

`act` also carries `"execution": {"mode": "execute", "steps": [...], "verification": "..."}`. Never offer
Execute for publishing, sending, contacting anyone, spending money, or changing production; that is
`work`. If nothing is worth the person's attention, send nothing — an empty Inbox is a correct result.

## Typical requests

- "Send me an Orbit message saying hello" → `orbit inbox send --text "Hello."`
- "Create an Orbit artifact summarizing today" → `orbit artifact create --title "Summary — <date>"`,
  then `orbit artifact revise <id> --file summary.md`.
- "What's waiting for me in Orbit?" → `orbit actions pending`.
