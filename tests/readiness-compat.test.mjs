// Self-hosted compatibility: the bridge talks to the SHARED core worker, which
// predates the readiness route on older installs. A deployment that cannot store a
// readiness report must still poll and execute work — readiness is evidence, not a
// prerequisite for the queue. These tests run the real bridge process against a
// worker shaped like the shared one: JSON only under /api/v1 and a 404 for an
// unknown route (the pre-fix self-hosted worker had no /connections/readiness).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, '..', 'bridge.mjs');

function bridgeEnv(extra = {}) {
  // A disposable HOME alone is not isolation: since the clean-room guard landed,
  // a run with a replaced HOME must declare a root and keep every runtime path
  // inside it. Build that tree explicitly instead of inheriting the operator's.
  const root = mkdtempSync(join(tmpdir(), 'orbit-compat-room-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  return cleanRoomEnv({
    root,
    home,
    identity: `compat-${basename(root)}@cleanroom.invalid`,
    env: process.env,
    overrides: {
      ORBIT_ARTIFACT_BRIDGE_TOKEN: 'test-token',
      ORBIT_AGENT_CMD: `${process.execPath} -e "process.stdout.write(JSON.stringify({reply:'ready'}))"`,
      ORBIT_BRIDGE_BOOT_STATE: join(home, '.local', 'state', 'orbit-bridge', 'boot.json'),
      ...extra,
    },
  });
}

// Shaped like the shared core worker before readiness moved into it: every known
// bridge route answers JSON under /api/v1, an unknown one is a JSON 404, and paths
// outside /api/v1 fall through to the SPA (HTML).
async function sharedWorker({ readinessStatus = 404 } = {}) {
  const seen = [];
  const reports = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://worker.test').pathname;
    seen.push(`${req.method} ${path}`);
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (path.startsWith('/api/v1/')) {
        const route = path.slice('/api/v1'.length);
        if (route === '/agent/actions') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ requests: [] }));
          return;
        }
        if (route === '/connections/readiness') {
          try { reports.push(JSON.parse(body)); } catch { /* malformed */ }
          res.writeHead(readinessStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: readinessStatus === 404 ? 'not_found' : 'nope' }));
          return;
        }
        if (route === '/workflows/sync') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, deactivated: 0 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Orbit</title><div id="root"></div>');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    seen,
    reports,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('--check still passes when the deployment cannot store readiness', async () => {
  const worker = await sharedWorker();
  try {
    const { stdout } = await run(process.execPath, [BRIDGE, '--check'], {
      env: bridgeEnv({ ORBIT_BASE: worker.origin }), timeout: 60_000,
    });
    const start = stdout.indexOf('\n{');
    const result = JSON.parse(start >= 0 ? stdout.slice(start + 1) : stdout);
    assert.equal(result.ok, true, 'the round trip itself is what --check judges');
    assert.ok(worker.seen.includes('POST /api/v1/connections/readiness'),
      `an unsupported deployment must be asked, then tolerated: ${worker.seen.join(', ')}`);
  } finally {
    await worker.close();
  }
});

test('a boot boundary observed by an earlier run reaches the real readiness POST', async (t) => {
  let bootId = null;
  try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* not linux */ }
  if (!bootId) return t.skip('this platform has no /proc boot identity');
  const statePath = join(mkdtempSync(join(tmpdir(), 'orbit-compat-boot-')), 'boot.json');
  writeFileSync(statePath, JSON.stringify({ boot_id: 'linux:previous-boot', reboot_verified: false }) + '\n');
  const worker = await sharedWorker({ readinessStatus: 200 });
  const child = spawn(process.execPath, [BRIDGE], {
    env: bridgeEnv({
      ORBIT_BASE: worker.origin,
      ORBIT_BRIDGE_BOOT_STATE: statePath,
      ORBIT_BRIDGE_INSTALL: 'service',
      ORBIT_BRIDGE_SUPERVISOR: 'systemd-user',
      ORBIT_BRIDGE_LINGER: '1',
      ORBIT_BRIDGE_REBOOT_VERIFIED: '0',
      ORBIT_BRIDGE_INTERVAL_MS: '250',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  try {
    const deadline = Date.now() + 10_000;
    while (!worker.reports.length && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(worker.reports.length, 1, `the bridge posted readiness (stderr: ${stderr})`);
    assert.equal(worker.reports[0].install_detail.reboot_verified, true,
      'the real supervised start compared identities and reported the boot it crossed');
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).reboot_verified, true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.on('exit', resolve));
    await worker.close();
  }
});

test('a hand-run --check cannot promote a boot it did not supervise', async (t) => {
  let bootId = null;
  try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* not linux */ }
  if (!bootId) return t.skip('this platform has no /proc boot identity');
  const statePath = join(mkdtempSync(join(tmpdir(), 'orbit-compat-boot-')), 'boot.json');
  writeFileSync(statePath, JSON.stringify({ boot_id: 'linux:previous-boot', reboot_verified: false }) + '\n');
  const worker = await sharedWorker({ readinessStatus: 200 });
  try {
    await run(process.execPath, [BRIDGE, '--check'], {
      env: bridgeEnv({
        ORBIT_BASE: worker.origin,
        ORBIT_BRIDGE_BOOT_STATE: statePath,
        ORBIT_BRIDGE_INSTALL: 'service',
        ORBIT_BRIDGE_SUPERVISOR: 'systemd-user',
        ORBIT_BRIDGE_LINGER: '1',
        ORBIT_BRIDGE_REBOOT_VERIFIED: '0',
      }),
      timeout: 60_000,
    });
    assert.equal(worker.reports.length, 1);
    assert.equal(worker.reports[0].install_detail.reboot_verified, false,
      'a diagnostic check is not the service coming back');
    const kept = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(kept.boot_id, 'linux:previous-boot', 'the check did not advance the evidence');
    assert.equal(kept.reboot_verified, false);
  } finally {
    await worker.close();
  }
});

test('a readiness 404 never stops the poll loop', async () => {
  const worker = await sharedWorker();
  const child = spawn(process.execPath, [BRIDGE], {
    env: bridgeEnv({ ORBIT_BASE: worker.origin, ORBIT_BRIDGE_INTERVAL_MS: '250' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  try {
    // Give startup (self-check, catalog scan, readiness POST) and at least two polls
    // time to happen; the loop interval is 250 ms.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(child.exitCode, null, `the bridge exited early:\n${stderr}`);
    const actions = worker.seen.filter((line) => line === 'GET /api/v1/agent/actions');
    assert.ok(actions.length >= 2, `polling continued after readiness failed: ${worker.seen.join(', ')}`);
    const readinessAt = worker.seen.indexOf('POST /api/v1/connections/readiness');
    const lastPollAt = worker.seen.lastIndexOf('GET /api/v1/agent/actions');
    assert.ok(readinessAt >= 0, 'the bridge attempted to report readiness');
    assert.ok(lastPollAt > readinessAt, 'polling is not gated on a successful readiness POST');
    assert.match(stderr, /readiness report failed: POST \/connections\/readiness -> 404/);
    assert.equal(worker.seen.some((line) => line === 'GET /agent/actions'), false,
      'the bridge must never fall back to the SPA path');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.on('exit', resolve));
    await worker.close();
  }
});
