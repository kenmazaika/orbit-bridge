#!/usr/bin/env bash
# Fresh-install proof: a clean clone, a real user unit, the real installer, and the
# installer's own round-trip verification. Then prove the first upgrade run is a
# harmless no-op. Nothing outside $WORK and the throwaway unit is touched.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/orbit-fresh-e2e.XXXXXX")"
SERVICE="orbit-bridge-fresh-$$"
NODE_BIN="$(command -v node)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${SERVICE}.service"
ENV_FILE="$WORK/orbit-bridge.env"
CACHE="$WORK/cache/orbit-bridge"
FRESH="$WORK/fresh"

say()  { printf '%s\n' "$*"; }
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
check() { [ "$1" = "$2" ] || fail "$3 (got '$1', want '$2')"; }
have() { grep -q -- "$1" "$2" || fail "$3 (missing '$1' in $2)"; }
json() { "$NODE_BIN" -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],j);process.stdout.write(v==null?"":String(v))}catch{}' "$1" "$2"; }

cleanup() {
  local rc=$?
  systemctl --user stop "$SERVICE" >/dev/null 2>&1 || true
  systemctl --user disable "$SERVICE" >/dev/null 2>&1 || true
  rm -f "$UNIT"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true
  if [ "${E2E_KEEP:-0}" = "1" ] || [ "$rc" != "0" ]; then
    printf 'workdir kept: %s\n' "$WORK" >&2
  else
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

wait_for() {
  local what="$1" file="$2" deadline=$(( $(date +%s) + 60 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    [ -s "$file" ] && return 0
    sleep 1
  done
  fail "timed out waiting for $what ($file)"
}
main_pid() { systemctl --user show -p MainPID --value "$SERVICE" 2>/dev/null | tr -d ' '; }

mkdir -p "$WORK/home" "$WORK/hermes" "$WORK/openclaw" "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

# The new release, fetched the way a new user does: a clone of the public repo.
git clone --quiet --bare "$ROOT" "$WORK/origin.git"
git -C "$WORK/origin.git" symbolic-ref HEAD refs/heads/fix/verified-upgrade
git clone --quiet "$WORK/origin.git" "$FRESH"

export FAKE_ORBIT_LOG="$WORK/orbit-requests.log"
"$NODE_BIN" "$ROOT/tests/fixtures/fake-orbit.mjs" 0 >"$WORK/port" 2>"$WORK/server.err" &
SERVER_PID=$!
wait_for "fake Orbit port" "$WORK/port"
PORT="$(cat "$WORK/port")"

cat > "$ENV_FILE" <<EOF
ORBIT_BASE=http://127.0.0.1:$PORT
ORBIT_ARTIFACT_BRIDGE_TOKEN=orb_live_fresh_$(date +%s)_$$
ORBIT_AGENT_CMD='$NODE_BIN $ROOT/tests/fixtures/agent-ready.mjs'
ORBIT_BRIDGE_WORKER=fresh-e2e
ORBIT_BRIDGE_INTERVAL_MS=500
XDG_CACHE_HOME=$WORK/cache
HOME=$WORK/home
HERMES_HOME=$WORK/hermes
OPENCLAW_STATE_DIR=$WORK/openclaw
ORBIT_CLEAN_ROOM=1
ORBIT_CLEAN_ROOM_ROOT=$WORK
ORBIT_TEST_ACCOUNT=bridge-fresh-e2e@cleanroom.invalid
ORBIT_PUBLISH_ENABLED=0
EOF
chmod 600 "$ENV_FILE"
TOKEN_HASH="$(sed -n 's/^ORBIT_ARTIFACT_BRIDGE_TOKEN=//p' "$ENV_FILE" | sha256sum | cut -d' ' -f1)"

say "--- fresh install ---"
set +e
ORBIT_BRIDGE_SERVICE="$SERVICE" ORBIT_BRIDGE_ENV="$ENV_FILE" \
  "$FRESH/install-service.sh" --user >"$WORK/install.log" 2>&1
RC=$?
set -e
cat "$WORK/install.log"
check "$RC" "0" "install-service.sh exited 0 (see $WORK/install.log)"
have "round trip verified:" "$WORK/install.log" "installer proves a real round trip"
have "bridge=orbit-bridge 0.3.0" "$WORK/install.log" "installer prints the installed version"
have "active=active" "$WORK/install.log" "installer verifies the unit stayed up"

PID="$(main_pid)"
[ -n "$PID" ] && [ "$PID" != "0" ] || fail "fresh service has no MainPID"
check "$(systemctl --user is-active "$SERVICE")" "active" "fresh service is active"
check "$(systemctl --user is-enabled "$SERVICE" 2>/dev/null || true)" "enabled" "fresh service is enabled"
check "$(json "$CACHE/status.json" commit)" "$(git -C "$FRESH" rev-parse HEAD)" "status names the cloned commit"
check "$(json "$CACHE/status.json" version)" "0.3.0" "status names the release"
check "$(json "$CACHE/status.json" pid)" "$PID" "status belongs to the running process"
check "$(json "$CACHE/selfcheck.json" ok)" "true" "fresh round trip succeeded"
check "$(json "$CACHE/selfcheck.json" pid)" "$PID" "round trip belongs to the running process"
check "$(pgrep -f -- "$FRESH/bridge.mjs" | wc -l | tr -d ' ')" "1" "exactly one bridge process"
check "$(stat -c '%a' "$ENV_FILE")" "600" "env file stays private"
pass "fresh install: one unit, one process, verified version and real round trip"

say ""
say "--- first upgrade run on a fresh install ---"
set +e
"$FRESH/upgrade.sh" --service "$SERVICE" --env "$ENV_FILE" >"$WORK/upgrade.log" 2>&1
RC=$?
set -e
cat "$WORK/upgrade.log"
check "$RC" "0" "upgrade.sh exited 0 on a fresh install"
have "Already current" "$WORK/upgrade.log" "upgrade says already current"
have "Nothing was changed or restarted" "$WORK/upgrade.log" "upgrade did not bounce a healthy install"
check "$(main_pid)" "$PID" "PID unchanged"
check "$(sed -n 's/^ORBIT_ARTIFACT_BRIDGE_TOKEN=//p' "$ENV_FILE" | sha256sum | cut -d' ' -f1)" "$TOKEN_HASH" "token unchanged"
pass "fresh install is recognised as current; no restart"

say ""
say "--- a broken agent is reported, not claimed as success ---"
systemctl --user stop "$SERVICE"
sed -i "s|^ORBIT_AGENT_CMD=.*|ORBIT_AGENT_CMD='false'|" "$ENV_FILE"
set +e
ORBIT_BRIDGE_SERVICE="$SERVICE" ORBIT_BRIDGE_ENV="$ENV_FILE" \
  "$FRESH/install-service.sh" --user >"$WORK/broken.log" 2>&1
RC=$?
set -e
cat "$WORK/broken.log"
check "$RC" "1" "a failed round trip fails the install"
have "round trip FAILED" "$WORK/broken.log" "the failure is named"
have "config and credentials were kept" "$WORK/broken.log" "the report says what was kept"
pass "a broken agent is reported as a failed round trip, not as installed"

say ""
say "ALL FRESH-INSTALL CHECKS PASSED"
