// Readiness is the only thing that tells Orbit what the bridge actually verified.
// These tests drive the real bridge module with a stubbed Orbit API to pin the payload
// (install facts, workflow count, both round-trip outcomes) and the honesty rules:
// a failed round trip is still reported, and an unreadable catalog stays null rather
// than pretending zero workflows were published.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// bridge.mjs reads its configuration at import time and exits when it is missing.
process.env.ORBIT_BASE = 'https://orbit.test/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'test-token';
process.env.ORBIT_AGENT_CMD = `node -e "process.stdout.write(JSON.stringify({reply:'ready'}))"`;
process.env.ORBIT_BRIDGE_INSTALL = 'service';
process.env.ORBIT_BRIDGE_SUPERVISOR = 'systemd-user';
process.env.ORBIT_BRIDGE_LINGER = '1';
process.env.ORBIT_BRIDGE_REBOOT_VERIFIED = '0';
// Boot evidence is persisted; keep it out of the real state directory in tests.
process.env.ORBIT_BRIDGE_BOOT_STATE = join(mkdtempSync(join(tmpdir(), 'orbit-boot-')), 'boot.json');

const bridge = await import('../bridge.mjs');

let calls = [];
function stubOrbit({ actions = { requests: [] }, readiness = { ok: true, state: 'ready' } } = {}) {
  calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method: opts.method || 'GET', body });
    const path = new URL(String(url)).pathname;
    let data = {};
    if (path.endsWith('/agent/actions')) data = actions;
    else if (path.endsWith('/connections/readiness')) data = readiness;
    return new Response(JSON.stringify(data), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
}

const readinessCalls = () => calls.filter((c) => c.url.endsWith('/connections/readiness'));

test('the readiness payload carries the checks, install facts and honest workflow count', async () => {
  stubOrbit();
  const result = {
    ok: true,
    at: '2026-12-05T00:00:00.000Z',
    checks: { orbit_api: { ok: true, pending_requests: 0 }, agent_reply: { ok: true, reply: 'ready' } },
  };
  const sent = await bridge.reportReadiness(result);
  assert.equal(sent, true);

  const [post] = readinessCalls();
  assert.ok(post, 'one POST to the readiness endpoint');
  assert.equal(post.method, 'POST');
  assert.deepEqual(post.body.checks, { orbit_api: { ok: true }, agent_reply: { ok: true } });
  assert.equal(post.body.install, 'service');
  assert.deepEqual(post.body.install_detail, {
    supervisor: 'systemd-user', linger: true, reboot_verified: false,
  });
  assert.equal(post.body.workflows, null, 'no catalog scan has happened yet');
  assert.equal(post.body.at, result.at);
});

test('a failed round trip is reported, not hidden behind the last good result', async () => {
  stubOrbit();
  await bridge.reportReadiness({
    ok: false,
    at: '2026-12-05T00:01:00.000Z',
    checks: { orbit_api: { ok: true }, agent_reply: { ok: false, error: 'provider failed' } },
  });
  const [post] = readinessCalls();
  assert.equal(post.body.checks.agent_reply.ok, false);
  assert.equal(JSON.stringify(post.body).includes('provider failed'), false, 'error text is never posted');
});

test('refreshReadiness runs a real agent round trip and then reports it', async () => {
  stubOrbit();
  await bridge.refreshReadiness();
  const [post] = readinessCalls();
  assert.ok(post, 'the round trip result is posted');
  assert.equal(post.body.checks.orbit_api.ok, true);
  assert.equal(post.body.checks.agent_reply.ok, true, 'the agent command really answered');
});

test('install facts are read from the installer environment, never inferred from HTTP', () => {
  const info = bridge.installInfo();
  assert.equal(info.install, 'service');
  assert.equal(info.supervisor, 'systemd-user');
  assert.equal(info.linger, true);
  assert.equal(info.reboot_verified, false, 'the installer writes 0 until a boot start is observed');
});

test('a manual process is reported as manual', () => {
  const saved = { ...process.env };
  delete process.env.ORBIT_BRIDGE_INSTALL;
  delete process.env.ORBIT_BRIDGE_SUPERVISOR;
  delete process.env.ORBIT_BRIDGE_LINGER;
  delete process.env.ORBIT_BRIDGE_REBOOT_VERIFIED;
  delete process.env.INVOCATION_ID;
  delete process.env.JOURNAL_STREAM;
  delete process.env.XPC_SERVICE_NAME;
  try {
    const info = bridge.installInfo();
    assert.equal(info.install, 'manual');
    assert.equal(info.supervisor, 'none');
    assert.equal(info.linger, null);
  } finally {
    for (const key of Object.keys(saved)) process.env[key] = saved[key];
  }
});

test('a catalog that cannot be read stays null, never zero published workflows', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'orbit-empty-home-'));
  const saved = { HOME: process.env.HOME, OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR, HERMES_HOME: process.env.HERMES_HOME };
  process.env.HOME = empty;
  process.env.OPENCLAW_STATE_DIR = join(empty, '.openclaw');
  process.env.HERMES_HOME = join(empty, '.hermes');
  try {
    const ok = await bridge.syncWorkflowCatalog();
    assert.equal(ok, false);
    assert.equal(bridge.workflowCountForTest(), null);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
