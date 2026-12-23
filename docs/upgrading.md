# Upgrading an Orbit bridge

Publishing a release does not upgrade anyone. The bridge is a git checkout plus a
systemd unit on the user's machine; Orbit cannot push to it. A fix reaches an existing
install only when the checkout is updated **and** the service is restarted onto the new
files.

## The command

```bash
cd ~/orbit-bridge
./upgrade.sh
```

If the checkout predates `upgrade.sh`, fetch it once:

```bash
cd ~/orbit-bridge && git pull --ff-only && ./upgrade.sh
```

`git pull` alone updates files but leaves the running process on the old in-memory code.
That is the gap `upgrade.sh` closes.

Other forms:

```bash
./upgrade.sh --check                 # report only; no files or services changed
./upgrade.sh --ref origin/v0.3.0     # pin a branch/commit instead of the upstream
./upgrade.sh --rollback              # return to the previous build, reinstall, verify
./upgrade.sh --wait 600              # wait longer for an in-flight action (default 300s)
./upgrade.sh --timeout 600           # wait longer for the startup round trip (default 300s)
./upgrade.sh --service orbit-bridge  # non-default unit name
./upgrade.sh --guidance              # refresh the installed `orbit` guidance skill only
```

Do not put this on a timer. There are no silent unattended upgrades: an operator runs
it, sees what changed, and gets a verified result.

`--guidance` is the one exception that needs no service preflight: the agent guidance is a
file the agent reads, so refreshing it starts no service, touches no credentials and needs no
unit. An ordinary upgrade runs the same refresh after it fast-forwards the checkout. An
unmodified copy is replaced; a locally edited copy is kept and reported (use `--yes` in a
terminal to replace it after seeing the file diff). See the README's "The `orbit` guidance
skill" section.

## What it does

1. **Reads the installed unit.** The service name, mode (`--user` or `--system`), working
   directory, environment file and `User=` come from the unit file, not from flags. If
   the unit does not run this checkout, it refuses instead of upgrading the wrong clone.
2. **Refuses unsafe state.** Dirty tracked files, a detached HEAD, no upstream, a
   divergent branch, two units for one service name, or an environment file missing
   `ORBIT_BASE` / the runner key / `ORBIT_AGENT_CMD` stop it before anything changes.
3. **Fetches and fast-forwards only.** No merge commits, no rebase, no force. If the
   target is not a descendant of the checkout, it refuses. A pinned `--ref` can be a
   branch, `origin/<branch>`, or a commit.
4. **Waits for an in-flight action.** The bridge marks an action `working` before it
   invokes the agent. If the process is killed mid-turn, Orbit records the step as
   *"Orbit lost contact with the agent after this step started; the outcome is unknown"*.
   So the upgrader reads `~/.cache/orbit-bridge/status.json`, waits while `state` is
   `busy` for the running pid, and if the turn outlasts `--wait` it exits 3 **without
   pulling or restarting**. The bridge itself also finishes the current turn on SIGTERM
   before exiting, as a second line of defence.
5. **Reinstalls the same service.** It calls the existing `install-service.sh` with the
   mode the unit already uses. The environment file is snapshotted (key → hash) and every
   original key must still have the same value afterwards; values are never printed. The
   unit's `WorkingDirectory`, `EnvironmentFile`, `User` and `WantedBy` must be unchanged.
6. **Verifies the build that is actually running.**
   - the new process's `status.json` names the new commit and `package.json` version;
   - systemd reports `active`/`enabled` with a new `MainPID`;
   - exactly one process matches `<checkout>/bridge.mjs`;
   - the new process's `selfcheck.json` contains a successful **real round trip** (an
     authenticated Orbit API call plus one agent prompt, from that pid and after the
     restart). `systemctl is-active` alone is never accepted.
7. **Records the result.** `~/.cache/orbit-bridge/upgrade-state.json` stores the verified
   from/to commits and versions. `--rollback` uses it.

If anything after the restart fails, the script exits non-zero, names the failed check,
and prints the exact rollback target. It does not report success for a build it could not
verify.

## Preserved by design

| Item | How it is preserved |
|---|---|
| Runner key and other env values | env file is never rewritten by the upgrader; the installer only adds install-metadata keys. Every existing key is hash-compared before/after. |
| Workspace / base URL / worker name | same environment file, same values. |
| Agent selection | `ORBIT_AGENT_CMD` and adapter choices are untouched; the installer only appends a resolved binary path if it was missing. |
| Service configuration | same unit file path, mode, `User=`, `WantedBy=`, `WorkingDirectory=`, `EnvironmentFile=`. |
| One process | one unit is required and locked; a second manual bridge exits on the per-workspace lock; installation refuses to create the other unit kind without `--take-over`. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | upgraded and verified, already current and verified, or rollback verified |
| 1 | refused before changing anything (dirty/diverged checkout, missing unit, wrong checkout, bad config) |
| 2 | usage error |
| 3 | an agent action was still in flight; nothing was changed or restarted |
| 4 | the upgrade ran but verification failed; rollback is available |

## Rollback

```bash
./upgrade.sh --rollback
```

It resets the checkout to the commit recorded by the last upgrade, reinstalls the service
with a preserved copy of the installer, and runs the same verification. The preserved
installer matters: the previous release's own `install-service.sh` may predate
`--user`/`--system`, and must not be used to install the service during the rollback.

Limits worth knowing:

- Rolling back to a release that predates `upgrade.sh` also removes `upgrade.sh` from the
  checkout (the file did not exist at that commit). Re-fetch it or `git pull` to upgrade
  forward again.
- Rollback is one step: the recorded *from* commit of the last upgrade. A second
  `--rollback` refuses after a completed rollback.
- A rollback moves the local branch backwards. A later `./upgrade.sh` fast-forwards it to
  the upstream again; nothing is force-pushed.

## Files

| File | Owner | Purpose |
|---|---|---|
| `~/.cache/orbit-bridge/status.json` | bridge | pid, version, commit, `state` (`starting`/`idle`/`busy`/`stopping`/`stopped`), current action. Never contains the runner key. |
| `~/.cache/orbit-bridge/selfcheck.json` | bridge | last real round trip: checks, `ok`, `at`, pid, version, commit. |
| `~/.cache/orbit-bridge/upgrade-state.json` | `upgrade.sh` | last verified upgrade, from/to commits and versions, mode. |
| `~/.config/orbit-bridge.env` | operator | credentials and configuration. Never printed, never rewritten by the upgrader. |

`XDG_CACHE_HOME` is honoured; if the service sets it, the upgrader reads it from the
environment file and uses the same directory.

## Fresh install vs upgrade

A fresh install is `./install-service.sh [--user|--system]`. It now also waits for the
startup round trip and exits non-zero if it fails, so "installed" means "installed and
answering". The first upgrade of an old install (one that predates `status.json`) is
recognised: the script reports that the running build is unknown, restarts it, and then
verifies the new build. From then on every run is version-precise.

## Verification performed for this change

`tests/upgrade-e2e.sh` installs the older public release (`c9caa50`) as a real systemd
user unit, simulates the documented first hop (`git pull --ff-only`), runs the upgrade
against a local HTTP Orbit stub and a local agent stub, and asserts: the real 0.2.1 → 0.3.0
transition, a changed `MainPID`, the status file's commit/version/pid, a successful
round trip from the new pid, one process, preserved token/permissions/unit fields, a
no-op repeat that does not restart, `--check` truthfulness, refusal (exit 3) while an
action is in flight, and a verified rollback to the old release.
