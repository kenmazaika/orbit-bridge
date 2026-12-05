// The shared/self-hosted worker only answers under /api/v1. Every other path falls
// through to the SPA, which returns HTML with a 200 — a shape that looks like an
// empty queue to a parser. The README and the setup instruction both document
// ORBIT_BASE as the site root, so this drives the real bridge (a separate process,
// exactly as the service runs it) against a worker with that shape and pins the
// value the product tells a user to write.
//
// Before the normalization this test failed: --check requested /agent/actions, the
// worker served the SPA, orbit_api was false and the process exited 1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, '..', 'bridge.mjs');

// Mirrors orbit/worker/index.js: handleObjectsApi() returns null unless the path
// starts with /api/v1, and the shell then serves the SPA HTML.
async function sharedWorker() {
  const seen = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://worker.test').pathname;
    seen.push(`${req.method} ${path}`);
    if (path.startsWith('/api/v1/')) {
      const route = path.slice('/api/v1'.length);
      const body = route === '/agent/actions'
        ? { requests: [] }
        : route === '/connections/readiness'
          ? { ok: true, state: 'ready' }
          : {};
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Orbit</title><div id="root"></div>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function check(base) {
  try {
    const { stdout } = await run(process.execPath, [BRIDGE, '--check'], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), 'orbit-base-url-')),
        ORBIT_BASE: base,
        ORBIT_ARTIFACT_BRIDGE_TOKEN: 'test-token',
        ORBIT_AGENT_CMD: `${process.execPath} -e "process.stdout.write(JSON.stringify({reply:'ready'}))"`,
      },
      timeout: 60_000,
    });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.code ?? 1, stdout: e.stdout || '' };
  }
}

function jsonFrom(stdout) {
  // --check also logs the readiness POST result before printing the report.
  const start = stdout.indexOf('\n{');
  return JSON.parse(start >= 0 ? stdout.slice(start + 1) : stdout);
}

test('the documented site root reaches a worker that only answers under /api/v1', async () => {
  const worker = await sharedWorker();
  try {
    const { code, stdout } = await check(worker.origin);
    const result = jsonFrom(stdout);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.checks.orbit_api.ok, true);
    assert.ok(worker.seen.includes('GET /api/v1/agent/actions'), `requests: ${worker.seen.join(', ')}`);
    assert.equal(worker.seen.includes('GET /agent/actions'), false, 'must never call the SPA path');
  } finally {
    await worker.close();
  }
});

test('an existing env file that already names the API root keeps working', async () => {
  const worker = await sharedWorker();
  try {
    const { code, stdout } = await check(`${worker.origin}/api/v1`);
    const result = jsonFrom(stdout);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.ok(worker.seen.includes('GET /api/v1/agent/actions'), `requests: ${worker.seen.join(', ')}`);
  } finally {
    await worker.close();
  }
});

test('the non-JSON failure names the origin form to check', async () => {
  // A deployment behind a sign-in page answers everything with HTML. The message a
  // person is told to act on must name the documented value, not the old API root.
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>This space is private.</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { code, stdout } = await check(`http://127.0.0.1:${server.address().port}`);
    const result = jsonFrom(stdout);
    assert.equal(code, 1);
    assert.equal(result.checks.orbit_api.ok, false);
    assert.match(result.checks.orbit_api.error, /it should be the Orbit origin/);
    assert.doesNotMatch(result.checks.orbit_api.error, /must be the API root/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
