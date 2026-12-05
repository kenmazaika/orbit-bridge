// Permanent regression coverage for clean-room runtime isolation.
//
// The incident: a harness created a disposable HOME and workspace, then spawned
// the real `hermes` CLI with the operator's HERMES_HOME inherited from its own
// environment. Eight test sessions landed in the live session store. A fresh
// working directory is not isolation; only resolved runtime state is.
//
// These tests prove, at the process boundary:
//   - a misconfigured clean-room run is refused BEFORE the agent binary is spawned
//   - the refusal names the runtime path and the personal location it resolves to
//   - a correctly configured run passes and the agent is invoked
//   - the guard covers Hermes AND OpenClaw, session databases, CLI config,
//     bridge credentials, endpoints and the test account identity
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CleanRoomRefused, adapterIsolationViolations, assertCleanRoom, cleanRoomEnv,
  evaluateCleanRoom, personalLocations, preflight, realHome, resolveRuntimeState,
} from '../lib/clean-room.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'bin', 'orbit-clean-room.mjs');

function tempRoot(prefix = 'orbit-clean-isolation-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  return dir;
}

/** A stand-in operator home, with every live location a clean room must not reach. */
function fakeOperatorHome() {
  const home = mkdtempSync(join(tmpdir(), 'orbit-operator-home-'));
  for (const dir of [
    '.hermes', '.hermes/sessions', '.hermes/profiles', '.openclaw', '.openclaw/state',
    '.openclaw/agents/main/agent', '.openclaw/workspace/state', '.config/orbit',
  ]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, '.hermes', 'state.db'), 'live session db');
  writeFileSync(join(home, '.hermes', 'memory_store.db'), 'live memory');
  writeFileSync(join(home, '.hermes', '.env'), 'DEEPSEEK_API_KEY=personal-provider-key\n');
  writeFileSync(join(home, '.openclaw', 'state', 'openclaw.sqlite'), 'live agent db');
  writeFileSync(join(home, '.config', 'orbit', 'config.json'), '{"baseUrl":"https://orbit.notesfromtheloop.com","token":"orb_live_personal"}');
  writeFileSync(
    join(home, '.config', 'orbit-bridge.env'),
    `ORBIT_BASE=https://orbit.notesfromtheloop.com
ORBIT_ARTIFACT_BRIDGE_TOKEN=orb_live_personal_bridge_token
`,
  );
  return home;
}

function shim(dir) {
  const file = join(dir, 'agent-shim.sh');
  writeFileSync(file, '#!/bin/sh\nprintf "%s" "$*" > "$SHIM_LOG"\nprintf \'{"reply":"ok"}\'\n');
  chmodSync(file, 0o755);
  return file;
}

function runAdapter(adapter, env, stdin = 'hello') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, adapter)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

function isolatedEnv(root, operatorHome, extra = {}) {
  const env = cleanRoomEnv({
    root,
    home: join(root, 'home'),
    identity: 'ken+cleanroom@example.invalid',
    env: process.env,
    overrides: { SHIM_LOG: join(root, 'argv.txt'), ...extra },
  });
  env.ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION = '1';
  return env;
}

// ---------------------------------------------------------------- resolution ---

test('personal locations are derived from the real home, not from $HOME', () => {
  const home = fakeOperatorHome();
  const saved = process.env.HOME;
  try {
    process.env.HOME = '/tmp/not-the-real-home';
    const paths = personalLocations({ home }).map((p) => p.path);
    assert.ok(paths.includes(join(home, '.hermes')));
    assert.ok(paths.includes(join(home, '.hermes', 'state.db')));
    assert.ok(paths.includes(join(home, '.openclaw', 'state', 'openclaw.sqlite')));
    assert.ok(paths.includes(join(home, '.config', 'orbit')));
  } finally {
    process.env.HOME = saved;
  }
});

test('cleanRoomEnv inherits provider keys but never runtime state', () => {
  const root = tempRoot();
  const parent = {
    PATH: '/usr/bin', LANG: 'C',
    DEEPSEEK_API_KEY: 'sk-provider',
    HERMES_HOME: '/home/operator/.hermes',
    OPENCLAW_STATE_DIR: '/home/operator/.openclaw',
    ORBIT_TOKEN: 'orb_live_personal',
    ORBIT_ARTIFACT_BRIDGE_TOKEN: 'orb_live_personal_bridge_token',
    ORBIT_CONFIG: '/home/operator/.config/orbit/config.json',
    HOME: '/home/operator',
  };
  const env = cleanRoomEnv({ root, identity: 'ken+cleanroom@example.invalid', env: parent });
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-provider', 'provider auth is the narrow, permitted inheritance');
  assert.equal(env.HERMES_HOME, join(root, 'home', '.hermes'));
  assert.equal(env.OPENCLAW_STATE_DIR, join(root, 'home', '.openclaw'));
  assert.equal(env.HOME, join(root, 'home'));
  for (const key of ['ORBIT_TOKEN', 'ORBIT_ARTIFACT_BRIDGE_TOKEN']) {
    assert.equal(env[key], undefined, `${key} is runtime state and must not be inherited`);
  }
  assert.notEqual(env.ORBIT_CONFIG, parent.ORBIT_CONFIG);
  assert.equal(env.ORBIT_CLEAN_ROOM_ROOT, root);
  assert.equal(env.ORBIT_TEST_ACCOUNT, 'ken+cleanroom@example.invalid');
});

test('a fully isolated environment passes preflight', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator, { ORBIT_BASE: 'https://orbit-cloud-staging.example.com' });
  const result = preflight(env, { root, home: operator, inheritedEnv: { HERMES_HOME: join(operator, '.hermes') } });
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
});

// ------------------------------------------------------------------ refusals ---

test('the incident is refused: a disposable HOME with an inherited personal HERMES_HOME', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  env.HERMES_HOME = join(operator, '.hermes'); // inherited from the operator's shell
  const result = preflight(env, { root, home: operator, inheritedEnv: { HERMES_HOME: join(operator, '.hermes') } });
  assert.equal(result.ok, false);
  const checks = result.violations.map((v) => v.check);
  for (const expected of ['hermes-home', 'hermes-sessions', 'hermes-state-db', 'hermes-memory-db']) {
    assert.ok(checks.includes(expected), `expected ${expected} in ${checks.join(',')}`);
  }
  const stateDb = result.violations.find((v) => v.check === 'hermes-state-db');
  assert.equal(stateDb.path, join(operator, '.hermes', 'state.db'));
  assert.match(stateDb.reason, /live Hermes session database/i);
});

test('a symlinked clean-room home that resolves into the live store is refused', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const link = join(root, 'home-link');
  symlinkSync(join(operator, '.hermes'), link);
  const env = isolatedEnv(root, operator);
  env.HERMES_HOME = link;
  const result = preflight(env, { root, home: operator, inheritedEnv: { HERMES_HOME: join(operator, '.hermes') } });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'hermes-home'),
    'the real path, not the disposable name, decides isolation');
});

test('OpenClaw state and its session database are checked', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  env.OPENCLAW_STATE_DIR = join(operator, '.openclaw');
  const result = preflight(env, { root, home: operator, inheritedEnv: { OPENCLAW_STATE_DIR: join(operator, '.openclaw') } });
  assert.equal(result.ok, false);
  const checks = result.violations.map((v) => v.check);
  assert.ok(checks.includes('openclaw-state'));
  assert.ok(checks.includes('openclaw-state-db'));
  assert.ok(checks.includes('openclaw-agent-store'));
});

test('the orbit CLI config and bridge credentials are checked', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  env.ORBIT_CONFIG = join(operator, '.config', 'orbit', 'config.json');
  env.ORBIT_BRIDGE_ENV = join(operator, '.config', 'orbit-bridge.env');
  env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_personal_bridge_token';
  env.ORBIT_TOKEN = 'orb_live_personal';
  const result = preflight(env, { root, home: operator, inheritedEnv: {} });
  assert.equal(result.ok, false);
  const checks = result.violations.map((v) => v.check);
  assert.ok(checks.includes('cli-config'));
  assert.ok(checks.includes('bridge-credentials'));
  const credentialViolations = result.violations.filter((v) => v.check === 'bridge-credentials');
  assert.ok(credentialViolations.some((v) => /operator/i.test(v.reason)));
});

test('a workspace outside the root is refused', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator, { ORBIT_HERMES_WORKSPACE: operator, ORBIT_OPENCLAW_WORKSPACE: operator });
  const result = preflight(env, { root, home: operator, inheritedEnv: {} });
  assert.equal(result.ok, false);
  const checks = result.violations.map((v) => v.check);
  assert.ok(checks.includes('hermes-workspace'));
  assert.ok(checks.includes('openclaw-workspace'));
});

test('a root under the live Hermes home is not a clean room', () => {
  const operator = fakeOperatorHome();
  const root = join(operator, '.hermes', 'scratch');
  mkdirSync(join(root, 'home'), { recursive: true });
  const env = isolatedEnv(root, operator);
  const result = preflight(env, { root, home: operator, inheritedEnv: { HERMES_HOME: join(operator, '.hermes') } });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'hermes-home'));
});

test('production endpoints are refused unless the final-acceptance flag is explicit', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator, { ORBIT_BASE: 'https://orbit.notesfromtheloop.com' });
  delete env.ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION;
  const result = preflight(env, { root, home: operator, inheritedEnv: {}, allowProductionEndpoint: false });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'endpoint'));
  const allowed = preflight(env, { root, home: operator, inheritedEnv: {}, allowProductionEndpoint: true });
  assert.equal(allowed.ok, true, JSON.stringify(allowed.violations));
});

test('the endpoint the run calls must match the declared clean-room endpoint', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator, {
    ORBIT_BASE: 'https://orbit.notesfromtheloop.com',
    ORBIT_CLEAN_ROOM_ENDPOINT: 'https://orbit-cloud-staging.example.com',
  });
  const result = preflight(env, { root, home: operator, inheritedEnv: {}, allowProductionEndpoint: true });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'endpoint' && /does not match/.test(v.reason)));
});

test('a missing root, identity, or a personal identity is refused', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  delete env.ORBIT_CLEAN_ROOM_ROOT;
  delete env.ORBIT_TEST_ACCOUNT;
  let result = preflight(env, { root: '', home: operator, inheritedEnv: {} });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'root'));
  assert.ok(result.violations.some((v) => v.check === 'identity'));

  env.ORBIT_CLEAN_ROOM_ROOT = root;
  env.ORBIT_TEST_ACCOUNT = 'operator@example.com';
  result = preflight(env, { root, home: operator, inheritedEnv: {}, operatorIdentities: ['operator@example.com'] });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.check === 'identity' && /operator identity/.test(v.reason)));
});

test('assertCleanRoom throws a typed refusal carrying every violation', () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  env.HERMES_HOME = join(operator, '.hermes');
  assert.throws(
    () => assertCleanRoom(env, { root, home: operator, inheritedEnv: { HERMES_HOME: join(operator, '.hermes') } }),
    (error) => {
      assert.ok(error instanceof CleanRoomRefused);
      assert.equal(error.exitCode, 78);
      assert.ok(error.violations.length >= 1);
      assert.match(error.message, /refused before launching/);
      return true;
    },
  );
});

// -------------------------------------------------------------- adapter gate ---

test('hermes adapter refuses the incident before spawning anything', async () => {
  const root = tempRoot();
  const env = isolatedEnv(root, fakeOperatorHome(), { ORBIT_HERMES_BIN: shim(root) });
  env.HERMES_HOME = join(realHome(), '.hermes'); // the exact inherited value from the incident
  const r = await runAdapter('agent-hermes.mjs', env);
  assert.equal(r.code, 78, `expected a typed refusal, got ${r.code}: ${r.err}`);
  assert.match(r.err, /clean-room refused before launching/);
  assert.match(r.err, /hermes-home/);
  assert.match(r.err, /\.hermes/);
  assert.equal(existsSync(join(root, 'argv.txt')), false, 'the agent binary must not have been invoked');
});

test('openclaw adapter refuses a personal state dir before spawning anything', async () => {
  const root = tempRoot();
  const env = isolatedEnv(root, fakeOperatorHome(), { ORBIT_OPENCLAW_BIN: shim(root) });
  env.OPENCLAW_STATE_DIR = join(realHome(), '.openclaw');
  const r = await runAdapter('agent-openclaw.mjs', env);
  assert.equal(r.code, 78, `expected a typed refusal, got ${r.code}: ${r.err}`);
  assert.match(r.err, /openclaw-state/);
  assert.equal(existsSync(join(root, 'argv.txt')), false, 'the agent binary must not have been invoked');
});

test('a replaced HOME without a clean-room declaration is refused', async () => {
  const root = tempRoot();
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), ORBIT_HERMES_BIN: shim(root), SHIM_LOG: join(root, 'argv.txt') };
  const r = await runAdapter('agent-hermes.mjs', env);
  assert.equal(r.code, 78);
  assert.match(r.err, /clean-room-declaration/);
  assert.equal(existsSync(join(root, 'argv.txt')), false);
});

test('a correctly configured clean room runs and invokes the agent', async () => {
  const root = tempRoot();
  const env = isolatedEnv(root, fakeOperatorHome(), { ORBIT_HERMES_BIN: shim(root) });
  const r = await runAdapter('agent-hermes.mjs', env);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(join(root, 'argv.txt')), 'the agent ran in the isolated room');

  const root2 = tempRoot();
  const env2 = isolatedEnv(root2, fakeOperatorHome(), { ORBIT_OPENCLAW_BIN: shim(root2) });
  const r2 = await runAdapter('agent-openclaw.mjs', env2);
  assert.equal(r2.code, 0, r2.err);
  assert.ok(existsSync(join(root2, 'argv.txt')));
});

test('adapterIsolationViolations leaves an ordinary operator process alone', () => {
  assert.deepEqual(adapterIsolationViolations({ HOME: realHome(), PATH: '/usr/bin' }, { home: realHome() }), []);
});

test('the bridge entry point refuses a replaced HOME before it can poll or run a self-check', async () => {
  const root = tempRoot();
  const env = { PATH: process.env.PATH, HOME: join(root, 'home') };
  const r = await runAdapter('bridge.mjs', env);
  assert.equal(r.code, 78, `${r.err}\n${r.out}`);
  assert.match(r.err, /clean-room-declaration/);
});

// ------------------------------------------------------------------- CLI gate ---

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('the preflight CLI exits 78 with machine-readable violations for the incident', async () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator, { ORBIT_HERMES_BIN: shim(root) });
  env.HERMES_HOME = join(operator, '.hermes');
  const r = await runCli(['preflight', '--root', root, '--identity', 'ken+cleanroom@example.invalid', '--json'], env);
  assert.equal(r.code, 78, r.err);
  const report = JSON.parse(r.out);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.check === 'hermes-home'));
});

test('the preflight CLI exits 0 for a correctly configured room', async () => {
  const root = tempRoot();
  const operator = fakeOperatorHome();
  const env = isolatedEnv(root, operator);
  const r = await runCli(['preflight', '--root', root, '--identity', 'ken+cleanroom@example.invalid', '--json'], env);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const report = JSON.parse(r.out);
  assert.equal(report.ok, true, JSON.stringify(report.violations));
});
