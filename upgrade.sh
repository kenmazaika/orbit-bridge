#!/usr/bin/env bash
# Upgrade an installed Orbit bridge, then prove the new build is what is running.
#
# What it does, in order:
#   1. reads the *installed* systemd unit (not a guess) to learn the service mode,
#      the checkout it runs, and its environment file;
#   2. refuses if the checkout has local changes, has diverged, or if two units
#      (user + system) would race for the same bridge lock;
#   3. fast-forwards the checkout only (-ff; never merge commits, never force);
#   4. waits until no agent turn is in flight — restarting mid-turn makes Orbit
#      record the step as "outcome unknown";
#   5. reinstalls the same service, preserving the environment file, mode and user;
#   6. verifies the running process loaded the new commit/version, that exactly one
#      bridge process exists, and that the new process completed a REAL round trip
#      (authenticated Orbit call + one agent prompt);
#   7. reports failure accurately and leaves a rollback target on disk.
#
# It does not: auto-update on a timer, touch credentials, invent a result, or claim
# success from `systemctl is-active`.
#
# Exit codes:
#   0  upgraded and verified, or already current and verified
#   1  refused before changing anything (dirty/diverged checkout, missing unit, etc.)
#   2  usage error
#   3  an agent action was still running; nothing was restarted
#   4  the upgrade ran but verification failed (rollback is available)
set -euo pipefail

ORIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The upgrade pulls new code, which replaces this file. Re-exec from a copy outside
# the checkout so bash never reads a half-replaced script.
if [ "${ORBIT_BRIDGE_UPGRADE_REEXEC:-0}" != "1" ]; then
  case "${1:-}" in
    -h|--help) : ;;
    *)
      SELF_TMP="$(mktemp "${TMPDIR:-/tmp}/orbit-bridge-upgrade.XXXXXX")"
      cp "${BASH_SOURCE[0]}" "$SELF_TMP"
      chmod 0700 "$SELF_TMP"
      ORBIT_BRIDGE_UPGRADE_REEXEC=1
      ORBIT_BRIDGE_UPGRADE_DIR="$ORIG_DIR"
      ORBIT_BRIDGE_UPGRADE_SELF="$SELF_TMP"
      export ORBIT_BRIDGE_UPGRADE_REEXEC ORBIT_BRIDGE_UPGRADE_DIR ORBIT_BRIDGE_UPGRADE_SELF
      exec bash "$SELF_TMP" "$@"
      ;;
  esac
fi

if [ "${ORBIT_BRIDGE_UPGRADE_REEXEC:-0}" = "1" ]; then
  trap 'rm -f "${ORBIT_BRIDGE_UPGRADE_SELF:-}"' EXIT
fi

DIR="${ORBIT_BRIDGE_UPGRADE_DIR:-$ORIG_DIR}"
SERVICE="${ORBIT_BRIDGE_SERVICE:-orbit-bridge}"
REF="${ORBIT_BRIDGE_UPGRADE_REF:-}"
CHECK=0
ROLLBACK=0
GUIDANCE=0
GUIDANCE_YES=0
WAIT_SECONDS="${ORBIT_BRIDGE_UPGRADE_WAIT:-300}"
VERIFY_TIMEOUT="${ORBIT_BRIDGE_VERIFY_TIMEOUT:-300}"
ENV_FILE="${ORBIT_BRIDGE_ENV:-}"

usage() {
  cat <<'EOF'
Usage: ./upgrade.sh [--check] [--ref <branch|commit>] [--rollback]
                    [--wait <seconds>] [--timeout <seconds>]
                    [--service <name>] [--env <file>]
                    [--guidance] [--yes]

  (no flags)   Fetch the tracked branch, fast-forward, restart the installed
               service in the mode it already uses, and verify the new build with
               a real agent round trip. Safe to run when already current.

  --check      Report installed/running/target versions and whether an update is
               available, an action is in flight, or the config is unsafe. Fetches
               remote refs but changes no files, restarts nothing.

  --ref REF    Upgrade to this remote ref instead of the current branch's upstream.
               Use a branch name, origin/<branch>, or a full commit id.

  --rollback   Return to the commit the last attempted upgrade came from, reinstall,
               and verify it. Refuses if no upgrade state is recorded.

  --guidance   Refresh the installed Orbit agent guidance (the `orbit` skill) only:
               shows the installed and shipped versions, replaces an unmodified copy,
               and keeps a locally edited copy unless you confirm. Changes no service.

  --yes        With --guidance: replace even a locally edited copy without asking.

  --wait N     Seconds to wait for an in-flight agent turn to finish (default 300).

  --timeout N  Seconds to wait for the startup round trip after restart (default 300).

  --service N  systemd service name (default orbit-bridge; also ORBIT_BRIDGE_SERVICE).

  --env FILE   Environment file (default: the unit's EnvironmentFile, else
               ~/.config/orbit-bridge.env).

Exit codes: 0 verified, 1 refused before changes, 2 usage, 3 action still running,
4 verification failed after restart (rollback available).
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK=1 ;;
    --rollback) ROLLBACK=1 ;;
    --guidance) GUIDANCE=1 ;;
    --yes) GUIDANCE_YES=1 ;;
    --ref) shift; [ $# -gt 0 ] || { usage >&2; exit 2; }; REF="$1" ;;
    --ref=*) REF="${1#--ref=}" ;;
    --wait) shift; [ $# -gt 0 ] || { usage >&2; exit 2; }; WAIT_SECONDS="$1" ;;
    --timeout) shift; [ $# -gt 0 ] || { usage >&2; exit 2; }; VERIFY_TIMEOUT="$1" ;;
    --service) shift; [ $# -gt 0 ] || { usage >&2; exit 2; }; SERVICE="$1" ;;
    --env) shift; [ $# -gt 0 ] || { usage >&2; exit 2; }; ENV_FILE="$1" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1 (use --help)" >&2; exit 2 ;;
  esac
  shift
done

case "$WAIT_SECONDS" in ''|*[!0-9]*) echo "--wait must be a number of seconds" >&2; exit 2 ;; esac
case "$VERIFY_TIMEOUT" in ''|*[!0-9]*) echo "--timeout must be a number of seconds" >&2; exit 2 ;; esac

# ---- guidance-only mode --------------------------------------------------------
# The agent guidance is a file the agent reads, not a service: refreshing it needs no
# systemd unit, no credentials and no restart, so --guidance runs before any of that
# preflight. It is also what the person runs when the bridge reports its guidance is
# older than the checkout.
if [ "$GUIDANCE" = "1" ]; then
  NODE_G="$(command -v node 2>/dev/null || true)"
  if [ -z "$NODE_G" ]; then
    for cand in "$HOME/.local/bin/node" "$HOME/.npm-global/bin/node" /usr/local/bin/node /usr/bin/node \
        "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.hermes/tools/node*/bin/node; do
      [ -x "$cand" ] && { NODE_G="$cand"; break; }
    done
  fi
  [ -n "$NODE_G" ] || { echo "node not found; cannot refresh the Orbit guidance" >&2; exit 1; }
  [ -f "$DIR/scripts/orbit-guidance.mjs" ] || { echo "$DIR predates the guidance refresh; run ./upgrade.sh first" >&2; exit 1; }
  if [ "$GUIDANCE_YES" = "1" ]; then
    exec "$NODE_G" "$DIR/scripts/orbit-guidance.mjs" refresh --guidance --yes
  fi
  exec "$NODE_G" "$DIR/scripts/orbit-guidance.mjs" refresh --guidance
fi

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { local code="$1"; shift; printf '\nFAILED: %s\n' "$*" >&2; exit "$code"; }

step() { printf '\n== %s\n' "$*"; }

# ---------------------------------------------------------------- preflight ---
cd "$DIR"

# Keep this build's installer outside the checkout. A rollback may land on a release
# whose own install-service.sh predates --user/--system; that file must not install
# the service during the rollback.
TOOLS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/orbit-bridge-installer.XXXXXX")"
cp "$DIR/install-service.sh" "$TOOLS_DIR/install-service.sh" 2>/dev/null || true
chmod +x "$TOOLS_DIR/install-service.sh" 2>/dev/null || true
trap 'rm -rf "${TOOLS_DIR:-}"; rm -f "${ORBIT_BRIDGE_UPGRADE_SELF:-}"' EXIT

[ -d "$DIR/.git" ] || die 1 "$DIR is not a git checkout. This upgrader updates an existing install; run ./install-service.sh in a git clone."
command -v git >/dev/null 2>&1 || die 1 "git is required to upgrade"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die 1 "$DIR is not a git work tree"

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
[ -n "$BRANCH" ] && [ "$BRANCH" != "HEAD" ] || die 1 "the checkout is detached from a branch; run 'git checkout master' (or the branch you installed) and retry"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  say "modified tracked files:" >&2
  git status --short --untracked-files=no >&2
  die 1 "the checkout has local changes; refusing to pull over them. Commit/stash them, then retry."
fi
[ -w "$DIR/.git" ] || die 1 "$DIR is not writable by $(id -un). Run the upgrade as the user who owns the checkout."

# ---- the installed unit is the source of truth ------------------------------
SYSTEM_UNIT="/etc/systemd/system/${SERVICE}.service"
USER_UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${SERVICE}.service"
HAS_SYSTEM=0; [ -f "$SYSTEM_UNIT" ] && HAS_SYSTEM=1
HAS_USER=0;   [ -f "$USER_UNIT" ]   && HAS_USER=1

if [ "$HAS_SYSTEM" = "1" ] && [ "$HAS_USER" = "1" ]; then
  die 1 "two units are installed for ${SERVICE}: $SYSTEM_UNIT and $USER_UNIT. One bridge, one supervisor: remove or disable one (or run ./install-service.sh --take-over) before upgrading."
fi
if [ "$HAS_SYSTEM" = "0" ] && [ "$HAS_USER" = "0" ]; then
  die 1 "no ${SERVICE}.service is installed here. Run ./install-service.sh first; this command upgrades an existing service."
fi

if [ "$HAS_SYSTEM" = "1" ]; then
  MODE=system
  UNIT_FILE="$SYSTEM_UNIT"
  SYSTEMCTL=(sudo systemctl)
  if [ "$(id -u)" != "0" ] && ! sudo -n true 2>/dev/null; then
    die 1 "the installed service is a system unit and needs sudo. Run 'sudo -v' first (to cache credentials), then retry."
  fi
else
  MODE=user
  UNIT_FILE="$USER_UNIT"
  SYSTEMCTL=(systemctl --user)
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  "${SYSTEMCTL[@]}" show-environment >/dev/null 2>&1 \
    || die 1 "no per-user systemd manager is reachable. Export XDG_RUNTIME_DIR=/run/user/$(id -u) and DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus, then retry."
fi

unit_get() {
  local key="$1"
  if [ -r "$UNIT_FILE" ]; then
    sed -n "s/^${key}=//p" "$UNIT_FILE" | head -1
  else
    "${SYSTEMCTL[@]}" cat "$SERVICE" 2>/dev/null | sed -n "s/^${key}=//p" | head -1
  fi
}
# systemd expands %h/%u in WorkingDirectory and EnvironmentFile. Read the property
# systemd actually uses, not the raw unit text, or a perfectly valid existing unit
# (the hosted one uses %h) looks like it points somewhere else.
show_prop() { "${SYSTEMCTL[@]}" show -p "$1" --value "$SERVICE" 2>/dev/null || true; }

WORKDIR="$(show_prop WorkingDirectory)"
[ -n "$WORKDIR" ] || WORKDIR="$(unit_get WorkingDirectory)"
ENV_FROM_UNIT="$(show_prop EnvironmentFiles | head -1 | sed 's/ (.*$//' | sed 's/^-//')"
[ -n "$ENV_FROM_UNIT" ] || ENV_FROM_UNIT="$(unit_get EnvironmentFile | sed 's/^-//')"
UNIT_USER="$(show_prop User)"
WANTED_BY="$(unit_get WantedBy)"
EXEC_START="$(unit_get ExecStart)"
EXEC_START_EXPANDED="${EXEC_START//%h/$HOME}"

[ -n "$WORKDIR" ] || WORKDIR="$DIR"
if [ "$(realpath "$WORKDIR" 2>/dev/null || echo "$WORKDIR")" != "$(realpath "$DIR")" ]; then
  die 1 "the installed service runs $WORKDIR, not this checkout ($DIR). Upgrade the checkout the service actually runs, or reinstall from here with ./install-service.sh --$MODE --take-over."
fi
case "$EXEC_START_EXPANDED" in
  *"$DIR/bridge.mjs"*) ;;
  *) die 1 "the unit's ExecStart is '${EXEC_START:-<empty>}', which does not run $DIR/bridge.mjs. This upgrader only updates a public bridge checkout; the service is a different build (for example the hosted fork), and upgrading this directory would not update it." ;;
esac

if [ -n "$ENV_FILE" ]; then
  if [ -n "$ENV_FROM_UNIT" ] && [ "$(realpath "$ENV_FILE" 2>/dev/null || echo "$ENV_FILE")" != "$(realpath "$ENV_FROM_UNIT" 2>/dev/null || echo "$ENV_FROM_UNIT")" ]; then
    die 1 "--env $ENV_FILE does not match the unit's EnvironmentFile ($ENV_FROM_UNIT). Refusing to upgrade a service with a different config than the one you named."
  fi
else
  ENV_FILE="${ENV_FROM_UNIT:-$HOME/.config/orbit-bridge.env}"
fi
[ -f "$ENV_FILE" ] || die 1 "missing environment file: $ENV_FILE (the unit expects it)"
[ -r "$ENV_FILE" ] || die 1 "cannot read $ENV_FILE"

env_get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed "s/^'//; s/'\$//"; }
for key in ORBIT_BASE ORBIT_ARTIFACT_BRIDGE_TOKEN ORBIT_AGENT_CMD; do
  [ -n "$(env_get "$key")" ] || die 1 "the environment file is missing $key; the bridge cannot start. Nothing was changed."
done
PERMS="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '')"
case "$PERMS" in 600|400|'' ) ;; *) warn "$ENV_FILE mode is $PERMS; it holds a runner key. chmod 600 is recommended." ;; esac

# ---- node from the unit, so we verify with the same runtime the service uses ---
read -r UNIT_NODE _ <<< "$EXEC_START"
find_node() {
  local cand
  command -v node 2>/dev/null && return 0
  for cand in "$HOME/.local/bin/node" "$HOME/.npm-global/bin/node" /usr/local/bin/node /usr/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.hermes/tools/node*/bin/node; do
    [ -x "$cand" ] && { echo "$cand"; return 0; }
  done
  return 1
}
NODE_BIN="$UNIT_NODE"
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || NODE_BIN="$(find_node || true)"
[ -n "$NODE_BIN" ] || die 1 "node not found (checked the unit's ExecStart and the usual install locations)"
case "$EXEC_START" in
  *"$DIR/bridge.mjs"*) ;;
  *) warn "the unit's ExecStart does not name $DIR/bridge.mjs; the running program may not be this checkout" ;;
esac

# ---- paths the bridge itself uses ------------------------------------------
case "$(env_get XDG_CACHE_HOME)" in
  /*) CACHE_BASE="$(env_get XDG_CACHE_HOME)" ;;
  *)  CACHE_BASE="$HOME/.cache" ;;
esac
CACHE_DIR="$CACHE_BASE/orbit-bridge"
STATUS="$CACHE_DIR/status.json"
SELFCHECK="$CACHE_DIR/selfcheck.json"
STATE="$CACHE_DIR/upgrade-state.json"

json_get() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = process.argv[2].split(".").reduce((o, k) => (o == null ? o : o[k]), j);
      if (v == null) process.stdout.write("");
      else if (typeof v === "object") process.stdout.write(JSON.stringify(v));
      else process.stdout.write(String(v));
    } catch {}
  ' "$1" "$2"
}
json_epoch() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = process.argv[2].split(".").reduce((o, k) => (o == null ? o : o[k]), j);
      const t = Date.parse(String(v || ""));
      if (Number.isFinite(t)) process.stdout.write(String(Math.floor(t / 1000)));
    } catch {}
  ' "$1" "$2"
}
package_version() {
  "$NODE_BIN" -e 'const fs=require("fs");try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version||""))}catch{}' "$1"
}
version_at_commit() {
  "$NODE_BIN" -e '
    const cp = require("child_process");
    try {
      const src = cp.execFileSync("git", ["show", process.argv[1] + ":package.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      process.stdout.write(String(JSON.parse(src).version || ""));
    } catch {}
  ' "$1"
}

say "Orbit bridge upgrade"
say "  checkout    $DIR (branch $BRANCH)"
say "  service     $SERVICE ($MODE unit)"
say "  config      $ENV_FILE"
say "  runtime     $NODE_BIN"
[ "$MODE" = "system" ] && say "  service user ${UNIT_USER:-<unset>}"

# ---- current state ----------------------------------------------------------
PRE_ACTIVE="$("${SYSTEMCTL[@]}" is-active "$SERVICE" 2>/dev/null || true)"
PRE_PID="$("${SYSTEMCTL[@]}" show -p MainPID --value "$SERVICE" 2>/dev/null || true)"
PRE_PID="${PRE_PID:-0}"
PRE_STATUS_PID="$(json_get "$STATUS" pid)"
PRE_STATE="$(json_get "$STATUS" state)"
PRE_COMMIT="$(json_get "$STATUS" commit)"
PRE_VERSION="$(json_get "$STATUS" version)"
if [ -n "$PRE_PID" ] && [ "$PRE_PID" != "0" ] && [ "$PRE_STATUS_PID" != "$PRE_PID" ]; then
  PRE_COMMIT=""
  PRE_VERSION=""
  warn "no runtime status from the running process; this install predates status reporting (its build is unknown until restart)"
fi
HEAD_BEFORE="$(git rev-parse HEAD)"
VERSION_BEFORE="$(package_version "$DIR/package.json")"

# The service can be running code older than the checkout: the documented first hop
# is `git pull --ff-only`, which changes files but not the running process. Compare
# the process start with bridge.mjs's mtime. When the files are newer, the running
# build is older, and the reflog's previous HEAD is the best rollback/reporting point
# (the checkout alone cannot name the process it has not restarted).
RUNNING_COMMIT_BEFORE="$PRE_COMMIT"
RUNNING_VERSION_BEFORE="$PRE_VERSION"
FILES_NEWER_THAN_PROCESS=0
if [ "$PRE_PID" != "0" ]; then
  PROC_START_STR="$(ps -o lstart= -p "$PRE_PID" 2>/dev/null || true)"
  PROC_START_EPOCH="$(date -d "$PROC_START_STR" +%s 2>/dev/null || echo 0)"
  BRIDGE_MTIME="$(stat -c %Y "$DIR/bridge.mjs" 2>/dev/null || echo 0)"
  if [ "${PROC_START_EPOCH:-0}" -gt 0 ] && [ "${BRIDGE_MTIME:-0}" -ge "$PROC_START_EPOCH" ]; then
    FILES_NEWER_THAN_PROCESS=1
  fi
fi
if [ -z "$RUNNING_COMMIT_BEFORE" ]; then
  if [ "$FILES_NEWER_THAN_PROCESS" = "1" ]; then
    PREVIOUS_COMMIT="$(git rev-parse 'HEAD@{1}' 2>/dev/null || true)"
    if [ -n "$PREVIOUS_COMMIT" ] && git cat-file -e "$PREVIOUS_COMMIT^{commit}" 2>/dev/null; then
      RUNNING_COMMIT_BEFORE="$PREVIOUS_COMMIT"
      RUNNING_VERSION_BEFORE="$(version_at_commit "$PREVIOUS_COMMIT")"
      warn "the checkout is newer than the running process; the service still runs the build from before the last pull ($(printf '%.12s' "$PREVIOUS_COMMIT"))."
    fi
  else
    RUNNING_COMMIT_BEFORE="$HEAD_BEFORE"
    RUNNING_VERSION_BEFORE="$VERSION_BEFORE"
  fi
fi
ROLLBACK_SHA="${RUNNING_COMMIT_BEFORE:-$HEAD_BEFORE}"
ROLLBACK_VERSION="${RUNNING_VERSION_BEFORE:-$VERSION_BEFORE}"

say "  installed   ${ROLLBACK_VERSION:-unknown}${ROLLBACK_SHA:+ ($(printf '%.12s' "$ROLLBACK_SHA"))} · ${PRE_ACTIVE:-unknown}${PRE_PID:+ pid ${PRE_PID}}"

# ---- in-flight safety -------------------------------------------------------
wait_for_idle() {
  local phase="$1"
  local deadline=$(( $(date +%s) + WAIT_SECONDS ))
  local pid state action_id action_kind started
  while :; do
    pid="$(json_get "$STATUS" pid)"
    state="$(json_get "$STATUS" state)"
    # A status file from a different process says nothing about this service. An
    # older bridge writes no status at all; that is expected on the first upgrade.
    if [ -z "$pid" ] || [ "$pid" != "$PRE_PID" ] || ! kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    if [ "$state" != "busy" ]; then
      return 0
    fi
    action_id="$(json_get "$STATUS" action.id)"
    action_kind="$(json_get "$STATUS" action.action)"
    started="$(json_epoch "$STATUS" action.started_at)"
    if [ "${WAIT_PRINTED:-0}" = "0" ]; then
      say "  action      in flight: ${action_kind:-action} ${action_id:-?} (started ${started:+$(date -d "@$started" '+%H:%M:%S' 2>/dev/null || echo unknown)}); waiting for it to finish before $phase"
      WAIT_PRINTED=1
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      if [ "$phase" = "restarting" ]; then
        die 3 "an agent turn (${action_kind:-action} ${action_id:-?}) is still running after ${WAIT_SECONDS}s. The checkout is at ${NEW_SHA:0:12} but the service was not restarted; the old code is still running. Re-run when the action finishes."
      fi
      die 3 "an agent turn (${action_kind:-action} ${action_id:-?}) is still running after ${WAIT_SECONDS}s. Nothing was changed and the service was not restarted. Re-run when it finishes."
    fi
    sleep 2
  done
}

# ---- target -----------------------------------------------------------------
REMOTE="$(git config "branch.$BRANCH.remote" 2>/dev/null || echo origin)"
git fetch --prune --quiet "$REMOTE" || die 1 "git fetch $REMOTE failed; nothing was changed"

if [ "$ROLLBACK" = "1" ]; then
  [ -f "$STATE" ] || die 1 "no upgrade state at $STATE; there is no recorded commit to roll back to"
  STATUS_RECORDED="$(json_get "$STATE" status)"
  [ "$STATUS_RECORDED" != "rolled_back" ] || die 1 "the last upgrade was already rolled back; nothing further to do"
  TARGET_SHA="$(json_get "$STATE" from_commit)"
  TARGET_VERSION_HINT="$(json_get "$STATE" from_version)"
  [ -n "$TARGET_SHA" ] || die 1 "the upgrade state has no previous commit"
  git cat-file -e "$TARGET_SHA^{commit}" 2>/dev/null || die 1 "the previous commit $TARGET_SHA is not in this clone"
  TARGET_LABEL="rollback to ${TARGET_VERSION_HINT:-$TARGET_SHA}"
elif [ -n "$REF" ]; then
  case "$REF" in
    origin/*|refs/*) TARGET_LABEL="$REF"; TARGET_SHA="$(git rev-parse --verify "$REF^{commit}" 2>/dev/null || true)" ;;
    *)
      if git rev-parse --verify "origin/$REF^{commit}" >/dev/null 2>&1; then
        TARGET_LABEL="origin/$REF"
      else
        TARGET_LABEL="$REF"
      fi
      TARGET_SHA="$(git rev-parse --verify "$TARGET_LABEL^{commit}" 2>/dev/null || true)"
      ;;
  esac
  [ -n "$TARGET_SHA" ] || die 1 "unknown ref: $REF (fetched from $REMOTE)"
else
  TARGET_LABEL="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  [ -n "$TARGET_LABEL" ] || die 1 "branch $BRANCH has no upstream. Set one (git branch --set-upstream-to=$REMOTE/$BRANCH) or pass --ref."
  TARGET_SHA="$(git rev-parse --verify "$TARGET_LABEL^{commit}")"
fi

# Version at the target without changing the checkout.
TARGET_VERSION="$(version_at_commit "$TARGET_SHA")"
[ -n "$TARGET_VERSION" ] || TARGET_VERSION="$VERSION_BEFORE"

say "  target      $TARGET_LABEL $(printf '%.12s' "$TARGET_SHA") (${TARGET_VERSION:-unknown version})"

# Already current and provably running that build: do not bounce a healthy service
# just to say "up to date". The last round trip is reported with its timestamp and
# the pid that produced it; a missing/failed record falls through to a restart.
if [ "$CHECK" = "0" ] && [ "$ROLLBACK" = "0" ] \
   && [ "$HEAD_BEFORE" = "$TARGET_SHA" ] \
   && [ "$PRE_COMMIT" = "$HEAD_BEFORE" ] \
   && [ "$PRE_ACTIVE" = "active" ]; then
  LAST_OK="$(json_get "$SELFCHECK" ok)"
  LAST_AT="$(json_get "$SELFCHECK" at)"
  LAST_PID="$(json_get "$SELFCHECK" pid)"
  LAST_REPLY="$(json_get "$SELFCHECK" checks.agent_reply.reply)"
  if [ "$LAST_OK" = "true" ] && [ "$LAST_PID" = "$PRE_PID" ]; then
    say ""
    say "Already current: $(printf '%.12s' "$HEAD_BEFORE") (${VERSION_BEFORE:-?}), service active, pid $PRE_PID."
    say "  round trip  ok at ${LAST_AT:-unknown}${LAST_REPLY:+; agent replied: $LAST_REPLY} (recorded by this process)"
    say "Nothing was changed or restarted."
    exit 0
  fi
  say "  update      current, but no successful round trip is on record for pid $PRE_PID; reinstalling to verify it"
fi

if [ "$CHECK" = "1" ]; then
  AHEAD="$(git rev-list --count "$HEAD_BEFORE..$TARGET_SHA" 2>/dev/null || echo '?')"
  BEHIND="$(git rev-list --count "$TARGET_SHA..$HEAD_BEFORE" 2>/dev/null || echo '?')"
  if [ "$HEAD_BEFORE" = "$TARGET_SHA" ]; then
    say "  update      already at the target commit"
  elif [ "$BEHIND" != "0" ]; then
    say "  update      DIVERGED: $AHEAD commit(s) ahead of the target, $BEHIND behind. The upgrade would refuse."
  else
    say "  update      $AHEAD commit(s) behind — run ./upgrade.sh to install them"
  fi
  if [ "$FILES_NEWER_THAN_PROCESS" = "1" ]; then
    say "  process     running an older build than the checkout; the upgrade will restart it"
  fi
  if [ -n "$PRE_PID" ] && [ "$PRE_PID" != "0" ] && [ "$PRE_STATUS_PID" = "$PRE_PID" ] && [ "$PRE_STATE" = "busy" ]; then
    say "  action      busy: $(json_get "$STATUS" action.action) $(json_get "$STATUS" action.id) — the upgrade will wait (or stop if longer than ${WAIT_SECONDS}s)"
  else
    say "  action      idle"
  fi
  if [ -f "$DIR/scripts/orbit-guidance.mjs" ]; then
    say "  guidance"
    while IFS= read -r gline; do say "  $gline"; done < <("$NODE_BIN" "$DIR/scripts/orbit-guidance.mjs" status 2>/dev/null || true)
  fi
  say ""
  say "No files or services were changed (the remote refs were fetched to compare)."
  exit 0
fi

# ---- fast-forward only ------------------------------------------------------
if [ "$ROLLBACK" = "1" ]; then
  if ! git merge-base --is-ancestor "$TARGET_SHA" "$HEAD_BEFORE"; then
    die 1 "the recorded rollback commit $TARGET_SHA is not an ancestor of HEAD; refusing to rewrite unrelated history"
  fi
  wait_for_idle "rollback"
  step "Rolling back ${HEAD_BEFORE:0:12} -> ${TARGET_SHA:0:12}"
  git reset --hard --quiet "$TARGET_SHA"
else
  if [ "$TARGET_SHA" != "$HEAD_BEFORE" ] && ! git merge-base --is-ancestor "$HEAD_BEFORE" "$TARGET_SHA"; then
    die 1 "the checkout has diverged: $TARGET_SHA is not a descendant of $HEAD_BEFORE. Nothing was changed. (git log --oneline --graph $HEAD_BEFORE..$TARGET_LABEL)"
  fi
  if [ "$TARGET_SHA" = "$HEAD_BEFORE" ]; then
    step "Checkout is at $TARGET_LABEL ($(printf '%.12s' "$TARGET_SHA"))"
  else
    step "Fast-forwarding $(printf '%.12s' "$HEAD_BEFORE") -> $(printf '%.12s' "$TARGET_SHA")"
    git log --oneline --no-decorate "$HEAD_BEFORE..$TARGET_SHA" | sed 's/^/  /'
    wait_for_idle "pulling"
    git merge --ff-only --quiet "$TARGET_SHA" || die 1 "git merge --ff-only failed; the checkout was not changed by this script (inspect git status)"
  fi
fi

NEW_SHA="$(git rev-parse HEAD)"
NEW_VERSION="$(package_version "$DIR/package.json")"
[ "$NEW_SHA" = "$TARGET_SHA" ] || die 1 "the checkout is at $NEW_SHA after the update, expected $TARGET_SHA"

# Validate the new code before any service is restarted.
"$NODE_BIN" --check "$DIR/bridge.mjs" || die 4 "the new bridge.mjs does not parse (commit $NEW_SHA); the service was NOT restarted"
for f in agent-payload.mjs agent-hermes.mjs agent-openclaw.mjs scripts/orbit-workflow-catalog.mjs; do
  [ -f "$DIR/$f" ] && { "$NODE_BIN" --check "$DIR/$f" || die 4 "$f does not parse at commit $NEW_SHA; the service was NOT restarted"; }
done
# A build that predates runtime status reporting still has to be verifiable after a
# rollback. Detect it from the source rather than running an unknown bridge.mjs (an
# older --version flag is ignored and the process would start polling).
if grep -q 'status\.json' "$DIR/bridge.mjs" 2>/dev/null; then TARGET_HAS_STATUS=1; else TARGET_HAS_STATUS=0; fi
if [ "$TARGET_HAS_STATUS" = "1" ]; then
  NEW_VERSION_LINE="$("$NODE_BIN" "$DIR/bridge.mjs" --version 2>/dev/null || true)"
  say "  new build   ${NEW_VERSION_LINE:-unknown}"
else
  say "  new build   version $NEW_VERSION (this build predates runtime version reporting)"
fi

# ---- refresh the installed agent guidance -----------------------------------
# The `orbit` skill on this machine is the agent's copy of Orbit's delivery guidance; the
# checkout ships the current one. Refresh an unmodified copy, keep a locally edited copy
# and say so. A failure here is reported, never fatal: the bridge upgrade itself is
# unaffected and `./upgrade.sh --guidance` re-runs this step alone.
if [ -f "$DIR/scripts/orbit-guidance.mjs" ]; then
  step "Refreshing installed agent guidance"
  if ! "$NODE_BIN" "$DIR/scripts/orbit-guidance.mjs" refresh; then
    warn "the agent guidance was not refreshed (the bridge upgrade is unaffected; run ./upgrade.sh --guidance)"
  fi
fi

# ---- preserve configuration across the reinstall ----------------------------
ENV_SNAPSHOT="$(mktemp)"
cleanup() { rm -f "$ENV_SNAPSHOT" "${INSTALL_LOG:-}"; rm -rf "${TOOLS_DIR:-}"; }
trap 'cleanup; rm -f "${ORBIT_BRIDGE_UPGRADE_SELF:-}"' EXIT
env_keys() { sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$ENV_FILE" | sort -u; }
env_hash() {
  local v
  v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -1)"
  printf '%s' "$v" | sha256sum | cut -d' ' -f1
}
while IFS= read -r key; do
  printf '%s %s\n' "$key" "$(env_hash "$key")"
done < <(env_keys) > "$ENV_SNAPSHOT"
ENV_KEY_COUNT="$(wc -l < "$ENV_SNAPSHOT" | tr -d ' ')"

UNIT_WORKDIR_BEFORE="$WORKDIR"
UNIT_ENV_BEFORE="$ENV_FROM_UNIT"
UNIT_USER_BEFORE="$UNIT_USER"
UNIT_WANTED_BEFORE="$WANTED_BY"

# ---- restart the same service ----------------------------------------------
# Record the rollback target before touching the service: even if verification
# fails (or the terminal dies), `./upgrade.sh --rollback` knows where to go.
mkdir -p "$CACHE_DIR"
"$NODE_BIN" -e '
  const fs = require("fs");
  const [file, status, service, mode, fromCommit, fromVersion, toCommit, toVersion] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    status, service, mode,
    from_commit: fromCommit, from_version: fromVersion,
    to_commit: toCommit, to_version: toVersion,
    started_at: new Date().toISOString(), verified_at: null,
  }, null, 2) + "\n", { mode: 0o600 });
' "$STATE" pending "$SERVICE" "$MODE" "$ROLLBACK_SHA" "$ROLLBACK_VERSION" "$NEW_SHA" "$NEW_VERSION"

wait_for_idle "restarting"
# Clear runtime records from the process that is about to stop. Verification must
# read the new process's build and round trip, never a leftover from the old one.
rm -f "$STATUS" "$SELFCHECK"
step "Reinstalling the $MODE unit (credentials and service config untouched)"
RESTART_EPOCH="$(date +%s)"
INSTALL_LOG="$(mktemp)"
export ORBIT_BRIDGE_DIR="$DIR"
# The installer must operate on the exact unit and config this upgrade inspected.
# Without these it would fall back to the default names and could touch a different
# service entirely.
export ORBIT_BRIDGE_SERVICE="$SERVICE"
export ORBIT_BRIDGE_ENV="$ENV_FILE"
if [ "$ROLLBACK" = "1" ]; then
  # The checkout now holds the older release, whose installer may not understand
  # --user/--system. Use the copy of this build's installer saved before the reset.
  INSTALLER="$TOOLS_DIR/install-service.sh"
else
  INSTALLER="$DIR/install-service.sh"
fi
if ! "$INSTALLER" "--$MODE" --no-wait >"$INSTALL_LOG" 2>&1; then
  cat "$INSTALL_LOG" >&2
  die 4 "install-service.sh failed. The checkout is at $NEW_SHA; the recorded rollback target is $ROLLBACK_SHA. Run ./upgrade.sh --rollback to return to it."
fi
cat "$INSTALL_LOG"

# ---- verify what is actually running ---------------------------------------
step "Verifying the running build"
POST_PID="$("${SYSTEMCTL[@]}" show -p MainPID --value "$SERVICE" 2>/dev/null || true)"
POST_ACTIVE="$("${SYSTEMCTL[@]}" is-active "$SERVICE" 2>/dev/null || true)"
POST_ENABLED="$("${SYSTEMCTL[@]}" is-enabled "$SERVICE" 2>/dev/null || true)"
# The process being stopped writes "stopping" on SIGTERM, which can recreate
# status.json after the pre-restart cleanup. A build that predates status reporting
# leaves it behind; remove any record that does not belong to the process now running.
if [ -f "$STATUS" ] && [ "$(json_get "$STATUS" pid)" != "$POST_PID" ]; then
  rm -f "$STATUS"
fi
POST_UNIT="$("${SYSTEMCTL[@]}" show -p FragmentPath --value "$SERVICE" 2>/dev/null || true)"
if [ -n "$POST_UNIT" ]; then
  [ "$(realpath "$POST_UNIT" 2>/dev/null || echo "$POST_UNIT")" = "$(realpath "$UNIT_FILE" 2>/dev/null || echo "$UNIT_FILE")" ] \
    || die 4 "the installer activated $POST_UNIT, not the inspected unit $UNIT_FILE. Refusing to claim success for a different service."
fi
[ "$POST_ACTIVE" = "active" ] || die 4 "the service is ${POST_ACTIVE:-unknown} after restart, not active. Run ./upgrade.sh --rollback to return to $ROLLBACK_SHA."
[ -n "$POST_PID" ] && [ "$POST_PID" != "0" ] || die 4 "the service has no MainPID after restart. Run ./upgrade.sh --rollback."
if [ "$PRE_PID" != "0" ] && [ "$POST_PID" = "$PRE_PID" ]; then
  die 4 "the service kept PID $POST_PID; systemd did not restart it. The new code is on disk but not running. Run ./upgrade.sh --rollback or: ${SYSTEMCTL[*]} restart $SERVICE"
fi

RUN_COMMIT=""; RUN_VERSION=""; RUN_STARTED=""
if [ "$TARGET_HAS_STATUS" = "1" ]; then
  DEADLINE=$(( $(date +%s) + 30 ))
  while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    pid="$(json_get "$STATUS" pid)"
    if [ "$pid" = "$POST_PID" ]; then
      RUN_COMMIT="$(json_get "$STATUS" commit)"
      RUN_VERSION="$(json_get "$STATUS" version)"
      RUN_STARTED="$(json_epoch "$STATUS" started_at)"
      [ -n "$RUN_COMMIT" ] && [ "${RUN_STARTED:-0}" -ge $((RESTART_EPOCH - 1)) ] && break
    fi
    sleep 1
  done

  if [ -z "$RUN_COMMIT" ] || [ "${RUN_STARTED:-0}" -lt $((RESTART_EPOCH - 1)) ]; then
    die 4 "the restarted process has not reported its build (status: $STATUS). Try: ${SYSTEMCTL[*]} status $SERVICE; then ./upgrade.sh --rollback."
  fi
  if [ "$RUN_COMMIT" != "$NEW_SHA" ]; then
    die 4 "the running process is commit $RUN_COMMIT but the checkout is $NEW_SHA — the old code is still running. Run ./upgrade.sh --rollback."
  fi
  if [ -n "$NEW_VERSION" ] && [ "$RUN_VERSION" != "$NEW_VERSION" ]; then
    die 4 "the running process reports version '$RUN_VERSION', expected '$NEW_VERSION'."
  fi
  say "  commit      $(printf '%.12s' "$RUN_COMMIT") (expected $(printf '%.12s' "$NEW_SHA"))"
  say "  version     ${RUN_VERSION:-unknown} (expected ${NEW_VERSION:-unknown})"
else
  RUN_VERSION="$NEW_VERSION"
  say "  commit      $(printf '%.12s' "$NEW_SHA") (checkout target; this build predates runtime version reporting)"
  say "  version     ${NEW_VERSION:-unknown} (from package.json)"
fi
say "  service     ${POST_ACTIVE}, ${POST_ENABLED:-unknown}, pid $POST_PID"

# ---- real round trip --------------------------------------------------------
step "Waiting up to ${VERIFY_TIMEOUT}s for a real agent round trip"
DEADLINE=$(( $(date +%s) + VERIFY_TIMEOUT ))
ROUND_TRIP=0
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  if [ -s "$SELFCHECK" ]; then
    if OUT="$("$NODE_BIN" -e '
      const fs = require("fs");
      const [file, since, pid] = process.argv.slice(1);
      let j;
      try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(4); }
      const at = Date.parse(String(j.at || "")) / 1000;
      const fresh = Number.isFinite(at) && at >= Number(since) - 1;
      const sameProcess = !j.pid || String(j.pid) === String(pid);
      if (!fresh || !sameProcess) process.exit(4);
      if (j.ok !== true) {
        const failed = Object.entries(j.checks || {})
          .filter(([, c]) => c.ok !== true)
          .map(([name, c]) => `${name}: ${c.error || "failed"}`);
        process.stdout.write(failed.join(" | ") || "round trip reported not ok");
        process.exit(1);
      }
      const reply = j.checks && j.checks.agent_reply && j.checks.agent_reply.reply;
      process.stdout.write(`${reply || "ok"}`);
    ' "$SELFCHECK" "$RESTART_EPOCH" "$POST_PID" 2>&1)"; then
      say "  round trip  ok; agent replied: $OUT"
      ROUND_TRIP=1
      break
    else
      RC=$?
      if [ "$RC" != "4" ]; then
        say "  round trip  FAILED: $OUT" >&2
        die 4 "the restarted bridge could not complete a real round trip. The new build is installed but not verified. Run ./upgrade.sh --rollback to return to $ROLLBACK_SHA. Inspect: ${SYSTEMCTL[*]} status $SERVICE; cat $SELFCHECK" >&2
      fi
    fi
  fi
  sleep 2
done
[ "$ROUND_TRIP" = "1" ] || die 4 "no round trip result from the restarted process within ${VERIFY_TIMEOUT}s. The service may still be starting the agent. Inspect: ${SYSTEMCTL[*]} status $SERVICE; cat $SELFCHECK. Run ./upgrade.sh --rollback to return to $ROLLBACK_SHA."

# ---- one process, one unit, same config ------------------------------------
step "Checking for duplicates and preserved configuration"
if command -v pgrep >/dev/null 2>&1; then
  COUNT="$(pgrep -f -- "$DIR/bridge.mjs" 2>/dev/null | wc -l | tr -d ' ')"
  [ "$COUNT" = "1" ] || die 4 "expected exactly one process for $DIR/bridge.mjs, found $COUNT. Duplicate bridge processes are running; inspect: pgrep -af 'bridge.mjs'"
  say "  processes   1 (pid $POST_PID)"
fi

[ "$HAS_SYSTEM" = "1" ] && [ -f "$USER_UNIT" ] && die 4 "a user unit appeared during the upgrade ($USER_UNIT); two supervisors now exist"
[ "$HAS_USER" = "1" ] && [ -f "$SYSTEM_UNIT" ] && die 4 "a system unit appeared during the upgrade ($SYSTEM_UNIT); two supervisors now exist"

UNIT_TEXT_AFTER="$(cat "$UNIT_FILE" 2>/dev/null || "${SYSTEMCTL[@]}" cat "$SERVICE" 2>/dev/null)"
unit_get_after() { printf '%s\n' "$UNIT_TEXT_AFTER" | sed -n "s/^$1=//p" | head -1; }
WORKDIR_AFTER="$(show_prop WorkingDirectory)"
ENV_AFTER="$(show_prop EnvironmentFiles | head -1 | sed 's/ (.*$//' | sed 's/^-//')"
USER_AFTER="$(show_prop User)"
WANTED_AFTER="$(unit_get_after WantedBy)"
[ "$WORKDIR_AFTER" = "$UNIT_WORKDIR_BEFORE" ] || die 4 "the reinstall changed WorkingDirectory; service configuration was not preserved. Run ./upgrade.sh --rollback."
[ "$ENV_AFTER" = "$UNIT_ENV_BEFORE" ] || die 4 "the reinstall changed EnvironmentFile; service configuration was not preserved. Run ./upgrade.sh --rollback."
[ "$USER_AFTER" = "$UNIT_USER_BEFORE" ] || die 4 "the reinstall changed the unit's User; service configuration was not preserved. Run ./upgrade.sh --rollback."
[ "$WANTED_AFTER" = "$UNIT_WANTED_BEFORE" ] || die 4 "the reinstall changed WantedBy; service configuration was not preserved. Run ./upgrade.sh --rollback."
say "  unit        WorkingDirectory, EnvironmentFile, User and WantedBy unchanged"

CHANGED=""
while read -r key hash; do
  now="$(env_hash "$key")"
  if [ -z "$now" ]; then CHANGED="$CHANGED missing:$key"; elif [ "$now" != "$hash" ]; then CHANGED="$CHANGED changed:$key"; fi
done < "$ENV_SNAPSHOT"
[ -z "$CHANGED" ] || die 4 "the reinstall changed configuration values:$CHANGED. Credentials were not preserved; run ./upgrade.sh --rollback and inspect $ENV_FILE."
say "  config      all $ENV_KEY_COUNT keys unchanged (values never printed)"

# ---- record the verified outcome ------------------------------------------
"$NODE_BIN" -e '
  const fs = require("fs");
  const [file, status, service, mode, fromCommit, fromVersion, toCommit, toVersion] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    status, service, mode,
    from_commit: fromCommit, from_version: fromVersion,
    to_commit: toCommit, to_version: toVersion,
    verified_at: new Date().toISOString(),
  }, null, 2) + "\n", { mode: 0o600 });
' "$STATE" "$([ "$ROLLBACK" = "1" ] && echo rolled_back || echo verified)" "$SERVICE" "$MODE" "$ROLLBACK_SHA" "$ROLLBACK_VERSION" "$NEW_SHA" "$NEW_VERSION"

say ""
if [ "$ROLLBACK" = "1" ]; then
  say "ROLLED BACK: $(printf '%.12s' "$ROLLBACK_SHA") -> $(printf '%.12s' "$NEW_SHA") (${ROLLBACK_VERSION:-?} -> ${NEW_VERSION:-?}); service verified."
elif [ "$ROLLBACK_SHA" = "$NEW_SHA" ]; then
  say "ALREADY CURRENT: $(printf '%.12s' "$NEW_SHA") (${NEW_VERSION}); the service was reinstalled and verified."
else
  say "UPGRADED: $(printf '%.12s' "$ROLLBACK_SHA") -> $(printf '%.12s' "$NEW_SHA") (${ROLLBACK_VERSION:-?} -> ${NEW_VERSION:-?})."
fi
say "Credentials, workspace configuration, agent selection and service mode were left as they were."
say "One $MODE unit, one process, running the verified build."
if [ "$ROLLBACK" = "1" ]; then
  say "The checkout is back at $(printf '%.12s' "$NEW_SHA"). upgrade.sh may not exist at that older release; fetch it again to upgrade forward."
else
  say "Rollback target recorded at $STATE (./upgrade.sh --rollback)."
fi
