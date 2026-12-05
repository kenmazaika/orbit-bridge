# Clean-room runtime isolation

A disposable working directory is not isolation. The runtime resolves its agent
state from `HOME`, `HERMES_HOME`, `OPENCLAW_STATE_DIR`, `XDG_*` and the CLI's own
config path. A test harness that creates a temp `HOME` but inherits the operator's
`HERMES_HOME` still reads and writes the live session store.

That exact failure happened: an evaluator harness spawned the real `hermes` CLI
with the operator's `HERMES_HOME` inherited from its shell and wrote eight test
sessions into the live store. This module makes that failure a refusal before the
agent binary is ever spawned.

## What preflight checks

Every path below is resolved the way the runtime resolves it, then compared by
real path (symlinks included) against the operator's real locations. The operator
home comes from the passwd entry (`os.userInfo().homedir`), never from `$HOME`,
so replacing `HOME` cannot hide the live store.

| Runtime state | Resolves from | Personal location it must not reach |
| --- | --- | --- |
| Home | `HOME` | the operator's own home |
| Hermes home | `HERMES_HOME` or `$HOME/.hermes` | `~/.hermes` (cache excluded) |
| Hermes sessions / DBs | `~/.hermes/sessions`, `state.db`, `memory_store.db`, `profiles` | the live transcript and memory |
| Hermes config / keys | `~/.hermes/config.yaml`, `~/.hermes/.env` | the live config and provider keys |
| OpenClaw | `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH` or `$HOME/.openclaw` | `~/.openclaw` and its SQLite databases |
| Agent workspace | `ORBIT_HERMES_WORKSPACE` / `ORBIT_OPENCLAW_WORKSPACE` or the runtime default | the operator's real workspace |
| `orbit` CLI | `ORBIT_CONFIG` or `$HOME/.config/orbit/config.json` | the operator's CLI login |
| Bridge credentials | `ORBIT_BRIDGE_ENV`, `ORBIT_ARTIFACT_BRIDGE_TOKEN`, `ORBIT_TOKEN` | `~/.config/orbit-bridge*.env` and the operator's tokens (compared by hash, never printed) |
| Endpoint | `ORBIT_BASE` / `ORBIT_URL` | production, unless the run explicitly declares a disclosed final-acceptance run |
| Working directory | `process.cwd()` | any live session/memory/credentials tree |
| Test identity | `ORBIT_TEST_ACCOUNT` | required; must not be the operator identity |

## Use it

A clean-room run declares a disposable root and builds its environment with
`cleanRoomEnv()`. Provider keys are the only thing inherited from the operator,
and only through an explicit allowlist (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`, `XAI_API_KEY`, and similar). Runtime state is never inherited.

```js
import { cleanRoomEnv, assertCleanRoom } from './lib/clean-room.mjs';

const env = cleanRoomEnv({
  root: '/tmp/orbit-clean-1234',
  identity: 'ken+test-1234@example.invalid',
  env: process.env,
});
// Builds HOME, HERMES_HOME, XDG_*, OPENCLAW_STATE_DIR/CONFIG_PATH,
// ORBIT_CONFIG and ORBIT_AGENT_ENV_FILE under the root, and drops every
// inherited runtime-state variable. Create the root's `home/` and `tmp/` first.
assertCleanRoom(env, { root: '/tmp/orbit-clean-1234', cwd: process.cwd() });

// Only now launch an agent / bridge.
```

From a shell, before launching anything:

```bash
node bin/orbit-clean-room.mjs preflight \
  --root /tmp/orbit-clean-1234 \
  --identity ken+test-1234@example.invalid
# exit 0  = isolated
# exit 78 = refused, with the path and the personal location it resolved into
```

`node bin/orbit-clean-room.mjs describe --root ...` prints the resolved runtime
tree without judging it, which is useful when a run is refused and you need to see
which variable named the offending path.

### Harness checklist

1. Create a disposable root outside the operator's state trees (prefer `/tmp` or a
   mounted volume; a root under `~/.hermes` resolves into the live home).
2. Build the child environment with `cleanRoomEnv()`, or at minimum set every
   runtime-state variable under the root and drop the inherited ones.
3. Run `bin/orbit-clean-room.mjs preflight` (or `assertCleanRoom`) before the first
   agent, bridge, VM or browser launch. Never "check afterwards".
4. Pass provider credentials narrowly (`DEEPSEEK_API_KEY` and friends). Never pass
   `HERMES_HOME`, `OPENCLAW_STATE_DIR`, `XDG_*`, `ORBIT_CONFIG`, `ORBIT_TOKEN` or a
   personal bridge env file into the room.
5. Declare a unique `ORBIT_TEST_ACCOUNT`. For a final-acceptance run against
   production, also set `ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION=1` and disclose it.
6. Delete the root when the run is over.

## Enforcement in this repository

- `agent-hermes.mjs` and `agent-openclaw.mjs` run the preflight at startup and
  exit `78` before spawning the agent if the run is clean-room-like but not
  isolated.
- `bridge.mjs` runs the same guard before acquiring its lock, polling, or running
  `--check`. `--version` remains available as a diagnostic.
- A process whose `HOME` differs from the operator's real home is treated as an
  isolated run even without the marker. Refusing is the only safe answer: the
  caller replaced the home, so the child's runtime state can no longer be proven
  to be the caller's own.
- `tests/clean-room-isolation.test.mjs` is the permanent regression: it reproduces
  the incident, proves the refusal happens before the agent binary is invoked,
  and covers Hermes, OpenClaw, session databases, CLI config, bridge credentials,
  endpoints, workspaces and identity.

## Provider credentials

`cleanRoomEnv()` copies only the keys in `PROVIDER_KEY_ALLOWLIST`. If a provider is
missing, add its key name to that list — never pass the whole environment. A
credential that authenticates a model does not need access to the operator's
memory, sessions or CLI login; that separation is the point.
