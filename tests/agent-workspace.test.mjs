// The Orbit turn must run in the agent's own workspace, not the bridge's cwd.
//
// The staging failure this guards: the adapter called `openclaw agent exec` with no
// --cwd, so OpenClaw ran in the bridge's working directory. A request that referred
// to a file the agent already had ("turn the plan we worked on into an artifact")
// searched the wrong tree and correctly reported the material missing. Hermes had the
// same gap: no --in, so it ran in the bridge cwd.
//
// These are process-level assertions against the real adapters with a shim binary, so
// they prove the exact argv the runtime is invoked with, without calling a model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function shim(dir) {
  const file = join(dir, 'agent-shim.sh');
  writeFileSync(file, '#!/bin/sh\nprintf "%s" "$*" > "$SHIM_LOG"\nprintf "%s" "${OPENCLAW_STATE_DIR-<unset>}" > "${SHIM_ENV_LOG:-/dev/null}"\nprintf \'{"reply":"ok"}\'\n');
  chmodSync(file, 0o755);
  return file;
}

function runAdapter(adapter, { env, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, adapter)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

function baseEnv(dir, extra = {}) {
  // A disposable HOME/workspace is not isolation by itself: build the whole
  // runtime tree under the clean-room root and let the adapter preflight prove
  // it. Nothing runtime-related is copied from this process's environment.
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(dir, 'tmp'), { recursive: true });
  return cleanRoomEnv({
    root: dir,
    home,
    identity: `agent-workspace-${basename(dir)}@cleanroom.invalid`,
    env: process.env,
    overrides: { SHIM_LOG: join(dir, 'argv.txt'), ...extra },
  });
}

test('openclaw: runs in the workspace named by ORBIT_OPENCLAW_WORKSPACE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocws-'));
  const ws = join(dir, 'agent-workspace');
  mkdirSync(ws, { recursive: true });
  const env = baseEnv(dir, { ORBIT_OPENCLAW_WORKSPACE: ws, ORBIT_OPENCLAW_BIN: shim(dir) });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, /^agent exec /);
  assert.match(argv, /--cwd /, `expected --cwd in: ${argv}`);
  assert.match(argv, new RegExp(`--cwd ${ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`), argv);
});

test('openclaw: resolves the workspace from openclaw.json when no override is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-occfg-'));
  const ws = join(dir, 'main-workspace');
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(dir, 'home', '.openclaw'), { recursive: true });
  writeFileSync(join(dir, 'home', '.openclaw', 'openclaw.json'), JSON.stringify({
    agents: { defaults: { workspace: '/nope/default' }, entries: { main: { workspace: ws } } },
  }));
  const env = baseEnv(dir, { ORBIT_OPENCLAW_BIN: shim(dir) });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, new RegExp(`--cwd ${ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`), argv);
});

test('openclaw: expands a ${VAR} workspace from the environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocexp-'));
  const ws = join(dir, 'vault-workspace');
  mkdirSync(ws, { recursive: true });
  const env = baseEnv(dir, {
    ORBIT_OPENCLAW_BIN: shim(dir), VAULT_ROOT: dir, ORBIT_OPENCLAW_WORKSPACE: '${VAULT_ROOT}/vault-workspace',
  });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, new RegExp(`--cwd ${ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`), argv);
});

test('openclaw: a missing workspace is not passed as a literal cwd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocmiss-'));
  const env = baseEnv(dir, {
    ORBIT_OPENCLAW_BIN: shim(dir), ORBIT_OPENCLAW_WORKSPACE: join(dir, 'does-not-exist'),
  });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(readFileSync(env.SHIM_LOG, 'utf8'), /--cwd/);
});

test('openclaw: an inherited per-call OPENCLAW_STATE_DIR is dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocstate-'));
  const env = baseEnv(dir, {
    ORBIT_OPENCLAW_BIN: shim(dir),
    SHIM_ENV_LOG: join(dir, 'state-dir.txt'),
    OPENCLAW_STATE_DIR: join(tmpdir(), 'openclaw-agent-exec-abc123'),
  });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(env.SHIM_ENV_LOG, 'utf8'), '<unset>',
    'the agent must not inherit a throwaway exec-shell state dir');
});

test('openclaw: an explicitly configured OPENCLAW_STATE_DIR survives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocstate-'));
  const state = join(dir, 'real-state');
  mkdirSync(state, { recursive: true });
  const env = baseEnv(dir, {
    ORBIT_OPENCLAW_BIN: shim(dir),
    SHIM_ENV_LOG: join(dir, 'state-dir.txt'),
    OPENCLAW_STATE_DIR: state,
  });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(env.SHIM_ENV_LOG, 'utf8'), state);
});

test('openclaw: ORBIT_OPENCLAW_STATE_DIR is passed as --state-dir and the temp one is dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-ocstate-'));
  const state = join(dir, 'bridge-state');
  mkdirSync(state, { recursive: true });
  const env = baseEnv(dir, {
    ORBIT_OPENCLAW_BIN: shim(dir),
    SHIM_ENV_LOG: join(dir, 'state-dir.txt'),
    ORBIT_OPENCLAW_STATE_DIR: state,
    OPENCLAW_STATE_DIR: join(tmpdir(), 'openclaw-agent-exec-xyz789'),
  });
  const r = await runAdapter('agent-openclaw.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, new RegExp(`--state-dir ${state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`), argv);
  assert.equal(readFileSync(env.SHIM_ENV_LOG, 'utf8'), '<unset>');
});

test('hermes: runs with --in in the agent workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-hws-'));
  const ws = join(dir, 'agent-workspace');
  mkdirSync(ws, { recursive: true });
  const env = baseEnv(dir, { ORBIT_HERMES_WORKSPACE: ws, ORBIT_HERMES_BIN: shim(dir) });
  const r = await runAdapter('agent-hermes.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, new RegExp(`^--in ${ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -z `), argv);
  assert.match(argv, /--cli$/);
});

test('hermes: defaults to HOME when no workspace override is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-hhome-'));
  const env = baseEnv(dir, { ORBIT_HERMES_BIN: shim(dir) });
  const r = await runAdapter('agent-hermes.mjs', { env, stdin: 'hello' });
  assert.equal(r.code, 0, r.err);
  const argv = readFileSync(env.SHIM_LOG, 'utf8');
  assert.match(argv, new RegExp(`^--in ${env.HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -z `), argv);
});
