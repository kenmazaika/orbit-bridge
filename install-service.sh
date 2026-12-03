#!/usr/bin/env bash
# Idempotent systemd install for the Orbit bridge.
# Safe to run repeatedly: rewrites the unit, reloads, enables, and restarts
# exactly one instance. The bridge also takes a per-workspace lock, so a manual
# start cannot create a second poller.
#
# The unit is written with an explicit PATH and an explicit agent binary path.
# systemd starts services with a minimal PATH that does not include npm-global,
# ~/.local/bin or the tool directories Hermes ships in, so a bare `openclaw` or
# `hermes` spawn fails with ENOENT even though the service is "active". Resolving
# both here is what makes `systemctl is-active` mean something.
set -euo pipefail

SERVICE="${ORBIT_BRIDGE_SERVICE:-orbit-bridge}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ORBIT_BRIDGE_ENV:-$HOME/.config/orbit-bridge.env}"
RUN_USER="${SUDO_USER:-${USER:-$(id -un)}}"
# systemd and non-login shells also miss nvm / Hermes-bundled node, so resolve it
# the same way we resolve the agent: explicit PATH first, then known locations.
find_node() {
  local cand
  command -v node 2>/dev/null && return 0
  for cand in \
    "$HOME/.local/bin/node" \
    "$HOME/.npm-global/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node" \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.hermes/tools/node*/bin/node; do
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
  "$HOME/.local/bin"
  "$HOME/.npm-global/bin"
  "$NODE_DIR"
)
for d in "$HOME"/.hermes/tools/*/bin; do [ -d "$d" ] && PATH_PARTS+=("$d"); done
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
  for cand in "$HOME/.local/bin/$name" "$HOME/.npm-global/bin/$name" "/usr/local/bin/$name" "$HOME/.hermes/bin/$name"; do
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

UNIT="/etc/systemd/system/${SERVICE}.service"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

cat > "$TMP" <<EOF
[Unit]
Description=Orbit bridge (${SERVICE})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${DIR}
EnvironmentFile=${ENV_FILE}
Environment=PATH=${UNIT_PATH}
ExecStart=${NODE_BIN} ${DIR}/bridge.mjs
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF

if [ "${ORBIT_BRIDGE_DRY_RUN:-0}" = "1" ]; then
  # Test seam: emit the unit that would be installed, touch nothing.
  cat "$TMP"
  echo "PATH=${UNIT_PATH}"
  [ -n "$AGENT_BIN" ] && echo "agent=${AGENT_BIN}"
  exit 0
fi

sudo install -m 0644 "$TMP" "$UNIT"
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null
sudo systemctl restart "$SERVICE"

sleep 1
echo "--- ${SERVICE}.service ---"
systemctl --no-pager --lines=5 status "$SERVICE" || true
echo "PATH=${UNIT_PATH}"
[ -n "$AGENT_BIN" ] && echo "agent=${AGENT_BIN}"
echo
echo "Readiness (a real agent round trip, not just HTTP 200):"
echo "  cat ~/.cache/orbit-bridge/selfcheck.json"
