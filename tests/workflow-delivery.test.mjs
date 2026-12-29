// Delivery states and read-back — the D4/D10 regression suite.
//
// Day 2 defect D4: a local outbox write was recorded as "sent" and corrected only by a
// later run. D10: Feed workflows had no real destination wired, so every Feed run held or
// wrote a local outbox and nothing was verified end to end.
//
// These tests drive the real deliverer (`scripts/deliver.py`, byte-identical in all four
// workflows) as a process against a local HTTP server that behaves like the Orbit product
// API. They prove the state machine, not the prose:
//
//   * an outbox-only write records `written-to-outbox` and never `sent`/delivered;
//   * a read-back that cannot confirm the item is not a delivery;
//   * a read-back that returns a different item fails the delivery;
//   * a refusal fails the delivery;
//   * the success path on Feed (dispatch create -> publish -> read back) and Inbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../archived/skills/quick-wins/scripts/deliver.py', import.meta.url).pathname;
const GUARD = new URL('../archived/skills/quick-wins/scripts/quickwins_guard.py', import.meta.url).pathname;

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn('python3', [SCRIPT, ...args], {
      env: { ...process.env, ...env, ORBIT_URL: undefined, ORBIT_TOKEN: undefined },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out.trim()); } catch {}
      resolve({ code, out, err, json });
    });
  });
}

function runGuard(args) {
  return new Promise((resolve) => {
    const child = spawn('python3', [GUARD, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch {}
      resolve({ code, out, err, json });
    });
  });
}

/** A stub Orbit API. `behaviour` decides each request's response. */
async function stubApi(behaviour) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : null;
    calls.push({ method: req.method, url: req.url, body: parsed });
    const reply = behaviour({ method: req.method, url: req.url, body: parsed, calls });
    if (!reply) return; // behaviour intentionally left the request hanging
    res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, calls, close: () => new Promise((r) => server.close(r)) };
}

function feedItem(extra = {}) {
  return {
    title: 'Ship the delivery read-back',
    summary: 'A local write is not a delivery.',
    body: '## Finding\n\nThe outbox is not the destination.',
    category: 'Engineering',
    idempotency_key: 'workflow:personal-strategist:delivery-readback',
    ...extra,
  };
}

function inboxItem(extra = {}) {
  return {
    type: 'decision',
    title: 'Move the delivery proof to Work?',
    body: 'The Inbox item exists; moving it to Work creates the work item.',
    choices: ['Move to Work', 'Hold'],
    idempotency_key: 'workflow:quick-wins:delivery-proof',
    ...extra,
  };
}

function writeItem(dir, item) {
  const path = join(dir, 'item.json');
  writeFileSync(path, JSON.stringify(item));
  return path;
}

function ledgerRows(dir) {
  const path = join(dir, 'delivery.json');
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, 'utf8')).deliveries;
}

test('Feed success: create, publish and read back before delivered-to-feed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-feed-'));
  const api = await stubApi(({ method, url }) => {
    if (method === 'POST' && url === '/api/v1/dispatches') {
      return { status: 201, body: { dispatch: { id: 'dsp_1', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'draft' } } };
    }
    if (method === 'POST' && url === '/api/v1/dispatches/dsp_1/publish') {
      return { status: 200, body: { dispatch: { id: 'dsp_1', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'published' } } };
    }
    if (method === 'GET' && url === '/api/v1/dispatches/ship-the-delivery-read-back') {
      return { status: 200, body: { dispatch: { id: 'dsp_1', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'published' } } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  try {
    const item = writeItem(dir, feedItem());
    const res = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 0, res.err || res.out);
    assert.equal(res.json.state, 'delivered-to-feed');
    assert.equal(res.json.destination_id, 'dsp_1');
    const states = ledgerRows(dir).map((row) => row.state);
    assert.deepEqual(states, ['written-to-outbox', 'delivered-to-feed']);
    assert.ok(!states.includes('sent'), 'no local write may ever be recorded as sent');
    const outbox = JSON.parse(readFileSync(join(dir, 'outbox', 'workflow_personal-strategist_delivery-readback.json'), 'utf8'));
    assert.equal(outbox.state, 'delivered-to-feed');
    const sequence = api.calls.map((c) => `${c.method} ${c.url}`);
    assert.deepEqual(sequence, [
      'POST /api/v1/dispatches',
      'POST /api/v1/dispatches/dsp_1/publish',
      'GET /api/v1/dispatches/ship-the-delivery-read-back',
    ]);
  } finally {
    await api.close();
  }
});

test('Inbox success: create and read back before delivered-to-inbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-inbox-'));
  const api = await stubApi(({ method, url }) => {
    if (method === 'POST' && url === '/api/v1/inbox') {
      return { status: 201, body: { item: { id: 'itm_1', title: 'Move the delivery proof to Work?', folder: 'active', status: 'pending' } } };
    }
    if (method === 'GET' && url === '/api/v1/inbox/itm_1') {
      return { status: 200, body: { item: { id: 'itm_1', title: 'Move the delivery proof to Work?', folder: 'active', status: 'pending' } } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  try {
    const item = writeItem(dir, inboxItem());
    const res = await run(['publish', '--destination', 'inbox', '--item', item, '--state', dir,
      '--base-url', api.base, '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 0, res.err || res.out);
    assert.equal(res.json.state, 'delivered-to-inbox');
    assert.equal(res.json.destination_id, 'itm_1');
    const states = ledgerRows(dir).map((row) => row.state);
    assert.deepEqual(states, ['written-to-outbox', 'delivered-to-inbox']);
  } finally {
    await api.close();
  }
});

test('outbox-only write records written-to-outbox and never claims sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-outbox-'));
  const api = await stubApi(() => ({ status: 503, body: { error: 'unavailable' } }));
  try {
    const item = writeItem(dir, feedItem());
    const res = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--attempts', '2', '--delay', '0.01', '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 4, res.err || res.out);
    assert.equal(res.json.state, 'written-to-outbox');
    const rows = ledgerRows(dir);
    assert.ok(rows.length >= 1);
    assert.deepEqual([...new Set(rows.map((r) => r.state))], ['written-to-outbox']);
    assert.ok(!JSON.stringify(rows).includes('"sent"'), 'ledger must not contain a sent state');
    assert.ok(existsSync(join(dir, 'outbox', 'workflow_personal-strategist_delivery-readback.json')));
  } finally {
    await api.close();
  }
});

test('a read-back that cannot confirm the item is not a delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-readback-'));
  const api = await stubApi(({ method, url }) => {
    if (method === 'POST' && url === '/api/v1/dispatches') {
      return { status: 201, body: { dispatch: { id: 'dsp_2', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'draft' } } };
    }
    if (method === 'POST' && url.endsWith('/publish')) {
      return { status: 200, body: { dispatch: { id: 'dsp_2', slug: 'ship-the-delivery-read-back', status: 'published' } } };
    }
    if (method === 'GET' && url.startsWith('/api/v1/dispatches/')) {
      return { status: 500, body: { error: 'boom' } };
    }
    return { status: 404, body: {} };
  });
  try {
    const item = writeItem(dir, feedItem());
    const res = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--attempts', '2', '--delay', '0.01', '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 4, res.err || res.out);
    assert.equal(res.json.state, 'written-to-outbox');
    assert.equal(res.json.reason, 'not_confirmed');
    assert.ok(!ledgerRows(dir).some((r) => r.state.startsWith('delivered-')),
      'an unconfirmed read-back must never be recorded as delivered');
  } finally {
    await api.close();
  }
});

test('a read-back that returns a different item fails the delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-mismatch-'));
  const api = await stubApi(({ method, url }) => {
    if (method === 'POST' && url === '/api/v1/dispatches') {
      return { status: 201, body: { dispatch: { id: 'dsp_3', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'draft' } } };
    }
    if (method === 'POST' && url.endsWith('/publish')) {
      return { status: 200, body: { dispatch: { id: 'dsp_3', slug: 'ship-the-delivery-read-back', status: 'published' } } };
    }
    if (method === 'GET' && url.startsWith('/api/v1/dispatches/')) {
      return { status: 200, body: { dispatch: { id: 'dsp_3', slug: 'ship-the-delivery-read-back', title: 'A different note', status: 'published' } } };
    }
    return { status: 404, body: {} };
  });
  try {
    const item = writeItem(dir, feedItem());
    const res = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--attempts', '2', '--delay', '0.01', '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 5, res.err || res.out);
    assert.equal(res.json.state, 'delivery-failed');
    assert.equal(res.json.reason, 'readback_mismatch');
  } finally {
    await api.close();
  }
});

test('a destination refusal is delivery-failed, not a silent outbox', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-refused-'));
  const api = await stubApi(() => ({ status: 422, body: { error: 'missing_title' } }));
  try {
    const item = writeItem(dir, feedItem());
    const res = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(res.code, 5, res.err || res.out);
    assert.equal(res.json.state, 'delivery-failed');
    assert.equal(res.json.reason, 'destination_refused');
    assert.equal(api.calls.length, 1, 'a refusal must not be retried');
  } finally {
    await api.close();
  }
});

test('reconcile re-posts a spooled item and only then records delivered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-reconcile-'));
  let healthy = false;
  const api = await stubApi(({ method, url }) => {
    if (!healthy && method === 'POST') return { status: 503, body: { error: 'unavailable' } };
    if (method === 'POST' && url === '/api/v1/dispatches') {
      return { status: 201, body: { dispatch: { id: 'dsp_4', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'draft' } } };
    }
    if (method === 'POST' && url.endsWith('/publish')) {
      return { status: 200, body: { dispatch: { id: 'dsp_4', slug: 'ship-the-delivery-read-back', status: 'published' } } };
    }
    if (method === 'GET' && url.startsWith('/api/v1/dispatches/')) {
      return { status: 200, body: { dispatch: { id: 'dsp_4', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'published' } } };
    }
    return { status: 404, body: {} };
  });
  try {
    const item = writeItem(dir, feedItem());
    const first = await run(['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--attempts', '1', '--delay', '0.01', '--json'], { ORBIT_TOKEN: 'test-token' });
    assert.equal(first.code, 4);
    healthy = true;
    const second = await run(['reconcile', '--state', dir, '--base-url', api.base, '--json'],
      { ORBIT_TOKEN: 'test-token' });
    assert.equal(second.code, 0, second.err || second.out);
    assert.equal(second.json.delivered, 1);
    const states = ledgerRows(dir).map((r) => r.state);
    assert.equal(states.filter((s) => s === 'delivered-to-feed').length, 1);
    assert.equal(states.filter((s) => s === 'written-to-outbox').length, 3);
  } finally {
    await api.close();
  }
});

test('a repeated publish verifies by read-back and does not create a second item', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deliver-repeat-'));
  const api = await stubApi(({ method, url }) => {
    if (method === 'POST' && url === '/api/v1/dispatches') {
      return { status: 201, body: { dispatch: { id: 'dsp_5', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'draft' } } };
    }
    if (method === 'POST' && url.endsWith('/publish')) {
      return { status: 200, body: { dispatch: { id: 'dsp_5', slug: 'ship-the-delivery-read-back', status: 'published' } } };
    }
    if (method === 'GET' && url.startsWith('/api/v1/dispatches/')) {
      return { status: 200, body: { dispatch: { id: 'dsp_5', slug: 'ship-the-delivery-read-back', title: 'Ship the delivery read-back', status: 'published' } } };
    }
    return { status: 404, body: {} };
  });
  try {
    const item = writeItem(dir, feedItem());
    const args = ['publish', '--destination', 'feed', '--item', item, '--state', dir,
      '--base-url', api.base, '--json'];
    const first = await run(args, { ORBIT_TOKEN: 'test-token' });
    assert.equal(first.code, 0);
    const posts = api.calls.filter((c) => c.method === 'POST').length;
    const second = await run(args, { ORBIT_TOKEN: 'test-token' });
    assert.equal(second.code, 0);
    assert.equal(second.json.already_delivered, true);
    assert.equal(api.calls.filter((c) => c.method === 'POST').length, posts,
      'the second run must read back, not re-create');
  } finally {
    await api.close();
  }
});

test('the guard refuses a delivered state without a destination id, and refuses "sent"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-states-'));
  const state = join(dir, 'quickwins.json');
  const withoutId = await runGuard(['record', '--state', state, '--date', '2026-12-06',
    '--key', 'qw-1', '--status', 'delivered-to-feed']);
  assert.notEqual(withoutId.code, 0, 'delivered-to-feed without a destination id must be refused');

  const sent = await runGuard(['record', '--state', state, '--date', '2026-12-06',
    '--key', 'qw-1', '--status', 'sent', '--destination-id', 'dsp_1']);
  assert.notEqual(sent.code, 0, '"sent" is not a destination state and must be refused');

  const outbox = await runGuard(['record', '--state', state, '--date', '2026-12-06',
    '--key', 'qw-1', '--status', 'written-to-outbox', '--note', 'outbox/qw-1.json', '--json']);
  assert.equal(outbox.code, 0);
  assert.equal(outbox.json.status, 'written-to-outbox');

  const check = await runGuard(['check', '--state', state, '--date', '2026-12-06',
    '--key', 'qw-1', '--json']);
  assert.equal(check.code, 12, 'an outbox-only write must reconcile, never read as a duplicate/sent');
});

test('a legacy "sent" ledger row is unverified and forces reconcile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-legacy-'));
  const state = join(dir, 'quickwins.json');
  writeFileSync(state, JSON.stringify({
    schema_version: 1,
    sends: [{ at: '2026-12-05T08:00:00Z', date: '2026-12-05', key: 'qw-old',
      subject: 'Old card', status: 'sent', note: 'wrote local outbox' }],
  }));
  const check = await runGuard(['check', '--state', state, '--date', '2026-12-06',
    '--key', 'qw-old', '--json']);
  assert.equal(check.code, 12, 'a v1 "sent" row cannot prove delivery and must reconcile');
});
