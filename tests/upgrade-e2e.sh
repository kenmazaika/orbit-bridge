#!/usr/bin/env bash
# End-to-end proof for upgrade.sh, on a real systemd user unit and a real HTTP
# round trip (local fake API, local agent stub). Nothing outside $WORK and a
# throwaway unit named orbit-bridge-e2e-$$ is touched; the unit is removed on exit.
#
# Scenario A (the actual user path):
#   a checkout at the older public release (c9caa50) is installed as a user service;
#   `git pull --ff-only` moves the files but the process keeps running old code;
#   ./upgrade.sh must restart it, preserve config, and prove the new build with a
#   real round trip.
# Scenario B: repeated run is a no-op (no restart), --check reports the truth.
# Scenario C: an in-flight action makes the upgrader wait, then refuse without
#   changing anything or restarting the service.
# Scenario D: --rollback returns to the commit that was running and verifies it,
#   even though that release predates version reporting and its installer predates
#   --user/--system.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OLD_RELEASE="${OLD_RELEASE:-c9caa50}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/orbit-upgrade-e2e.XXXXXX")"
SERVICE="orbit-bridge-e2e-$$"
NODE_BIN="$(command -v node)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${SERVICE}.service"
ENV_FILE="$WORK/orbit-bridge.env"
CACHE="$WORK/cache/orbit-bridge"
STATE="$CACHE/upgrade-state.json"
BARE="$WORK/origin.git"
OLD="$WORK/old"
NEW_SHA=""
OLD_PID=""
FROZEN=0

say()  { printf '%s\n' "$*"; }
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }
check() { [ "$1" = "$2" ] || fail "$3 (got '$1', want '$2')"; }
have() { grep -q -- "$1" "$2" || fail "$3 (missing '$1' in $2)"; }

cleanup() {
  local rc=$?
  if [ "$FROZEN" = "1" ] && [ -n "$OLD_PID" ]; then kill -CONT "$OLD_PID" 2>/dev/null || true; fi
  systemctl --user stop "$SERVICE" >/dev/null 2>&1 || true
  systemctl --user disable "$SERVICE" >/dev/null 2>&1 || true
  rm -f "$UNIT"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  if [ -n "${SERVER_PID:-}" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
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

wait_active() {
  local deadline=$(( $(date +%s) + 30 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    [ "$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)" = "active" ] && return 0
    sleep 1
  done
  fail "$SERVICE did not become active"
}
main_pid() { systemctl --user show -p MainPID --value "$SERVICE" 2>/dev/null | tr -d ' '; }
json() { "$NODE_BIN" -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k],j);process.stdout.write(v==null?"":String(v))}catch{}' "$1" "$2"; }

# ---------------------------------------------------------------- fixtures ---
mkdir -p "$WORK/home" "$WORK/hermes" "$WORK/openclaw" "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

# A local bare origin whose master is the release we are upgrading TO.
git clone --quiet --bare "$ROOT" "$BARE"
NEW_SHA="$(git -C "$ROOT" rev-parse HEAD)"
git -C "$BARE" branch -f master "$NEW_SHA" >/dev/null
git -C "$BARE" symbolic-ref HEAD refs/heads/master

# The old install: local master at the old release, upstream still origin/master.
git clone --quiet "$BARE" "$OLD"
git -C "$OLD" checkout --quiet -B master "$OLD_RELEASE"
check "$(git -C "$OLD" rev-parse HEAD)" "$(git -C "$BARE" rev-parse "$OLD_RELEASE")" "old checkout is the old release"

export FAKE_ORBIT_LOG="$WORK/orbit-requests.log"
"$NODE_BIN" "$ROOT/tests/fixtures/fake-orbit.mjs" 0 >"$WORK/port" 2>"$WORK/server.err" &
SERVER_PID=$!
wait_for "fake Orbit port" "$WORK/port"
PORT="$(cat "$WORK/port")"

TOKEN="orb_live_e2e_$(date +%s)_$$"
cat > "$ENV_FILE" <<EOF
ORBIT_BASE=http://127.0.0.1:$PORT
ORBIT_ARTIFACT_BRIDGE_TOKEN=$TOKEN
ORBIT_AGENT_CMD='$NODE_BIN $ROOT/tests/fixtures/agent-ready.mjs'
ORBIT_BRIDGE_WORKER=upgrade-e2e
ORBIT_BRIDGE_INTERVAL_MS=500
XDG_CACHE_HOME=$WORK/cache
HOME=$WORK/home
HERMES_HOME=$WORK/hermes
OPENCLAW_STATE_DIR=$WORK/openclaw
ORBIT_CLEAN_ROOM=1
ORBIT_CLEAN_ROOM_ROOT=$WORK
ORBIT_TEST_ACCOUNT=bridge-upgrade-e2e@cleanroom.invalid
ORBIT_PUBLISH_ENABLED=0
EOF
chmod 600 "$ENV_FILE"
TOKEN_HASH="$(sed -n 's/^ORBIT_ARTIFACT_BRIDGE_TOKEN=//p' "$ENV_FILE" | sha256sum | cut -d' ' -f1)"

# An existing old install: a user unit, as a user would have from the old installer.
cat > "$UNIT" <<EOF
[Unit]
Description=Orbit bridge upgrade e2e
After=network-online.target
[Service]
Type=simple
WorkingDirectory=$OLD
EnvironmentFile=$ENV_FILE
Environment=PATH=$PATH
ExecStart=$NODE_BIN $OLD/bridge.mjs
Restart=always
RestartSec=2
TimeoutStopSec=15
[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable "$SERVICE" >/dev/null
systemctl --user restart "$SERVICE"
wait_active
wait_for "old bridge self-check" "$CACHE/selfcheck.json"
OLD_PID="$(main_pid)"
[ -n "$OLD_PID" ] && [ "$OLD_PID" != "0" ] || fail "old service has no MainPID"
pass "old release installed and running (pid $OLD_PID, $(git -C "$OLD" rev-parse --short HEAD))"

# ------------------------------------------- the documented first hop: pull ---
git -C "$OLD" merge --ff-only --quiet origin/master
check "$(git -C "$OLD" rev-parse HEAD)" "$NEW_SHA" "pull moved the checkout to the new release"
[ -f "$OLD/upgrade.sh" ] || fail "pulled checkout has no upgrade.sh"
check "$(main_pid)" "$OLD_PID" "the running process still runs old code after the pull"
pass "git pull --ff-only changed files without restarting the service"

# --------------------------------------------------- A: the upgrade itself ---
say ""
say "--- upgrade ---"
set +e
"$OLD/upgrade.sh" --service "$SERVICE" --env "$ENV_FILE" --timeout 60 >"$WORK/upgrade.log" 2>&1
RC=$?
set -e
cat "$WORK/upgrade.log"
check "$RC" "0" "upgrade exited 0 (see $WORK/upgrade.log)"
have "(0.2.1 -> 0.3.0)" "$WORK/upgrade.log" "upgrade reports the real transition"
have "round trip  ok" "$WORK/upgrade.log" "upgrade proves a real round trip"
have "processes   1" "$WORK/upgrade.log" "upgrade proves a single process"

NEW_PID="$(main_pid)"
[ "$NEW_PID" != "$OLD_PID" ] || fail "the service was not restarted (same pid $NEW_PID)"
check "$(json "$CACHE/status.json" commit)" "$NEW_SHA" "running status names the new commit"
check "$(json "$CACHE/status.json" version)" "0.3.0" "running status names the new version"
check "$(json "$CACHE/status.json" pid)" "$NEW_PID" "status belongs to the running process"
check "$(json "$CACHE/status.json" state)" "idle" "service is idle after the upgrade"
check "$(json "$CACHE/selfcheck.json" ok)" "true" "new process completed its round trip"
check "$(json "$CACHE/selfcheck.json" pid)" "$NEW_PID" "round trip belongs to the new process"
check "$(json "$CACHE/selfcheck.json" version)" "0.3.0" "round trip records the new version"
check "$(systemctl --user show -p WorkingDirectory --value "$SERVICE")" "$OLD" "WorkingDirectory preserved"
check "$(systemctl --user show -p FragmentPath --value "$SERVICE")" "$UNIT" "same user unit (mode preserved)"
check "$(sed -n 's/^ORBIT_ARTIFACT_BRIDGE_TOKEN=//p' "$ENV_FILE" | sha256sum | cut -d' ' -f1)" "$TOKEN_HASH" "runner key preserved byte-for-byte"
check "$(stat -c '%a' "$ENV_FILE")" "600" "env file permissions preserved"
check "$(json "$STATE" status)" "verified" "upgrade state records a verified run"
check "$(json "$STATE" from_commit)" "$(git -C "$OLD" rev-parse "$OLD_RELEASE")" "rollback target is the running build"
check "$(json "$STATE" to_commit)" "$NEW_SHA" "upgrade state names the new build"
grep -q 'POST /api/v1/connections/readiness' "$FAKE_ORBIT_LOG" || fail "the restarted bridge posted readiness"
pass "A: upgraded, version-verified, round-trip verified, config and one-unit mode preserved"

# ------------------------------------------------ B: a repeat is a no-op ----
say ""
say "--- repeat ---"
set +e
"$OLD/upgrade.sh" --service "$SERVICE" --env "$ENV_FILE" --timeout 60 >"$WORK/repeat.log" 2>&1
RC=$?
set -e
cat "$WORK/repeat.log"
check "$RC" "0" "repeat exited 0"
have "Already current" "$WORK/repeat.log" "repeat says already current"
have "Nothing was changed or restarted" "$WORK/repeat.log" "repeat did not bounce the service"
check "$(main_pid)" "$NEW_PID" "repeat kept the same PID"
pass "B: a current install is not restarted"

# ------------------------------------------------------- C: --check truth ---
say ""
say "--- check ---"
set +e
"$OLD/upgrade.sh" --check --service "$SERVICE" --env "$ENV_FILE" >"$WORK/check.log" 2>&1
RC=$?
set -e
cat "$WORK/check.log"
check "$RC" "0" "--check exited 0"
have "already at the target commit" "$WORK/check.log" "--check reports current"
have "action      idle" "$WORK/check.log" "--check reports idle"
pass "C: --check reports without changing anything"

# ------------------------------------- D: in-flight action refuses safely ----
say ""
say "--- in-flight refusal ---"
# Freeze the bridge, then describe it as busy. This is the same state a real
# Work turn produces, without needing a full action implementation in the fake API.
kill -STOP "$NEW_PID"
FROZEN=1
"$NODE_BIN" -e '
  const fs = require("fs");
  const [file, pid] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    pid: Number(pid), version: "0.3.0", state: "busy",
    action: { id: "act_e2e", action: "work.execute", started_at: new Date().toISOString() },
    started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }, null, 2) + "\n");
' "$CACHE/status.json" "$NEW_PID"

set +e
"$OLD/upgrade.sh" --check --service "$SERVICE" --env "$ENV_FILE" >"$WORK/busy-check.log" 2>&1
RC=$?
set -e
cat "$WORK/busy-check.log"
check "$RC" "0" "busy --check exited 0"
have "busy: work.execute act_e2e" "$WORK/busy-check.log" "--check reports the in-flight action"

# Move the remote forward so the upgrade has something to do; it must wait for the
# action and then refuse before touching files or restarting.
git clone --quiet "$BARE" "$WORK/bumper"
(
  cd "$WORK/bumper"
  git checkout --quiet master
  printf '\n<!-- e2e release bump -->\n' >> README.md
  git -c user.name=e2e -c user.email=e2e@example.invalid commit --quiet -am "e2e: release bump"
  git push --quiet origin master
)
HEAD_AT_REFUSAL="$(git -C "$OLD" rev-parse HEAD)"
set +e
"$OLD/upgrade.sh" --service "$SERVICE" --env "$ENV_FILE" --wait 2 --timeout 30 >"$WORK/busy.log" 2>&1
RC=$?
set -e
cat "$WORK/busy.log"
check "$RC" "3" "upgrade refused with exit 3 while an action was running"
have "still running after 2s" "$WORK/busy.log" "the refusal names the wait"
check "$(git -C "$OLD" rev-parse HEAD)" "$HEAD_AT_REFUSAL" "the checkout was not changed"
check "$(main_pid)" "$NEW_PID" "the service was not restarted"
kill -CONT "$NEW_PID"
FROZEN=0
"$NODE_BIN" -e '
  const fs = require("fs");
  const [file, pid] = process.argv.slice(1);
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  j.state = "idle"; j.action = null; j.pid = Number(pid);
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
' "$CACHE/status.json" "$NEW_PID"
pass "D: an in-flight action blocks the upgrade before any change, accurately"

# ------------------------------------------------------------- E: rollback ---
say ""
say "--- rollback ---"
set +e
"$OLD/upgrade.sh" --rollback --service "$SERVICE" --env "$ENV_FILE" --timeout 60 >"$WORK/rollback.log" 2>&1
RC=$?
set -e
cat "$WORK/rollback.log"
check "$RC" "0" "rollback exited 0"
have "ROLLED BACK" "$WORK/rollback.log" "rollback reports the direction"
have "predates runtime version reporting" "$WORK/rollback.log" "rollback is honest about an older build"
check "$(git -C "$OLD" rev-parse HEAD)" "$(git -C "$OLD" rev-parse "$OLD_RELEASE")" "rollback reset the checkout to the running build"
ROLL_PID="$(main_pid)"
[ "$ROLL_PID" != "$NEW_PID" ] || fail "rollback did not restart the service"
check "$(json "$CACHE/selfcheck.json" ok)" "true" "rolled-back build completed a real round trip"
check "$(json "$STATE" status)" "rolled_back" "state records the rollback"
check "$(json "$CACHE/status.json" commit)" "" "old build has no status file (as expected)"
pass "E: rolled back to the build that was running, reinstalled and verified"

say ""
say "ALL E2E CHECKS PASSED"
