# Orbit Bridge

Reference runner for [Orbit](https://orbit.notesfromtheloop.com). It polls an Orbit workspace for agent actions, hands each one to your agent, and posts the result back.

## Supported agents and integration model

The bridge ships first-class adapters for **OpenClaw** and **Hermes**:

| Runtime | Adapter | Invocation |
| --- | --- | --- |
| OpenClaw | `agent-openclaw.mjs` | `openclaw agent exec --json` in the OpenClaw workspace |
| Hermes | `agent-hermes.mjs` | `hermes --in <workspace> -z <prompt> --cli` with the machine's own provider config |

Any other shell-capable agent is supported through one contract, not a native
integration: point `ORBIT_AGENT_CMD` at a command that reads the task on **stdin** and
prints a single JSON object on **stdout**. The bridge owns the transport (claim /
heartbeat / complete), so the command only has to answer the prompt with JSON. Other
runtimes are not tested as first-class adapters; the stdin/stdout JSON contract is the
supported integration point.

## Install

```bash
git clone https://github.com/kenmazaika/orbit-bridge.git
cd orbit-bridge
node --version   # 20 or newer (the orbit CLI needs 22.12+)
```

No dependencies. No global install required.

## Install as a service

```bash
./install-service.sh --user     # no root: ~/.config/systemd/user/orbit-bridge.service
# or, if you have sudo:
./install-service.sh --system   # /etc/systemd/system/orbit-bridge.service
```

The installer reads the env file (`~/.config/orbit-bridge.env` by default, or
`ORBIT_BRIDGE_ENV`) and refuses to install when it is missing, so create it first as
shown in [Configure](#configure).

The installer resolves node and the agent CLI to absolute paths, writes the real install
directories into the unit's `PATH`, and refuses to install a service that cannot spawn the
agent. It is idempotent: re-running rewrites the same unit, enables it (a no-op when
already enabled) and restarts exactly one instance. It also refuses to add a user unit
when a system unit (or the reverse) already supervises the same service name, because two
supervisors would race for the bridge lock; use `--take-over` to replace one deliberately.

After starting the service the installer waits for the bridge's real round trip (Orbit
API plus one agent prompt) and exits non-zero if it fails. `--no-wait` skips that wait.

To update an existing install, use [`./upgrade.sh`](#upgrading-an-existing-install);
re-running the installer alone does not pull new code.

A `--user` unit only starts at boot when lingering is enabled. The installer checks
`loginctl show-user "$USER" -p Linger`; if it is `no`, it prints the exact
`loginctl enable-linger "$USER"` step and reports the install as **not durable across
logout/reboot** until that is done. It never claims reboot persistence it has not
observed.

If systemd is unavailable, running the bridge in the foreground is the only option. A
`nohup`/`setsid` process is **not** a durable install: it has no restart, no boot start,
and no logout survival. Say so rather than calling it installed.

## Configure

Write the configuration to `~/.config/orbit-bridge.env` (mode `0600`; the service
installer loads it as the unit's `EnvironmentFile`, and the bridge reads the same
variables when run by hand):

```bash
ORBIT_BASE=https://orbit.notesfromtheloop.com
ORBIT_ARTIFACT_BRIDGE_TOKEN=orb_live_...      # runner key for this workspace
ORBIT_AGENT_CMD='node agent-openclaw.mjs'     # reads prompt on stdin, prints JSON
ORBIT_BRIDGE_WORKER='my-agent'                # name shown in Orbit
```

`ORBIT_BASE` is the Orbit origin (the API lives under `/api/v1`; a value that already
ends in `/api/v1` keeps working). `ORBIT_AGENT_CMD` is how the bridge talks to your
agent. It receives the full task on **stdin** and must print a single JSON object on
**stdout**.

### Hosted Orbit Cloud and self-hosted Orbit

The same bridge talks to either deployment; only `ORBIT_BASE` and where the runner key
comes from change.

- **Orbit Cloud** (hosted, invitation-only private beta at
  `https://orbit.notesfromtheloop.com`): the workspace's welcome page generates a
  one-time pairing instruction. It redeems the pairing token with
  `POST /api/v1/pairings/redeem` and body `{"token":"pair_...","runnerName":"..."}`
  (HTTP 201 with `key`), writes the four `ORBIT_*` lines to
  `~/.config/orbit-bridge.env` with mode `0600`, installs the service, and verifies
  readiness. You do not create the runner key by hand.
- **Self-hosted Orbit**: point `ORBIT_BASE` at your deployment and use the runner key
  the operator configured for the workspace (`ORBIT_ARTIFACT_BRIDGE_TOKEN` in the core
  server's environment). The hosted pairing endpoint is not part of the self-hosted
  server; see the core `orbit` repository README for deploying it.

### OpenClaw

```bash
export ORBIT_AGENT_CMD='node agent-openclaw.mjs'
# optional: pin the model / isolate OpenClaw's own state
export ORBIT_OPENCLAW_MODEL='deepseek/deepseek-v4-flash'
```

`agent-openclaw.mjs` invokes `openclaw agent exec --json` and unwraps its `final` field.

### Hermes

```bash
export ORBIT_AGENT_CMD='node agent-hermes.mjs'
# optional: run as a non-default Hermes profile
export ORBIT_HERMES_PROFILE='work'
```

`agent-hermes.mjs` invokes `hermes -z "<prompt>" --cli` and reuses the provider config
already on the machine.

### Continuity: run in the agent's own workspace

An Orbit turn must run as the same agent the person works with outside Orbit, so the
adapters resolve the runtime's own workspace and run the turn there:

| Runtime | Workspace | Invocation |
| --- | --- | --- |
| OpenClaw | `ORBIT_OPENCLAW_WORKSPACE`, else `agents.entries[<agent>].workspace` / `agents.defaults.workspace` from `openclaw.json`, else `~/.openclaw/workspace` | `openclaw agent exec ... --cwd <workspace>` |
| Hermes | `ORBIT_HERMES_WORKSPACE`, else `$HOME` | `hermes --in <workspace> -z ...` |

Without this the turn runs in the bridge's working directory, and a request like
"turn the plan we worked on into an artifact" searches the wrong tree and reports the
material missing even though the agent has it.

The bridge also exports `ORBIT_URL` (the Orbit origin) and `ORBIT_TOKEN` (the runner
key) to the agent process, so the `orbit` CLI used by the skill reaches the workspace
the task belongs to instead of whatever `~/.config/orbit/config.json` was last logged
into. A work turn additionally gets `ORBIT_WORK_SESSION`, so `orbit artifact revise`
lands on the right session.

If your runtime has no one-shot prompt command, wrap it in a small script that reads stdin and writes stdout — that is the entire contract.

### Clean-room runs and test isolation

A disposable working directory is **not** isolation. The runtime resolves agent state from `HOME`, `HERMES_HOME`, `OPENCLAW_STATE_DIR`, `XDG_*` and the CLI config path, so a harness that creates a temp `HOME` but inherits `HERMES_HOME` writes into the live session store. The adapters and `bridge.mjs` refuse to start (exit `78`) when a run is clean-room-like but its resolved runtime state points into the operator's live agent state.

For a test or evaluation run, declare a disposable root and run preflight **before** launching anything:

```bash
node bin/orbit-clean-room.mjs preflight \
  --root /tmp/orbit-clean-1234 \
  --identity ken+test-1234@example.invalid
```

`cleanRoomEnv()` builds the isolated child environment (provider keys are the only thing inherited, through an explicit allowlist). See [`docs/clean-room.md`](docs/clean-room.md) for the full contract and harness checklist.

## Run

```bash
node bridge.mjs
```

Verify it is connected:

```bash
curl -s -H "Authorization: Bearer $ORBIT_ARTIFACT_BRIDGE_TOKEN" \
  "$ORBIT_BASE/api/v1/agent/actions"
```

A `200` with a `requests` array proves the credential works and the bridge can reach the
queue. It does **not** prove your agent answers. That is what the readiness report below is
for.

## Readiness: what Orbit is allowed to claim

At start, after every workflow-catalog sync, every ten minutes, and after three
consecutive action failures, the bridge runs a real one-prompt round trip through your
agent and posts the result to `POST /api/v1/connections/readiness`:

```json
{
  "at": "2026-12-05T07:10:17.444Z",
  "checks": { "orbit_api": { "ok": true }, "agent_reply": { "ok": true } },
  "install": "service",
  "install_detail": {
    "supervisor": "systemd-user",
    "linger": true,
    "reboot_verified": false
  },
  "workflows": 6,
  "metrics_support": true,
  "cli_version": "0.2.0"
}
```

`metrics_support` is `true` only when the installed `orbit` CLI knows the metrics commands
(`orbit version --json` reports `supports_metrics`, or `orbit --version` is `>= 0.2.0`).
`false` with `cli_version: null` means no usable `orbit` CLI was found. Point
`ORBIT_CLI_BIN` at a specific binary to override the resolved `orbit`.

Orbit derives four separate claims from it, and never shows a green state from a process
being alive or an HTTP 200:

| Claim | Evidence |
|---|---|
| Bridge connected | the runner key authenticated within the last five minutes |
| Two-way communication | the agent answered the round-trip prompt |
| Orbit tools | a workflow count came from a successful catalog scan (`null` is unknown, never zero) |
| Durable install | `install: "service"` **and** the installer's verified detail: lingering for a user unit, and a real boot start for `reboot_verified` |

`reboot_verified` is `false` until a boot start has actually been observed. The bridge
records the boot identity it is running under (`/proc/sys/kernel/random/boot_id` on
Linux, `kern.boottime` on macOS) and compares it on the next start; a different identity
means the machine rebooted and the service came back. A unit file, an enabled unit and
lingering are installation facts and are never treated as proof of survival. A hand-run
`bridge.mjs --check` reads this evidence but never advances it: only a bridge start (the
service) can record a boot boundary. A managed service whose reboot survival has not been
observed is described as *installed; reboot not verified*, not as durable. A `nohup`
process reports `install: "manual"` and is never called durable. The observation starts
with the first run of this bridge: a reboot that happened before it recorded an identity
cannot be verified retroactively.

Run the same round trip without starting the poller:

```bash
node bridge.mjs --check
```

It writes `~/.cache/orbit-bridge/selfcheck.json`, prints the result, and posts it to Orbit.

## Response parsing

The adapters unwrap the runtime's transport before anything reaches Orbit. Supported
inputs include the OpenClaw exec envelope (`final`), the OpenClaw Gateway envelope
(`result.payloads[].text`), fenced or prefaced contracts, several JSON objects on one
stream, a diagnostic line before the answer, plain prose from Hermes, and ordinary prose
or Markdown carried inside a valid envelope. The complete input-to-output contract — the
ten supported input classes, ordering, and failure semantics — is
[`docs/response-contract.md`](docs/response-contract.md).

An empty response is a failed turn, not a successful blank answer. A runtime error
envelope (`ok:false` / `status:"error"` / an `error` object) fails even when its `final`
contains a readable error sentence, and that text is never posted. If the model's object
is malformed but its `reply` string is complete, the reply is recovered and the unreadable
machine fields are **not** half-applied; a Work turn says so when a plan was lost. If
nothing readable can be recovered, the turn fails with a neutral message. The raw output
is kept on the user's machine at `~/.cache/orbit-bridge/last-agent-output.txt` (mode 0600)
for diagnosis — never in the chat pane, and never in Orbit. Credential-shaped strings are
redacted before a reply is posted.

## What it does

1. `GET /api/v1/agent/actions` — find queued work for your workspace.
2. `POST /api/v1/agent/actions/:id/claim` — take a lease.
3. `GET /api/v1/work/:id` (Work only) — read the session: goal, genesis, plan and the
   conversation so far. The queue item says *what* to do; the session says *what has been
   said*, so a follow-up question is answered as a continuation instead of a fresh start.
   If this read fails, the prompt says so and the agent is told to ask rather than guess.
4. Run `ORBIT_AGENT_CMD` with the task; expect JSON. The action is marked `working` and
   its lease is renewed every 30 seconds, so a slow agent is not mistaken for an abandoned
   claim.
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

### Result delivery

The result POST is the only copy of a finished turn, so it is not left to a single attempt.
Every API request has a deadline that also covers the body read; a completed result is
retried in place (bounded attempts and wall-clock), reconciled against the action's own
state before a repeat, and spooled to disk if it still cannot be delivered. A later start
(or the poll loop) re-posts the spool. A result that was not delivered is a typed failure
(`result_delivery_deferred`) that names the transport code and the spool path — never a
silent success, never a generic product error, and never a reason to re-run the agent.
The spool is per-environment, so a staging bridge can never drain a production result.

The full contract is [`docs/result-delivery.md`](docs/result-delivery.md).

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

Each synced entry also carries the package's `version` (top-level `version:`, falling back to
`metadata.orbit.version`) and its `contentHash` — the canonical package hash the installer
verifies. The hash is what lets Orbit answer "is the workflow on this machine current?", so a
package that cannot be hashed is reported as unknown rather than assumed up to date.

The bridge reads the skill roots of the agent it drives:

- `$OPENCLAW_WORKSPACE/skills` (default `~/.openclaw/workspace/skills`)
- `$HERMES_HOME/skills` (default `~/.hermes/skills`)
- any extra directories in `ORBIT_SKILL_DIRS`, colon-separated

Check what it would publish without syncing anything:

```bash
node scripts/orbit-workflow-catalog.mjs
```

### Recurring workflows (native scheduling)

Enabling a workflow does not give Orbit a timer: Orbit asks the bridge to install
the skill and configure the runtime's own schedule (`openclaw cron`, `hermes cron`),
then reports what that runtime says — including when it cannot say anything.

```bash
node bin/orbit-workflow.mjs verify    --spec spec.json --runtime hermes
node bin/orbit-workflow.mjs reconcile --spec spec.json --repair
```

Identity is the installation marker, never a name, so unrelated schedules are never
touched; installs are idempotent and self-healing; next run, last status and
delivery outcome are the runtime's reports. The observation contract, the
status → evidence table, the DST rules and exactly what was verified (and what was
not) are in [docs/native-scheduling.md](docs/native-scheduling.md).

`skills/` ships the Orbit guidance skill (`orbit`) and three starter skills, each
declaring its own workflow in front matter:

| Skill | What it is |
| --- | --- |
| `orbit` | Orbit's agent guidance: routing, delivery contract, metrics and the Daily Report |
| `research-brief` | explore workflow — research a question into a brief |
| `document-review` | explore workflow — review a document against its stated purpose |
| `working-draft` | artifact workflow — draft and revise a working document |

Orbit no longer ships default proactive workflows. The four retired proactive workflow
packages are kept under `archived/skills/` for existing installs and history, outside the
shipped bundle and outside every catalog scan, so a fresh install never receives them. The
Daily Report and tracked metrics are built into Orbit and taught by the `orbit` skill; they
are not scheduled workflow packages.

When a workspace enables a catalog workflow, the bridge copies the bundled package out of
`skills/` into the agent's own skill root (`$HERMES_HOME/skills` or
`$OPENCLAW_WORKSPACE/skills`) and then configures that runtime's schedule. An existing
installed copy is never overwritten — a local edit belongs to the person who made it.

### The `orbit` guidance skill

`skills/orbit/` is the single canonical source of Orbit's agent guidance — versioned
(`version: 2.3.0` in its front matter) and shipped here, not served from Orbit. It teaches an
agent which Orbit surface an outcome belongs on (**Files**, **Inbox**, **Work**, **Artifacts**,
**Feed**, and the agent's own durable storage), default ordinary execution (no skill, no
Artifact), atomic yesable items and meaningful groupings, the structured delivery contract
(`--kind`, `--primary-ref`, `--items`), the sprint delivery convention (`00-START-HERE.md`, one
Inbox completion notice, never a report Artifact) and the Files retention model. Worked
delivery examples live in `skills/orbit/references/scenarios.md`.

The routing block in that file (between `<!-- orbit-routing:start -->` and
`<!-- orbit-routing:end -->`) is mirrored verbatim in `orbit --help`, `orbit-cli/README.md` and
core `docs/agent-routing.md`; the hosted parity script fails when a mirror drifts.

Onboarding writes an install marker (`.orbit-skill.json` in the agent's skills root, next to
the skill directory) recording the version and content hash it installed. That marker is what
lets an existing agent receive an update without rebuilding anything:

```bash
./upgrade.sh --guidance            # show installed vs shipped, refresh an unmodified copy
./upgrade.sh --guidance --yes      # also replace a locally edited copy
```

A copy whose hash matches the shipped one is current; a copy whose hash matches the marker or
a previous release listed in `skills/orbit-versions.json` is unmodified and gets refreshed; any
other hash is a local edit and is kept, with the version that is available printed. `./upgrade.sh`
runs the same refresh as part of an ordinary upgrade, and the bridge's workflow-catalog sync
prints one line when the installed copy differs from the checkout's. Manual fallback:

```bash
rm -rf "$DEST/orbit" && cp -r skills/orbit "$DEST/" && node scripts/orbit-guidance.mjs mark
```

To install any skill from the bundle yourself, copy it into your agent's skill directory,
never overwriting a skill you have edited:

```bash
for s in skills/*/; do n=$(basename "$s"); [ -e "$DEST/$n" ] || cp -r "$s" "$DEST/"; done
```

Each package is self-contained (SKILL.md plus `references/`, deterministic `scripts/` and
its own regression `tests/`). Its content hash is computed over the package tree, so a
fresh checkout can prove it received exactly the published bytes:

```bash
node -e "import('./lib/native-schedule.mjs').then(m=>console.log(m.inspectSkill('skills/research-brief').contentHash))"
```

## Durable files

The same poll loop also runs the durable-file tick: new uploads are downloaded,
sha256-verified, stored under the bridge's own durable directory
(`~/.local/state/orbit-bridge/<environment>/durable-files`) and attested, and evicted
files are restored from that local copy when Orbit asks for them. There is no LLM call,
no approval and no Work session on this path, and the agent needs no configuration.
See [`docs/durable-files.md`](docs/durable-files.md) for the layout, the periodic
reconciliation rules and the `orbit files durable` inspector.

## Upgrading an existing install

**The bridge does not auto-update.** Publishing a release changes GitHub; it does not
change any machine. An installed bridge receives a fix only when you update the checkout
and restart the service:

```bash
cd ~/orbit-bridge
./upgrade.sh
```

`upgrade.sh` reads the installed systemd unit (not a guess), fast-forwards only the
branch that unit runs, waits for an in-flight agent turn, reinstalls the same mode (user
or system), and proves the result:

- the new process reports the new commit and version in `~/.cache/orbit-bridge/status.json`;
- exactly one bridge process is running;
- the new process completed a **real** round trip (authenticated Orbit call + one agent
  prompt), not just "the service is active";
- the environment file, service user, working directory and unit mode are unchanged.

If verification fails it says which step failed and leaves a rollback target instead of
claiming success. It never starts a second supervisor, never force-updates, and never
pulls over local changes.

```bash
./upgrade.sh --check              # what is installed, what is available, is an action running
./upgrade.sh --rollback           # return to the build the last upgrade came from, and verify it
./upgrade.sh --ref origin/v0.3.0  # pin a release instead of the branch's upstream
./upgrade.sh --guidance           # refresh the installed `orbit` guidance skill only
```

`upgrade.sh` also refreshes the installed `orbit` guidance skill (see
[The `orbit` guidance skill](#the-orbit-guidance-skill)): an unmodified copy is replaced, a
locally edited copy is kept and reported. `--guidance` does only that, with no service restart.

The first hop needs one `git pull` to obtain `upgrade.sh` if your checkout predates it:

```bash
cd ~/orbit-bridge && git pull --ff-only && ./upgrade.sh
```

A pull alone does **not** upgrade a running bridge: it changes files on disk, but the
process keeps the old code in memory until it is restarted. That is exactly the gap
`upgrade.sh` closes, and why `--check` reports "running an older build than the checkout"
when it sees it.

See [`docs/upgrading.md`](docs/upgrading.md) for what is preserved, the in-flight action
rule, exit codes, and rollback limits.

## Security

- The runner key is workspace-scoped and cannot mint other keys.
- Run the bridge on a machine you control. It makes outbound HTTPS calls only — no inbound ports.
- Never commit the key. Keep it in an environment variable or a secret manager.

## Supported actions

The bridge handles every action kind Orbit queues. Agent actions ask your agent for one
JSON object through `ORBIT_AGENT_CMD`; native workflow actions are carried out by the
bridge itself against the runtime's own scheduler.

### Agent actions

| Action | What the agent is asked for | What the bridge does |
|---|---|---|
| `work.plan` | `{reply, plan:{goal,rationale,steps}, state:"awaiting_direction"}` | posts the plan to `/work/:id/agent-result` |
| `work.explore` | `{reply, plan?}` — the same Work JSON contract (a plan when there is one; `state:"awaiting_feedback"` when waiting on the person) | posts the turn to `/work/:id/agent-result` |
| `work.execute` | `{reply, result:{summary,verified,links,remaining}, state:"completed"}` | posts the result |
| `artifact.feedback` | `{reply, markdown, dispositions[]}` | creates a revision, completes the action |
| `artifact.workflow` | revision or `{reply, review:{summary,findings[]}}` for review workflows | creates a revision or posts a review |
| `artifact.masthead` | `{reply, asset:{filename,mime,dataBase64}}` | uploads the image and marks it active |
| `artifact.publish` | `{reply, publication:{url,status:"published"}}` | records the publication — **requires `ORBIT_PUBLISH_ENABLED=1`** |
| `inbox.decision` | `{reply}` | carries out the approved inbox action and reports |
| `metrics.setup` | `{reply, state:"completed"\|"needs_input"\|"failed"}` | completes the action with the two-sentence reply, or reports `needs_input` with the one access step; a declared failure is reported as failed (retryable only with `continue:true`) |

Notes:

- `metrics.setup` is the only metric-related action kind. The prompt carries the same six steps
  the Orbit setup instruction renders, the existing tracked groups, the minimum `orbit` CLI
  version (`0.2.0`) and the Orbit base URL; it never contains a credential or credential path.
  The bridge itself writes no measurement or observation — the agent does, through
  `orbit metrics measure` / `orbit metrics observe` — so a reply without an observation leaves
  the group `Setting up` on the server.
- Readiness carries `cli_version` (from `orbit --version`) and `metrics_support` (`true` only
  when `orbit version --json` reports `supports_metrics` or the version is `>= 0.2.0`) so Orbit
  can ask a person whose paired agent predates tracking to re-pair. Set `ORBIT_CLI_BIN` to
  probe a specific binary.
- When a source needs a sign-in or key, the agent reports the one access step (`needs_input`)
  and records the affected metrics as needing access; the group then reads `Needs access` until a
  real reading arrives. No credential is ever stored in Orbit or sent in a message. The report
  itself is assembled by Orbit from the stored measurements and appears in Feed and under Daily
  report; an agent may publish the day's narrative with `orbit report publish`.
- Claims are fenced and completions are idempotent, so restarting the bridge cannot double-execute an action.
- Publishing is disabled by default. It only runs when the operator sets `ORBIT_PUBLISH_ENABLED=1` **and** the action carries `options.confirm = true`.
- Artifact writes require a runner key with `artifacts:write`. A runner key scoped only to `agent:run` can read the queue and complete Work sessions but cannot create revisions.
- The bridge never invents results: if your agent fails, the error is reported back to Orbit and the action can be retried.

### Native workflow actions

`workflow.*` actions never invoke the agent. The bridge translates each one into an
idempotent operation on the runtime's own scheduler (`openclaw cron` or `hermes cron`),
reports the scheduler's observed state back to Orbit
(`POST /api/v1/workflow-installations/:id/verify`), which is what makes a workflow
active, and completes the action with what the runtime said. The observation contract
is [`docs/native-scheduling.md`](docs/native-scheduling.md).

| Action | What the bridge does |
|---|---|
| `workflow.install` | installs the bundled skill when missing and creates or updates the runtime's native schedule |
| `workflow.adopt` | registers the person's existing native job by id and fingerprint, changing nothing about it |
| `workflow.update` | edits the installed native schedule in place to match the updated desired configuration |
| `workflow.reconcile` | runs the same ensure path to repair drift from the desired configuration |
| `workflow.pause` / `workflow.resume` | disables or enables the native job |
| `workflow.remove` | removes the native schedule this workflow installed (an adopted job is only unregistered) |
| `workflow.unregister` | removes the Orbit registration and leaves the person's own job running |
| `workflow.run` | triggers one run of the native job now |
