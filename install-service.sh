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
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE=auto

for arg in "$@"; do
  case "$arg" in
    --user)   MODE=user ;;
    --system) MODE=system ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install-service.sh [--user|--system]

  --user    Install a per-user systemd unit (no root). Needs loginctl lingering
            to start at boot; the installer checks and reports it honestly.
  --system  Install a system unit (needs root/sudo).
  (none)    Pick automatically: --system when root/sudo is usable, else --user.
EOF
      exit 0 ;;
    *)
      echo "unknown argument: $arg (use --user, --system, or --help)" >&2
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
find_node() {
  local cand
  command -v node 2>/dev/null && return 0
  for cand in \
    "$RUN_HOME/.local/bin/node" \
    "$RUN_HOME/.npm-global/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node" \
    "$RUN_HOME"/.nvm/versions/node/*/bin/node \
    "$RUN_HOME"/.hermes/tools/node*/bin/node; do
    [ -x "$cand" ] && { echo "$cand"; return 0; }
  done
  return 1
}
NODE_BIN="$(find_node || true)"

[ -n "$NODE_BIN" ] || {
  echo "node not found. Install Node 20+ (nodejs.org, apt, or nvm) and re-run." >&2
  exit 1
}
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
  *agent-hermes*)    AGENT_VAR=ORBIT_HERMES_BIN;   AGENT_BIN="${ORBIT_HERMES_BIN:-$(find_bin hermes)}" ;;
  *agent-openclaw*)  AGENT_VAR=ORBIT_OPENCLAW_BIN; AGENT_BIN="${ORBIT_OPENCLAW_BIN:-$(find_bin openclaw)}" ;;
  *)                 AGENT_VAR=""; AGENT_BIN="" ;;
esac

if [ -n "$AGENT_VAR" ]; then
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
  echo 'KillMode=mixed'
  echo 'TimeoutStopSec=15'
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
[ -n "$AGENT_BIN" ] && echo "agent=${AGENT_BIN}"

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

echo
echo "Readiness (a real agent round trip, not just HTTP 200):"
echo "  cat ~/.cache/orbit-bridge/selfcheck.json"
echo "The bridge posts this result to Orbit; the welcome page shows it automatically."
