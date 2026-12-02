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

## Typical requests

- "Send me an Orbit message saying hello" → `orbit inbox send --text "Hello."`
- "Create an Orbit artifact summarizing today" → `orbit artifact create --title "Summary — <date>"`,
  then `orbit artifact revise <id> --file summary.md`.
- "What's waiting for me in Orbit?" → `orbit actions pending`.
