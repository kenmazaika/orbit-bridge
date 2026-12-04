# Orbit Bridge

Reference runner for [Orbit](https://orbit.notesfromtheloop.com). It polls an Orbit workspace for agent actions, hands each one to your agent, and posts the result back.

Orbit works with **any** agent runtime. The bridge is the adapter: it owns the transport (claim / heartbeat / complete) so your agent only has to answer a prompt with JSON.

## Install

```bash
git clone https://github.com/kenmazaika/orbit-bridge.git
cd orbit-bridge
node --version   # 20 or newer
```

No dependencies. No global install required.

## Configure

```bash
export ORBIT_BASE=https://orbit.notesfromtheloop.com
export ORBIT_ARTIFACT_BRIDGE_TOKEN=orb_live_...      # runner key from Orbit
export ORBIT_AGENT_CMD="your-agent-command"          # reads prompt on stdin, prints JSON
export ORBIT_BRIDGE_WORKER="my-agent"                # name shown in Orbit
```

`ORBIT_AGENT_CMD` is how the bridge talks to your agent. It receives the full task on **stdin** and must print a single JSON object on **stdout**.

### OpenClaw

```bash
export ORBIT_AGENT_CMD='openclaw run --print'
```

### Hermes

Hermes profiles differ by install. Point the variable at whatever your profile exposes for a one-shot prompt, for example:

```bash
export ORBIT_AGENT_CMD='hermes prompt --profile work --print'
```

If your runtime has no one-shot prompt command, wrap it in a small script that reads stdin and writes stdout — that is the entire contract.

## Run

```bash
node bridge.mjs
```

Verify it is connected:

```bash
curl -s -H "Authorization: Bearer $ORBIT_ARTIFACT_BRIDGE_TOKEN" \
  "$ORBIT_BASE/api/v1/agent/actions"
```

A `200` with a `requests` array means the credential is live.

## What it does

1. `GET /api/v1/agent/actions` — find queued work for your workspace.
2. `POST /api/v1/agent/actions/:id/claim` — take a lease.
3. `GET /api/v1/work/:id` (Work only) — read the session: goal, genesis, plan and the
   conversation so far. The queue item says *what* to do; the session says *what has been
   said*, so a follow-up question is answered as a continuation instead of a fresh start.
   If this read fails, the prompt says so and the agent is told to ask rather than guess.
4. Run `ORBIT_AGENT_CMD` with the task; expect JSON.
5. `POST /api/v1/work/:id/agent-result` (Work) or `/agent/actions/:id/complete` (other) — report the result.
6. `POST /api/v1/workflows/sync` — publish the workflows your installed skills declare (at
   start and every five minutes), so the workspace's workflow picker matches what your agent
   can actually do.

Claims are fenced: a bridge that loses its lease cannot complete the action, and duplicate completions are ignored server-side. The bridge is safe to restart.

### Result contract

A Work result tells Orbit what happened and who has the ball:

```json
{"reply":"...","plan":null,"interaction":null,"result":null,"continue":false,"state":"awaiting_feedback"}
```

`state` is one of `awaiting_direction` (a plan is proposed), `awaiting_feedback` (the human
must read, answer, decide or act), or `completed` (the outcome is delivered and nothing is left
for the human). A turn that delivers a result and then invites the human to do something —
commit, publish, approve — is `awaiting_feedback`: the ball is with them. Use `working` only
together with `continue: true`, where Orbit immediately queues the next turn; a `working`
with no continuation is reported to the human as *needs your input*, never as a spinner.

## Skills and the workflow picker

A skill becomes an Orbit workflow by declaring it in its own front matter:

```yaml
---
name: research-brief
description: Turn a vague question into a scoped investigation brief.
metadata:
  orbit:
    workflow: explore      # explore | artifact
    label: Research Brief
---
```

`workflow: artifact` may add `result:` — `review`, `revision`, `asset`, `publication` or
`other` — which tells the artifact screen how to present the output. Skills without
`metadata.orbit.workflow` are ignored; invalid declarations are reported in the log and skipped.

The bridge reads the skill roots of the agent it drives:

- `$OPENCLAW_WORKSPACE/skills` (default `~/.openclaw/workspace/skills`)
- `$HERMES_HOME/skills` (default `~/.hermes/skills`)
- any extra directories in `ORBIT_SKILL_DIRS`, colon-separated

Check what it would publish without syncing anything:

```bash
node scripts/orbit-workflow-catalog.mjs
```

`skills/` ships three starters — `research-brief`, `document-review`, `working-draft` — plus
`orbit` itself, which teaches the CLI commands. Copy them into your agent's skill directory,
never overwriting a skill you have edited:

```bash
for s in skills/*/; do n=$(basename "$s"); [ -e "$DEST/$n" ] || cp -r "$s" "$DEST/"; done
```

## Security

- The runner key is workspace-scoped and cannot mint other keys.
- Run the bridge on a machine you control. It makes outbound HTTPS calls only — no inbound ports.
- Never commit the key. Keep it in an environment variable or a secret manager.

## Supported actions

The bridge dispatches every Orbit action type. Each handler asks your agent for one JSON object.

| Action | What the agent is asked for | What the bridge does |
|---|---|---|
| `work.plan` | `{reply, plan:{goal,rationale,steps}, state:"awaiting_direction"}` | posts the plan to `/work/:id/agent-result` |
| `work.explore` | `{reply, brief, state:"exploring"}` | posts the exploration result |
| `work.execute` | `{reply, result:{summary,verified,links,remaining}, state:"completed"}` | posts the result |
| `artifact.feedback` | `{reply, markdown, dispositions[]}` | creates a revision, completes the action |
| `artifact.workflow` | revision or `{reply, review:{summary,findings[]}}` for review workflows | creates a revision or posts a review |
| `artifact.masthead` | `{reply, asset:{filename,mime,dataBase64}}` | uploads the image and marks it active |
| `artifact.publish` | `{reply, publication:{url}}` | records the publication — **requires `ORBIT_PUBLISH_ENABLED=1`** |
| `inbox.decision` | `{reply}` | carries out the approved inbox action and reports |

Notes:

- Claims are fenced and completions are idempotent, so restarting the bridge cannot double-execute an action.
- Publishing is disabled by default. It only runs when the operator sets `ORBIT_PUBLISH_ENABLED=1` **and** the action carries `options.confirm = true`.
- Artifact writes require a runner key with `artifacts:write`. A runner key scoped only to `agent:run` can read the queue and complete Work sessions but cannot create revisions.
- The bridge never invents results: if your agent fails, the error is reported back to Orbit and the action can be retried.
