#!/usr/bin/env bash
# Idempotent systemd install for the Orbit bridge.
# Safe to run repeatedly: rewrites the unit, reloads, enables, and restarts
# exactly one instance. The bridge also takes a per-workspace lock, so a manual
# start cannot create a second poller.
set -euo pipefail

SERVICE="${ORBIT_BRIDGE_SERVICE:-orbit-bridge}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ORBIT_BRIDGE_ENV:-$HOME/.config/orbit-bridge.env}"
RUN_USER="${SUDO_USER:-${USER:-$(id -un)}}"
NODE_BIN="$(command -v node || true)"

[ -n "$NODE_BIN" ] || { echo "node not found on PATH" >&2; exit 1; }
[ -f "$ENV_FILE" ] || {
  echo "missing env file: $ENV_FILE" >&2
  echo "write ORBIT_BASE, ORBIT_ARTIFACT_BRIDGE_TOKEN and ORBIT_AGENT_CMD there first" >&2
  exit 1
}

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
ExecStart=${NODE_BIN} ${DIR}/bridge.mjs
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF

sudo install -m 0644 "$TMP" "$UNIT"
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null
sudo systemctl restart "$SERVICE"

sleep 1
echo "--- ${SERVICE}.service ---"
systemctl --no-pager --lines=5 status "$SERVICE" || true
