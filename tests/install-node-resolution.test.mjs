// `install-service.sh` must resolve a Node the bridge can actually run.
//
// The defect this pins: /usr/bin/node is 18.x on Ubuntu 24.04 while the bridge
// declares Node 20+, and the installer used to take the first `node` on PATH (or the
// first known location) without asking its version. That wrote a unit whose ExecStart
// is a too-old interpreter — "active" for a second, then dead. These tests drive the
// installer's real dry-run path with a controlled ORBIT_NODE_BIN, so they prove the
// resolution rule without touching systemd, a unit file, or the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = join(ROOT, 'install-service.sh');

function fakeNode(dir, version) {
  const path = join(dir, `node-${version}`);
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "-p" ]; then echo ${version}; exit 0; fi\nexit 0\n`);
  chmodSync(path, 0o755);
  return path;
}

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-install-node-'));
  const envFile = join(dir, 'orbit-bridge.env');
  writeFileSync(envFile, [
    'ORBIT_BASE=https://orbit.test',
    'ORBIT_ARTIFACT_BRIDGE_TOKEN=test-token',
    'ORBIT_BRIDGE_WORKER=Test',
    "ORBIT_AGENT_CMD='node agent-hermes.mjs'",
    '',
  ].join('\n'));
  return { dir, envFile };
}

async function dryRun({ nodeBin, dir, envFile, service }) {
  try {
    const { stdout } = await run('bash', [INSTALLER, '--system'], {
      env: {
        ...process.env,
        ORBIT_BRIDGE_DRY_RUN: '1',
        ORBIT_BRIDGE_ENV: envFile,
        ORBIT_BRIDGE_SERVICE: service,
        ORBIT_NODE_BIN: nodeBin,
      },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.code ?? 1, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

const SERVICE = `orbit-bridge-insttest-${process.pid}`;

test('an explicit Node older than 20 is refused, and nothing is written', async () => {
  const { dir, envFile } = workdir();
  const old = fakeNode(dir, '18.19.1');
  const r = await dryRun({ nodeBin: old, dir, envFile, service: SERVICE });
  assert.notEqual(r.code, 0, 'the installer exits non-zero');
  assert.match(r.stderr, /not a Node 20\+ binary/);
  assert.doesNotMatch(r.stdout, /ExecStart=/, 'no unit was emitted');
});

test('a Node 19 is still refused: the boundary is 20, not 18', async () => {
  const { dir, envFile } = workdir();
  const old = fakeNode(dir, '19.9.0');
  const r = await dryRun({ nodeBin: old, dir, envFile, service: SERVICE });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /not a Node 20\+ binary/);
});

test('a Node 20 satisfies the bridge and is pinned in ExecStart', async () => {
  const { dir, envFile } = workdir();
  const node20 = fakeNode(dir, '20.0.0');
  const r = await dryRun({ nodeBin: node20, dir, envFile, service: SERVICE });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^node=${node20.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(v20\\.0\\.0\\)$`, 'm'));
  assert.match(r.stdout, new RegExp(`^ExecStart=${node20.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} .*bridge\\.mjs$`, 'm'));
  assert.match(r.stdout, new RegExp(`^PATH=.*${node20.slice(0, node20.lastIndexOf('/'))}`, 'm'),
    'the pinned node directory is on the unit PATH');
});

// The unit reads the agent binary from the environment file. Preflighting a
// *different* binary (one discovered on PATH) can pass while the unit then fails at
// startup, which is exactly the "installed but not connected" shape this installer
// exists to prevent.
test('an agent path in the env file is what gets checked, not one found on PATH', async () => {
  const { dir, envFile } = workdir();
  const stub = join(dir, 'my-hermes');
  writeFileSync(stub, '#!/bin/sh\nexit 0\n');
  chmodSync(stub, 0o755);
  writeFileSync(envFile, [
    'ORBIT_BASE=https://orbit.test',
    'ORBIT_ARTIFACT_BRIDGE_TOKEN=test-token',
    'ORBIT_BRIDGE_WORKER=Test',
    "ORBIT_AGENT_CMD='node agent-hermes.mjs'",
    `ORBIT_HERMES_BIN='${stub}'`,
    '',
  ].join('\n'));
  const r = await dryRun({ nodeBin: fakeNode(dir, '20.0.0'), dir, envFile, service: SERVICE });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^agent=${stub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
});

test('an env file that names a missing agent fails the preflight', async () => {
  const { dir, envFile } = workdir();
  writeFileSync(envFile, [
    'ORBIT_BASE=https://orbit.test',
    'ORBIT_ARTIFACT_BRIDGE_TOKEN=test-token',
    'ORBIT_BRIDGE_WORKER=Test',
    "ORBIT_AGENT_CMD='node agent-hermes.mjs'",
    `ORBIT_HERMES_BIN='${join(dir, 'does-not-exist')}'`,
    '',
  ].join('\n'));
  const r = await dryRun({ nodeBin: fakeNode(dir, '20.0.0'), dir, envFile, service: SERVICE });
  assert.notEqual(r.code, 0, 'a unit that cannot spawn the agent is not installed');
  assert.match(r.stderr, /agent CLI not found/);
});
