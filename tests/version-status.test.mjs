// An upgrade is only real if you can name the build that is running. These tests pin
// the three facts `upgrade.sh` relies on: the version comes from package.json, the
// commit comes from the checkout (not from a caller), and the runtime status file is
// written atomically, without the runner key, with the pid that produced it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
process.env.ORBIT_BASE = 'https://orbit.test';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_status_test';
process.env.ORBIT_AGENT_CMD = 'true';
const bridge = await import('../bridge.mjs');

test('the reported version is package.json, not a hard-coded string', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(bridge.VERSION, pkg.version);
  assert.match(bridge.VERSION, /^\d+\.\d+\.\d+$/);
});

test('the commit is the checkout HEAD, so two builds with one version are distinguishable', () => {
  const head = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(head.status, 0, head.stderr);
  assert.equal(bridge.COMMIT, head.stdout.trim());
  assert.match(bridge.COMMIT, /^[0-9a-f]{40}$/);
});

test('--version works with no configuration and starts no poller', () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const run = spawnSync(process.execPath, [join(ROOT, 'bridge.mjs'), '--version'], {
    env, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`^orbit-bridge ${bridge.VERSION.replace(/\./g, '\\.')}`));
  if (bridge.COMMIT) assert.match(run.stdout, new RegExp(bridge.COMMIT.slice(0, 12)));
});

test('runtime status names the process, the build and the action in flight', () => {
  const cache = mkdtempSync(join(tmpdir(), 'orbit-status-'));
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  try {
    const written = bridge.writeStatus({
      state: 'busy',
      action: { id: 'act_1', action: 'work.execute', started_at: '2026-12-05T12:00:00.000Z' },
    });
    assert.equal(written.pid, process.pid);
    assert.equal(written.version, bridge.VERSION);
    assert.equal(written.commit, bridge.COMMIT);
    assert.equal(written.state, 'busy');

    const back = bridge.readStatus();
    assert.equal(back.pid, process.pid);
    assert.equal(back.state, 'busy');
    assert.equal(back.action.id, 'act_1');
    assert.equal(back.action.action, 'work.execute');
    assert.ok(back.started_at, 'the process start time is recorded');
    assert.ok(back.updated_at, 'the last transition is recorded');

    // The token is the one thing that must never land in a status file.
    const raw = readFileSync(join(cache, 'orbit-bridge', 'status.json'), 'utf8');
    assert.equal(raw.includes('orb_live_status_test'), false);

    // Atomic write: no temporary file is left behind.
    const leftovers = readdirSync(join(cache, 'orbit-bridge')).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);

    const mode = statSync(join(cache, 'orbit-bridge', 'status.json')).mode & 0o777;
    assert.equal(mode, 0o600, 'status is private to the user');
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = saved;
  }
});

test('an idle transition clears the action, so the upgrader stops waiting', () => {
  const cache = mkdtempSync(join(tmpdir(), 'orbit-status-idle-'));
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  try {
    bridge.writeStatus({ state: 'busy', action: { id: 'act_2', action: 'work.plan' } });
    bridge.writeStatus({ state: 'idle', action: null, last_action_at: '2026-12-05T12:01:00.000Z' });
    const back = bridge.readStatus();
    assert.equal(back.state, 'idle');
    assert.equal(back.action, null);
    assert.equal(back.last_action_at, '2026-12-05T12:01:00.000Z');
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = saved;
  }
});
