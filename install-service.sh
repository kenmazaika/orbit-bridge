#!/usr/bin/env bash
# Idempotent systemd install for the Orbit bridge.
#
# Two supported shapes, chosen by what the machine permits:
#   --user    ~/.config/systemd/user/orbit-bridge.service, WantedBy=default.target.
#             No root. A per-user unit needs lingering to start at boot and survive
#             logout; the installer checks it and prints the exact step when it is off.
#   --system  /etc/systemd/system/orbit-bridge.service, WantedBy=multi-user.target.
#             Needs root/sudo, but needs no lingering.
# On a normal machine `./install-service.sh` picks --system when sudo is usable and
# --user otherwise. It never falls back to `nohup`: a background process is not a
# durable install, and pretending it is was the defect this mode split removes.
#
# Safe to run repeatedly: the unit file is rewritten, daemon-reloaded, enabled (a no-op
# when already enabled) and restarted, so exactly one instance runs. The bridge also
# takes a per-workspace lock, so a manual start cannot create a second poller.
#
# The unit is written with an explicit PATH and an explicit agent binary path.
# systemd starts services with a minimal PATH that does not include npm-global,
# ~/.local/bin or the tool directories Hermes ships in, so a bare `openclaw` or
# `hermes` spawn fails with ENOENT even though the service is "active". Resolving
# both here is what makes `systemctl is-active` mean something.
set -euo pipefail

SERVICE="${ORBIT_BRIDGE_SERVICE:-orbit-bridge}"
# ORBIT_BRIDGE_DIR lets a preserved copy of this installer reinstall a checkout it
# does not live in (used by upgrade.sh when rolling back to a release whose own
# installer predates --user/--system).
DIR="${ORBIT_BRIDGE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
MODE=auto
WAIT=1
TAKE_OVER=0

for arg in "$@"; do
  case "$arg" in
    --user)   MODE=user ;;
    --system) MODE=system ;;
    --take-over) TAKE_OVER=1 ;;
    --no-wait)   WAIT=0 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install-service.sh [--user|--system] [--take-over] [--no-wait]

  --user       Install a per-user systemd unit (no root). Needs loginctl lingering
               to start at boot; the installer checks and reports it honestly.
  --system     Install a system unit (needs root/sudo).
  (none)       Pick automatically: --system when root/sudo is usable, else --user.
  --take-over  If the *other* kind of unit is installed for this service name,
               stop, disable and remove it first. Without this flag the installer
               refuses, because two units would race for the same bridge lock.
  --no-wait    Do not wait for the startup agent round trip. The install is still
               verified as running, but readiness is reported by the service later.

By default the installer waits for the bridge's real startup round trip (Orbit API
plus one agent prompt) and exits non-zero if it fails. ORBIT_BRIDGE_VERIFY_TIMEOUT
sets that wait in seconds (default 180).
EOF
      exit 0 ;;
    *)
      echo "unknown argument: $arg (use --user, --system, --take-over, --no-wait, or --help)" >&2
      exit 2 ;;
  esac
done

# The invoking user, not root, owns the config and the unit's working directory.
if [ "$(id -u)" = "0" ] && [ -n "${SUDO_USER:-}" ]; then
  RUN_USER="$SUDO_USER"
else
  RUN_USER="$(id -un)"
fi
RUN_HOME="$(getent passwd "$RUN_USER" 2>/dev/null | cut -d: -f6 || true)"
[ -n "$RUN_HOME" ] || RUN_HOME="${HOME:-/root}"
ENV_FILE="${ORBIT_BRIDGE_ENV:-$RUN_HOME/.config/orbit-bridge.env}"

DRY_RUN="${ORBIT_BRIDGE_DRY_RUN:-0}"

# ---- mode -------------------------------------------------------------------
sudo_ready() { [ "$(id -u)" = "0" ] || sudo -n true 2>/dev/null; }

if [ "$MODE" = "auto" ]; then
  if sudo_ready; then MODE=system; else MODE=user; fi
fi

# ---- one service, one supervisor --------------------------------------------
# A user unit and a system unit for the same bridge both start on boot. The bridge's
# per-workspace lock makes the second one exit, and systemd's Restart=always starts
# it again five seconds later: an endless duplicate-process loop that looks like
# "connected but flapping". Never create that pair by surprise.
SYSTEM_UNIT="/etc/systemd/system/${SERVICE}.service"
USER_UNIT="${XDG_CONFIG_HOME:-$RUN_HOME/.config}/systemd/user/${SERVICE}.service"
if [ "$MODE" = "system" ] && [ -f "$USER_UNIT" ] && [ "$TAKE_OVER" != "1" ]; then
  echo "a user unit already exists: $USER_UNIT" >&2
  echo "installing a system unit too would run two supervisors for one bridge." >&2
  echo "re-run with --take-over to stop and remove the user unit, or use --user." >&2
  exit 1
fi
if [ "$MODE" = "user" ] && [ -f "$SYSTEM_UNIT" ] && [ "$TAKE_OVER" != "1" ]; then
  echo "a system unit already exists: $SYSTEM_UNIT" >&2
  echo "installing a user unit too would run two supervisors for one bridge." >&2
  echo "re-run with --take-over to stop and remove the system unit, or use --system." >&2
  exit 1
fi

if [ "$TAKE_OVER" = "1" ] && [ "$DRY_RUN" != "1" ]; then
  if [ "$MODE" = "system" ] && [ -f "$USER_UNIT" ]; then
    echo "taking over from the user unit at $USER_UNIT"
    systemctl --user disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f "$USER_UNIT"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$MODE" = "user" ] && [ -f "$SYSTEM_UNIT" ]; then
    echo "taking over from the system unit at $SYSTEM_UNIT"
    sudo systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
    sudo rm -f "$SYSTEM_UNIT"
    sudo systemctl daemon-reload >/dev/null 2>&1 || true
  fi
fi

if [ "$MODE" = "system" ] && ! sudo_ready && [ "${ORBIT_BRIDGE_DRY_RUN:-0}" != "1" ]; then
  echo "a system install needs root or passwordless sudo; nothing was changed." >&2
  echo "re-run as: ./install-service.sh --user   (per-user unit, no root)" >&2
  exit 1
fi

if [ "$MODE" = "user" ]; then
  # A user unit is only real when a user manager is reachable. `is-system-running`
  # reports "degraded" on healthy desktops, so use show-environment as the probe.
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  if ! systemctl --user show-environment >/dev/null 2>&1; then
    echo "no per-user systemd manager is reachable on this machine." >&2
    echo "If you are on SSH, export XDG_RUNTIME_DIR=/run/user/$(id -u) and" >&2
    echo "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus, then re-run." >&2
    echo "Otherwise use ./install-service.sh --system, or run the bridge manually." >&2
    exit 1
  fi
fi

# ---- prerequisites -----------------------------------------------------------
# systemd and non-login shells also miss nvm / Hermes-bundled node, so resolve it
# the same way we resolve the agent: explicit PATH first, then known locations.
#
# The version matters as much as the path. /usr/bin/node is 18.x on Ubuntu 24.04
# while the bridge needs 20+, so "the first node on PATH" can install a unit that
# starts and dies (or, worse, starts and fails at runtime). Every candidate is
# probed, and an explicit ORBIT_NODE_BIN is obeyed even when it is too old — the
# person asked for that binary, so the answer is a clear failure, not a silent
# substitution.
NODE_MIN_MAJOR=20
NODE_SEEN=()

node_version() { # prints "major.minor.patch", or nothing when the candidate is not node
  "$1" -p 'process.versions.node' 2>/dev/null | head -n 1
}

node_ok() { # $1 = version string, $2 = required major
  local major
  major="${1%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -ge "$2" ]
}

find_node() {
  local cand version
  if [ -n "${ORBIT_NODE_BIN:-}" ]; then
    [ -x "$ORBIT_NODE_BIN" ] || return 1
    version="$(node_version "$ORBIT_NODE_BIN")"
    [ -n "$version" ] && node_ok "$version" "$NODE_MIN_MAJOR" || return 1
    echo "$ORBIT_NODE_BIN"; return 0
  fi
  for cand in \
    "$(command -v node 2>/dev/null)" \
    "$RUN_HOME/.local/bin/node" \
    "$RUN_HOME/.npm-global/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node" \
    "$RUN_HOME"/.nvm/versions/node/*/bin/node \
    "$RUN_HOME"/.hermes/tools/node*/bin/node; do
    [ -n "$cand" ] && [ -x "$cand" ] || continue
    version="$(node_version "$cand")"
    if [ -n "$version" ] && node_ok "$version" "$NODE_MIN_MAJOR"; then
      echo "$cand"; return 0
    fi
    [ -n "$version" ] && NODE_SEEN+=("$cand (v$version)")
  done
  return 1
}
NODE_BIN="$(find_node || true)"

[ -n "$NODE_BIN" ] || {
  if [ -n "${ORBIT_NODE_BIN:-}" ]; then
    echo "ORBIT_NODE_BIN=$ORBIT_NODE_BIN is not a Node ${NODE_MIN_MAJOR}+ binary." >&2
  elif [ "${#NODE_SEEN[@]}" -gt 0 ]; then
    echo "node ${NODE_MIN_MAJOR}+ is required, but only these were found: ${NODE_SEEN[*]}" >&2
  else
    echo "node not found. Install Node ${NODE_MIN_MAJOR}+ (nodejs.org, apt, or nvm) and re-run." >&2
  fi
  echo "set ORBIT_NODE_BIN=/absolute/path/to/node to choose one explicitly." >&2
  exit 1
}
NODE_VERSION="$(node_version "$NODE_BIN")"
[ -f "$ENV_FILE" ] || {
  echo "missing env file: $ENV_FILE" >&2
  echo "write ORBIT_BASE, ORBIT_ARTIFACT_BRIDGE_TOKEN and ORBIT_AGENT_CMD there first" >&2
  exit 1
}

# ---- PATH for the unit -------------------------------------------------------
# Everything a user-installed CLI realistically lives in, plus the bundled tools
# directory Hermes keeps node/python in. Order matters: user installs first.
NODE_DIR="$(dirname "$NODE_BIN")"
PATH_PARTS=(
  "$RUN_HOME/.local/bin"
  "$RUN_HOME/.npm-global/bin"
  "$NODE_DIR"
)
for d in "$RUN_HOME"/.hermes/tools/*/bin; do [ -d "$d" ] && PATH_PARTS+=("$d"); done
PATH_PARTS+=("/usr/local/bin" "/usr/bin" "/bin")
UNIT_PATH="$(IFS=:; echo "${PATH_PARTS[*]}")"

# ---- agent binary ------------------------------------------------------------
# ORBIT_AGENT_CMD says which adapter runs; the corresponding CLI has to be
# resolvable. Prefer an explicit override, then the usual install locations, then
# the (possibly minimal) current PATH.
env_get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed "s/^'//; s/'$//"; }

AGENT_CMD="$(env_get ORBIT_AGENT_CMD)"
AGENT_VAR=""
AGENT_BIN=""
find_bin() {
  local name="$1" cand
  for cand in "$RUN_HOME/.local/bin/$name" "$RUN_HOME/.npm-global/bin/$name" "/usr/local/bin/$name" "$RUN_HOME/.hermes/bin/$name"; do
    [ -x "$cand" ] && { echo "$cand"; return; }
  done
  command -v "$name" 2>/dev/null || true
}

case "$AGENT_CMD" in
  *agent-hermes*)    AGENT_VAR=ORBIT_HERMES_BIN;   AGENT_NAME=hermes ;;
  *agent-openclaw*)  AGENT_VAR=ORBIT_OPENCLAW_BIN; AGENT_NAME=openclaw ;;
  *)                 AGENT_VAR=""; AGENT_NAME="" ;;
esac

if [ -n "$AGENT_VAR" ]; then
  # The environment file is what the unit actually runs with, so a path already in it
  # is the binding one — checking a *different* binary here would pass the preflight
  # and then fail at startup. Precedence: this shell's explicit override, then the
  # env file, then discovery on the usual locations.
  case "$AGENT_VAR" in
    ORBIT_HERMES_BIN)   AGENT_OVERRIDE="${ORBIT_HERMES_BIN:-}" ;;
    ORBIT_OPENCLAW_BIN) AGENT_OVERRIDE="${ORBIT_OPENCLAW_BIN:-}" ;;
  esac
  AGENT_BIN="${AGENT_OVERRIDE:-$(env_get "$AGENT_VAR")}"
  [ -n "$AGENT_BIN" ] || AGENT_BIN="$(find_bin "$AGENT_NAME")"
  if [ -z "$AGENT_BIN" ] || [ ! -x "$AGENT_BIN" ]; then
    echo "agent CLI not found for ORBIT_AGENT_CMD='$AGENT_CMD'" >&2
    echo "install it, or set $AGENT_VAR=/absolute/path/to/cli in $ENV_FILE and re-run." >&2
    echo "nothing was installed: a service that cannot spawn the agent is not 'connected'." >&2
    exit 1
  fi
  # Persist the resolved path so restarts and reboots do not depend on PATH.
  if [ -z "$(env_get "$AGENT_VAR")" ]; then
    printf '%s=%s\n' "$AGENT_VAR" "'$AGENT_BIN'" >> "$ENV_FILE"
    echo "wrote $AGENT_VAR=$AGENT_BIN to $ENV_FILE"
  fi
fi

# ---- unit location and content ----------------------------------------------
if [ "$MODE" = "system" ]; then
  UNIT_DIR="/etc/systemd/system"
  UNIT="$UNIT_DIR/${SERVICE}.service"
  WANTED_BY="multi-user.target"
  USER_LINE="User=${RUN_USER}"
  SYSTEMCTL="sudo systemctl"
  SUPERVISOR="systemd-system"
else
  UNIT_DIR="${XDG_CONFIG_HOME:-$RUN_HOME/.config}/systemd/user"
  UNIT="$UNIT_DIR/${SERVICE}.service"
  WANTED_BY="default.target"
  USER_LINE=""
  SYSTEMCTL="systemctl --user"
  SUPERVISOR="systemd-user"
fi

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

{
  echo '[Unit]'
  echo "Description=Orbit bridge (${SERVICE})"
  echo 'After=network-online.target'
  echo 'Wants=network-online.target'
  echo
  echo '[Service]'
  echo 'Type=simple'
  if [ -n "$USER_LINE" ]; then echo "$USER_LINE"; fi
  echo "WorkingDirectory=${DIR}"
  echo "EnvironmentFile=${ENV_FILE}"
  echo "Environment=PATH=${UNIT_PATH}"
  echo "ExecStart=${NODE_BIN} ${DIR}/bridge.mjs"
  echo 'Restart=always'
  echo 'RestartSec=5'
  # Exit 78 is a typed clean-room isolation refusal: retrying cannot fix it, and a
  # restart loop would only hide the message. Stop and surface it once.
  echo 'RestartPreventExitStatus=78'
  echo 'KillMode=mixed'
  # A graceful stop finishes the current agent turn before exiting. The upgrader
  # already waits for idle, so this is the ceiling for the small race, not the
  # normal path; do not make reboots wait longer than a turn can justify.
  echo 'TimeoutStopSec=30'
  echo
  echo '[Install]'
  echo "WantedBy=${WANTED_BY}"
} > "$TMP"

# ---- lingering (user units only) --------------------------------------------
LINGER=""
if [ "$MODE" = "user" ]; then
  linger_state() {
    loginctl show-user "$RUN_USER" -p Linger --value 2>/dev/null \
      || loginctl show-user "$RUN_USER" -p Linger 2>/dev/null | cut -d= -f2
  }
  state="$(linger_state || true)"
  if [ "$state" != "yes" ] && [ "$DRY_RUN" != "1" ]; then
    # Never use sudo here. enable-linger may prompt through polkit; if it fails, the
    # install still works for this session and the report says it is not durable.
    loginctl enable-linger "$RUN_USER" >/dev/null 2>&1 || true
    state="$(linger_state || true)"
  fi
  if [ "$state" = "yes" ]; then LINGER=1; else LINGER=0; fi
fi

if [ "$DRY_RUN" = "1" ]; then
  # Test seam: emit the unit and the facts that would be reported, touch nothing.
  cat "$TMP"
  echo "mode=${MODE}"
  echo "install=service"
  echo "supervisor=${SUPERVISOR}"
  echo "linger=${LINGER:-none}"
  echo "PATH=${UNIT_PATH}"
  echo "node=${NODE_BIN} (v${NODE_VERSION})"
  [ -n "$AGENT_BIN" ] && echo "agent=${AGENT_BIN}"
  exit 0
fi

# ---- write, reload, enable, restart -----------------------------------------
# Metadata is written before the service starts so its first readiness report carries
# the install facts instead of "unknown". set_env replaces a key, so re-running never
# appends duplicates. REBOOT_VERIFIED is written 0 as the starting value; the bridge
# reports true only after it observes a boot start across two runs, and Orbit does not
# claim reboot persistence from the stored 0.
set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -v "^${key}=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}

set_env ORBIT_BRIDGE_INSTALL service
set_env ORBIT_BRIDGE_SUPERVISOR "$SUPERVISOR"
if [ "$MODE" = "user" ]; then
  set_env ORBIT_BRIDGE_LINGER "$LINGER"
else
  # A system unit does not depend on logind lingering.
  grep -v '^ORBIT_BRIDGE_LINGER=' "$ENV_FILE" > "$ENV_FILE.tmp" || true
  cat "$ENV_FILE.tmp" > "$ENV_FILE"; rm -f "$ENV_FILE.tmp"
fi
if ! grep -q '^ORBIT_BRIDGE_REBOOT_VERIFIED=' "$ENV_FILE"; then
  set_env ORBIT_BRIDGE_REBOOT_VERIFIED 0
fi

if [ "$MODE" = "system" ]; then
  sudo install -d -m 0755 "$UNIT_DIR"
  sudo install -m 0644 "$TMP" "$UNIT"
else
  mkdir -p "$UNIT_DIR"
  install -m 0644 "$TMP" "$UNIT"
fi

$SYSTEMCTL daemon-reload
$SYSTEMCTL enable "$SERVICE" >/dev/null
RESTART_EPOCH="$(date +%s)"
$SYSTEMCTL restart "$SERVICE"

# ---- verify what actually happened ------------------------------------------
sleep 1
echo "--- ${SERVICE}.service (${MODE}) ---"
$SYSTEMCTL --no-pager --lines=5 status "$SERVICE" || true
ENABLED="$($SYSTEMCTL is-enabled "$SERVICE" 2>/dev/null || true)"
ACTIVE="$($SYSTEMCTL is-active "$SERVICE" 2>/dev/null || true)"
MAIN_PID="$($SYSTEMCTL show -p MainPID --value "$SERVICE" 2>/dev/null || true)"
echo "mode=${MODE} enabled=${ENABLED:-unknown} active=${ACTIVE:-unknown} MainPID=${MAIN_PID:-unknown}"
echo "PATH=${UNIT_PATH}"
echo "node=${NODE_BIN} (v${NODE_VERSION})"
[ -n "$AGENT_BIN" ] && echo "agent=${AGENT_BIN}"
if grep -q "process.argv.includes('--version')" "$DIR/bridge.mjs" 2>/dev/null; then
  VERSION_LINE="$("$NODE_BIN" "$DIR/bridge.mjs" --version 2>/dev/null || true)"
  [ -n "$VERSION_LINE" ] && echo "bridge=${VERSION_LINE}"
fi

if [ "$MODE" = "user" ]; then
  if [ "$LINGER" = "1" ]; then
    echo "lingering=yes (the user manager starts at boot and survives logout)"
  else
    echo "lingering=NO (this unit stops at logout and is not a boot guarantee)"
    echo "  enable it with: loginctl enable-linger $RUN_USER"
  fi
fi

if [ "$ACTIVE" != "active" ] || [ "${MAIN_PID:-0}" = "0" ]; then
  echo "the service did not stay running; nothing is claimed." >&2
  if [ "$MODE" = "system" ]; then
    echo "inspect: sudo journalctl -u $SERVICE -n 40 --no-pager" >&2
  else
    echo "inspect: journalctl --user -u $SERVICE -n 40 --no-pager" >&2
  fi
  exit 1
fi

# ---- prove the service is connected ----------------------------------------
# "active" only says a process exists. The bridge's startup self-check performs the
# same round trip real work uses: one authenticated Orbit call plus one agent prompt.
# Wait for the *new* process's result (at/pid), not for a stale file from a previous
# install, and fail the install when that round trip failed. This is the difference
# between "installed" and "working", which Orbit's welcome page also makes.
case "$(env_get XDG_CACHE_HOME)" in
  /*) CACHE_BASE="$(env_get XDG_CACHE_HOME)" ;;
  *)  CACHE_BASE="$RUN_HOME/.cache" ;;
esac
CACHE_DIR="$CACHE_BASE/orbit-bridge"
SELFCHECK="$CACHE_DIR/selfcheck.json"

if [ "$WAIT" = "1" ]; then
  TIMEOUT="${ORBIT_BRIDGE_VERIFY_TIMEOUT:-180}"
  DEADLINE=$((RESTART_EPOCH + TIMEOUT))
  VERIFIED=0
  FAILED=0
  echo "waiting up to ${TIMEOUT}s for a real agent round trip..."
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
        if (!fresh || !sameProcess) process.exit(4);           // previous install or earlier run
        if (j.ok !== true) {
          const failed = Object.entries(j.checks || {})
            .filter(([, c]) => c.ok !== true)
            .map(([name, c]) => `${name}: ${c.error || "failed"}`);
          process.stdout.write(failed.join(" | ") || "round trip reported not ok");
          process.exit(1);
        }
        const reply = j.checks && j.checks.agent_reply && j.checks.agent_reply.reply;
        process.stdout.write(`${j.version || "?"}${j.commit ? ` (${String(j.commit).slice(0, 12)})` : ""}${reply ? `; agent replied: ${reply}` : ""}`);
      ' "$SELFCHECK" "$RESTART_EPOCH" "$MAIN_PID" 2>&1)"; then
        echo "round trip verified: $OUT"
        VERIFIED=1
        break
      else
        RC=$?
        if [ "$RC" = "4" ]; then
          : # stale or not written by this process yet; keep waiting
        else
          echo "round trip FAILED: $OUT" >&2
          FAILED=1
          break
        fi
      fi
    fi
    sleep 2
  done

  if [ "$VERIFIED" != "1" ]; then
    if [ "$FAILED" != "1" ]; then
      echo "no selfcheck result from the new process within ${TIMEOUT}s." >&2
      echo "the service is running but its round trip has not completed." >&2
    fi
    echo "config and credentials were kept; the service was started." >&2
    if [ "$MODE" = "system" ]; then
      echo "inspect: sudo journalctl -u $SERVICE -n 40 --no-pager" >&2
    else
      echo "inspect: journalctl --user -u $SERVICE -n 40 --no-pager" >&2
    fi
    echo "selfcheck: $SELFCHECK" >&2
    exit 1
  fi
else
  echo "round trip not waited for (--no-wait); the service reports it when it finishes."
fi

echo
echo "Readiness (a real agent round trip, not just HTTP 200):"
echo "  cat $SELFCHECK"
echo "The bridge posts this result to Orbit; the welcome page shows it automatically."
