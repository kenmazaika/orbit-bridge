// C05 bridge: durable agent-side store + automatic persistence / retrieval tick.
//
// Every test drives the shared module (`durable-files.mjs`) against an in-memory mock
// of the Orbit bridge API from C04 — no network, no real state directory. The files
// path must never spawn an agent, so the one no-LLM test points ORBIT_AGENT_CMD at a
// marker-writing script and proves the marker never appears.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DurableStore, DurableStoreError, filesTick, reconcileDurableStore, sha256Hex,
} from '../durable-files.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const buf = (s) => Buffer.from(s, 'utf8');
const tmpRoot = (tag = 'ds') => mkdtempSync(join(tmpdir(), `orbit-durable-${tag}-`));
const WS = 'ws_test';
const NOW = '2026-12-19T15:00:00.000Z';
const LATER = '2026-12-20T09:00:00.000Z';

function httpError(status, detail = '') {
  const e = new Error(`-> ${status}${detail ? ` ${detail}` : ''}`);
  e.status = status;
  return e;
}

/** Minimal in-memory Orbit bridge API (C04 contract) for the shared module. */
function mockApi({ jobs = [], blobs = new Map() } = {}) {
  const calls = [];
  const state = {
    jobs: jobs.map((j) => ({ state: 'pending', attempts: 0, ...j })),
    blobs: new Map(blobs), // `${fileId}:${versionId}` -> Buffer
    durable: new Map(), // `${fileId}:${versionId}` -> attestation body
    tokens: new Map(),
    puts: [],
    failures: [],
    completes: [],
  };
  let tokenSeq = 0;
  const api = async (path, opts = {}) => {
    const method = opts.method || 'GET';
    const body = opts.body;
    calls.push({ method, path, body, raw: Boolean(opts.raw), headers: opts.headers || {} });
    const url = new URL(path, 'http://mock.local');
    const route = url.pathname;

    if (route === '/bridge/files/jobs' && method === 'GET') {
      return {
        jobs: state.jobs.filter((j) => j.state === 'pending').map((j) => ({
          id: j.id, kind: j.kind, file_id: j.file_id, version_id: j.version_id,
          sha256: j.sha256, bytes: j.bytes, mime: j.mime, filename: j.filename,
          reason: j.reason || null, state: j.state, attempts: j.attempts,
          max_attempts: 5, created_at: NOW,
        })),
        server_time: NOW,
      };
    }
    let m = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/claim$/);
    if (m && method === 'POST') {
      const job = state.jobs.find((j) => j.id === decodeURIComponent(m[1]));
      if (!job || job.state !== 'pending') throw httpError(409, 'not_claimable');
      job.state = 'claimed';
      job.attempts += 1;
      const token = `tok_${++tokenSeq}`;
      state.tokens.set(job.id, token);
      return { job: { ...job }, claim_token: token, lease_expires_at: LATER };
    }
    m = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/fail$/);
    if (m && method === 'POST') {
      const job = state.jobs.find((j) => j.id === decodeURIComponent(m[1]));
      if (!job) throw httpError(404);
      if (job.state !== 'claimed') throw httpError(409, 'not_claimed');
      if (body?.claim_token !== state.tokens.get(job.id)) throw httpError(409, 'claim_lost');
      state.failures.push({ id: job.id, ...body });
      job.state = body?.retryable === false ? 'failed' : 'pending';
      job.last_error = body?.error;
      return { job: { ...job } };
    }
    m = route.match(/^\/bridge\/files\/jobs\/([^/]+)\/complete$/);
    if (m && method === 'POST') {
      const job = state.jobs.find((j) => j.id === decodeURIComponent(m[1]));
      if (!job || job.kind !== 'purge') throw httpError(409, 'complete_via_attestation');
      if (body?.claim_token !== state.tokens.get(job.id)) throw httpError(409, 'claim_lost');
      job.state = 'done';
      state.completes.push(job.id);
      return { ok: true, job: { ...job } };
    }
    m = route.match(/^\/bridge\/files\/([^/]+)\/versions\/([^/]+)\/blob$/);
    if (m) {
      const key = `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`;
      if (method === 'GET') {
        if (!state.blobs.has(key)) throw httpError(410, 'content_unavailable');
        const bytes = state.blobs.get(key);
        return opts.raw ? new Uint8Array(bytes) : bytes;
      }
      if (method === 'PUT') {
        const jobId = opts.headers?.['x-orbit-job'];
        const job = state.jobs.find((j) => j.id === jobId);
        if (!job || job.state !== 'claimed') throw httpError(409, 'claim_lost');
        if (opts.headers?.['x-orbit-claim-token'] !== state.tokens.get(job.id)) throw httpError(409, 'claim_lost');
        const bytes = Buffer.from(body);
        if (sha(bytes) !== opts.headers['x-orbit-sha256']) throw httpError(409, 'sha_mismatch');
        state.puts.push({ key, jobId, bytes, headers: opts.headers });
        state.blobs.set(key, bytes);
        job.state = 'done';
        return { ok: true, state: 'active' };
      }
    }
    m = route.match(/^\/files\/([^/]+)\/versions\/([^/]+)\/durable$/);
    if (m && method === 'POST') {
      const key = `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`;
      const job = body?.job_id ? state.jobs.find((j) => j.id === body.job_id) : null;
      if (job && job.kind === 'persist') {
        if (body.sha256 !== job.sha256 || Number(body.bytes) !== Number(job.bytes)) throw httpError(409, 'sha_mismatch');
        job.state = 'done';
      }
      state.durable.set(key, { ...body });
      return { durable: { ...body }, duplicate: Boolean(state.durable.has(key)) };
    }
    throw httpError(404, route);
  };
  return { api, calls, state };
}

function persistJob(over = {}) {
  return { id: 'fjob_p1', kind: 'persist', file_id: 'file_a', version_id: 'fver_a1', ...over };
}

test('DurableStore: put writes a content-addressed blob + manifest record; dedupe by sha; read verifies', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('hello durable world');
  const hash = sha(bytes);
  const { record, deduped } = await store.put(WS, {
    fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes,
    mime: 'text/plain', filename: 'a.txt', source: 'persist', bridge: 'test:worker:host', now: NOW,
  });
  assert.equal(deduped, false);
  assert.equal(record.sha256, hash);
  assert.equal(record.bytes, bytes.length);
  assert.equal(record.stored_at, NOW);
  assert.equal(record.attested_at, null);
  assert.ok(existsSync(store.blobPath(WS, hash)), 'blob sharded by sha[0:2]');
  assert.ok(existsSync(join(store.root, WS, 'versions', 'file_a', 'fver_a1.json')));

  const list = store.list(WS);
  assert.equal(list.length, 1);
  assert.equal(list[0].file_id, 'file_a');

  const read = store.read(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash });
  assert.equal(read.ok, true);
  assert.ok(read.bytes.equals(bytes));

  // Same sha for a second version: one blob file, two records.
  const second = await store.put(WS, { fileId: 'file_b', versionId: 'fver_b1', sha256: hash, bytes, now: NOW });
  assert.equal(second.deduped, true);
  assert.equal(store.list(WS).length, 2);
  assert.equal(readdirSync(join(store.root, WS, 'blobs', hash.slice(0, 2))).length, 1);

  // Purging one version keeps the shared blob; purging both removes it.
  const p1 = store.purge(WS, 'file_a', 'fver_a1');
  assert.equal(p1.removed_record, true);
  assert.equal(p1.removed_blob, false);
  const p2 = store.purge(WS, 'file_b', 'fver_b1');
  assert.equal(p2.removed_blob, true);
  assert.equal(existsSync(store.blobPath(WS, hash)), false);
  assert.equal(store.list(WS).length, 0);
});

test('DurableStore: a hash mismatch is refused and leaves no record', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('real bytes');
  await assert.rejects(
    store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: sha(buf('other')), bytes }),
    (e) => e instanceof DurableStoreError && e.code === 'hash_mismatch');
  assert.equal(store.list(WS).length, 0);
  assert.equal(store.read(WS, { fileId: 'file_a', versionId: 'fver_a1' }).reason, 'missing');
});

test('DurableStore: corrupt local bytes are quarantined, flagged, and never served', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('original payload');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes });
  const blob = store.blobPath(WS, hash);
  writeFileSync(blob, buf('tampered payload')); // same length, different content

  const read = store.read(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash });
  assert.equal(read.ok, false);
  assert.equal(read.reason, 'corrupt');
  assert.equal(existsSync(blob), false, 'corrupt blob moved aside');
  const quarantined = readdirSync(join(store.root, WS, 'quarantine'));
  assert.equal(quarantined.length, 1);
  assert.match(quarantined[0], new RegExp(`^${hash}\\.`));
  const rec = store.readRecord(WS, 'file_a', 'fver_a1');
  assert.equal(rec.corrupt, true);

  // verifyOne reports the mismatch without rewriting anything.
  await store.put(WS, { fileId: 'file_c', versionId: 'fver_c1', sha256: hash, bytes });
  writeFileSync(store.blobPath(WS, hash), buf('tampered payload'));
  const v = store.verifyOne(WS, { fileId: 'file_c', versionId: 'fver_c1' });
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'hash_mismatch');
  assert.equal(store.events().some((e) => e.type === 'durable.quarantine'), true);
});

test('DurableStore: crash leftovers are harmless; cleanupTmp sweeps stale partials; record is the commit point', async () => {
  const root = tmpRoot();
  const store = new DurableStore({ root });
  const bytes = buf('atomic');
  // A stale .part from a crashed download plus an orphan blob with no record.
  writeFileSync(join(root, 'tmp', 'deadbeef.1.abc.part'), buf('partial'));
  const hash = sha(bytes);
  const blob = store.blobPath(WS, hash);
  mkdirSync(join(blob, '..'), { recursive: true });
  writeFileSync(blob, bytes);
  assert.equal(store.list(WS).length, 0, 'orphan blob is not in the manifest');

  const swept = store.cleanupTmp();
  assert.equal(swept.removed, 1);
  assert.equal(existsSync(join(root, 'tmp', 'deadbeef.1.abc.part')), false);

  // put records the manifest only after the verified blob exists.
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes });
  assert.equal(store.list(WS).length, 1);
  assert.deepEqual(readdirSync(join(root, 'tmp')), [], 'no partial/tmp leftovers after a clean put');
});

test('filesTick persist: list → claim → download → verify → store → attest (job_id), no agent spawned', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('phone upload payload');
  const hash = sha(bytes);
  const { api, calls, state } = mockApi({
    jobs: [persistJob({ sha256: hash, bytes: bytes.length, mime: 'application/octet-stream', filename: 'p.bin' })],
    blobs: new Map([['file_a:fver_a1', bytes]]),
  });
  // Prove the LLM/agent path is untouched: an agent command that writes a marker.
  const marker = join(tmpRoot('marker'), 'spawned');
  process.env.ORBIT_AGENT_CMD = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'x')"`;

  const summary = await filesTick({
    api, store, worker: 'bridge-w', workspace: WS, bridgeLabel: 'production:w:the-rig',
    log: { info() {}, error() {} }, now: NOW, reconcile: false,
  });
  assert.equal(summary.persisted, 1);
  assert.equal(state.jobs[0].state, 'done');
  assert.equal(state.durable.get('file_a:fver_a1').sha256, hash);
  assert.equal(state.durable.get('file_a:fver_a1').job_id, 'fjob_p1');
  assert.equal(state.durable.get('file_a:fver_a1').bridge.label, 'production:w:the-rig');
  const rec = store.readRecord(WS, 'file_a', 'fver_a1');
  assert.equal(rec.attested_at, NOW);
  assert.equal(rec.filename_hint, 'p.bin');
  assert.ok(store.read(WS, { fileId: 'file_a', versionId: 'fver_a1' }).bytes.equals(bytes));
  assert.ok(calls.some((c) => c.method === 'GET' && c.path === '/bridge/files/file_a/versions/fver_a1/blob' && c.raw));
  assert.equal(existsSync(marker), false, 'files path never invokes the agent command');
});

test('filesTick persist: oversize job is refused non-retryably without storing', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = Buffer.alloc(64);
  const hash = sha(bytes);
  const { api, state } = mockApi({
    jobs: [persistJob({ sha256: hash, bytes: bytes.length })],
    blobs: new Map([['file_a:fver_a1', bytes]]),
  });
  const summary = await filesTick({
    api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW,
    maxBytes: 32, reconcile: false,
  });
  assert.equal(summary.failed, 1);
  assert.equal(state.failures.length, 1);
  assert.equal(state.failures[0].retryable, false);
  assert.equal(state.failures[0].error, 'file_too_large');
  assert.equal(store.list(WS).length, 0);
});

test('filesTick persist: transient download failure retries; a missing blob is terminal', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('x');
  const hash = sha(bytes);
  // Missing blob → 410 → non-retryable.
  const gone = mockApi({ jobs: [persistJob({ sha256: hash, bytes: bytes.length })] });
  await filesTick({ api: gone.api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(gone.state.failures[0].retryable, false);
  assert.equal(gone.state.failures[0].error, 'blob_unavailable');

  // 503 → retryable.
  const jobs = [persistJob({ id: 'fjob_p2', sha256: hash, bytes: bytes.length })];
  const flaky = mockApi({ jobs });
  const base = flaky.api;
  const api = async (path, opts) => {
    if (opts?.raw && path.includes('/blob')) throw httpError(503, 'unavailable');
    return base(path, opts);
  };
  await filesTick({ api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(flaky.state.failures[0].retryable, true);
  assert.match(flaky.state.failures[0].error, /download_failed/);
});

test('filesTick rehydrate: reads the durable copy and PUTs bytes with claim headers', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('restored report bytes');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_r', versionId: 'fver_r1', sha256: hash, bytes, source: 'persist' });
  const { api, state } = mockApi({
    jobs: [{ id: 'fjob_r1', kind: 'rehydrate', file_id: 'file_r', version_id: 'fver_r1', sha256: hash, bytes: bytes.length, mime: 'application/pdf' }],
  });
  const summary = await filesTick({ api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(summary.rehydrated, 1);
  assert.equal(state.puts.length, 1);
  assert.equal(state.puts[0].jobId, 'fjob_r1');
  assert.equal(state.puts[0].headers['x-orbit-sha256'], hash);
  assert.equal(state.puts[0].headers['content-type'], 'application/pdf');
  assert.ok(state.puts[0].bytes.equals(bytes));
  assert.equal(state.jobs[0].state, 'done');
});

test('filesTick rehydrate: missing or corrupt local copy fails non-retryably with a clear reason', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('gone bytes');
  const hash = sha(bytes);
  // Missing: record never created.
  const missing = mockApi({
    jobs: [{ id: 'fjob_m1', kind: 'rehydrate', file_id: 'file_m', version_id: 'fver_m1', sha256: hash, bytes: bytes.length, mime: 'application/octet-stream' }],
  });
  await filesTick({ api: missing.api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(missing.state.failures[0].retryable, false);
  assert.equal(missing.state.failures[0].error, 'durable_copy_missing');
  assert.equal(missing.state.puts.length, 0);

  // Corrupt: record exists, bytes tampered → quarantined, local_hash_mismatch.
  await store.put(WS, { fileId: 'file_c', versionId: 'fver_c1', sha256: hash, bytes });
  writeFileSync(store.blobPath(WS, hash), buf('XXXXXXXXXX'));
  const corrupt = mockApi({
    jobs: [{ id: 'fjob_c1', kind: 'rehydrate', file_id: 'file_c', version_id: 'fver_c1', sha256: hash, bytes: bytes.length, mime: 'application/octet-stream' }],
  });
  await filesTick({ api: corrupt.api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(corrupt.state.failures[0].retryable, false);
  assert.equal(corrupt.state.failures[0].error, 'local_hash_mismatch');
  assert.equal(corrupt.state.puts.length, 0);
  assert.equal(store.readRecord(WS, 'file_c', 'fver_c1').corrupt, true);
});

test('filesTick purge: removes the record (and unreferenced blob) and completes the job', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('purge me');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_p', versionId: 'fver_p1', sha256: hash, bytes });
  const { api, state } = mockApi({
    jobs: [{ id: 'fjob_g1', kind: 'purge', file_id: 'file_p', version_id: 'fver_p1', sha256: hash, bytes: bytes.length }],
  });
  const summary = await filesTick({ api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} }, now: NOW, reconcile: false });
  assert.equal(summary.purged, 1);
  assert.equal(state.jobs[0].state, 'done');
  assert.deepEqual(state.completes, ['fjob_g1']);
  assert.equal(store.list(WS).length, 0);
  assert.equal(existsSync(store.blobPath(WS, hash)), false);
});

test('reconcile: a vanished local copy is repaired from R2 and re-attested before eviction', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('important document');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes, source: 'persist', now: NOW });
  store.recordAttested(WS, 'file_a', 'fver_a1', NOW);
  writeFileSync(store.blobPath(WS, hash), ''); // truncate → size mismatch
  const { api, state, calls } = mockApi({ blobs: new Map([['file_a:fver_a1', bytes]]) });
  const counters = await reconcileDurableStore({ store, api, worker: 'w', bridgeLabel: 'production:w:the-rig', log: { info() {}, error() {} }, now: LATER });
  assert.equal(counters.entries, 1);
  assert.equal(counters.corrupt, 1);
  assert.equal(counters.repaired, 1);
  assert.equal(counters.lost, 0);
  const rec = store.readRecord(WS, 'file_a', 'fver_a1');
  assert.equal(rec.attested_at, LATER, 're-attested after repair');
  assert.equal(rec.corrupt, undefined);
  assert.ok(store.read(WS, { fileId: 'file_a', versionId: 'fver_a1' }).bytes.equals(bytes));
  assert.equal(state.durable.get('file_a:fver_a1').sha256, hash);
  assert.equal(state.durable.get('file_a:fver_a1').verified_at, LATER);
  assert.ok(calls.some((c) => c.method === 'GET' && c.raw));
  assert.ok(calls.some((c) => c.method === 'POST' && c.path.endsWith('/durable')));
});

test('reconcile: a missing file is repaired; corrupt bytes are caught by the rotating hash slice', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('slice content');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes, now: NOW });
  // Delete the blob file outright → missing by stat.
  const blob = store.blobPath(WS, hash);
  writeFileSync(blob, buf('WRONG content')); // same length, wrong bytes → only hash detects
  const { api } = mockApi({ blobs: new Map([['file_a:fver_a1', bytes]]) });
  const counters = await reconcileDurableStore({ store, api, worker: 'w', now: LATER, maxHashChecks: 4, log: { info() {}, error() {} } });
  assert.equal(counters.checked, 1);
  assert.equal(counters.hashed, 1);
  assert.equal(counters.corrupt, 1);
  assert.equal(counters.repaired, 1);
  assert.ok(store.read(WS, { fileId: 'file_a', versionId: 'fver_a1' }).bytes.equals(bytes));
  const status = store.readState('reconcile-status.json');
  assert.equal(status.at, LATER);
  assert.equal(status.repaired, 1);
});

test('reconcile: missing locally AND gone from R2 → invalidated, recorded, never claimed durable', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('the only copy');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes, now: NOW });
  store.recordAttested(WS, 'file_a', 'fver_a1', NOW);
  writeFileSync(store.blobPath(WS, hash), 'x'); // corrupt/truncated locally
  const { api, state } = mockApi({ blobs: new Map() }); // R2 returns 410
  const counters = await reconcileDurableStore({ store, api, worker: 'w', now: LATER, log: { info() {}, error() {} } });
  assert.equal(counters.lost, 1);
  assert.equal(counters.repaired, 0);
  const rec = store.readRecord(WS, 'file_a', 'fver_a1');
  assert.equal(rec.lost, true);
  assert.equal(rec.attested_at, null);
  assert.equal(state.durable.size, 0, 'never re-attests a lost copy');
  assert.ok(store.events().some((e) => e.type === 'durable.lost'), 'loss recorded in the manifest events');
  const stats = store.stats();
  assert.equal(stats.lost, 1);
});

test('reconcile: hash work is bounded per cycle and rotates oldest-unchecked first', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const entries = [];
  for (let i = 0; i < 3; i += 1) {
    const bytes = Buffer.from(`payload-${i}`);
    const hash = sha(bytes);
    await store.put(WS, {
      fileId: `file_${i}`, versionId: `fver_${i}`, sha256: hash, bytes,
      now: `2026-12-19T0${i}:00:00.000Z`,
    });
    entries.push({ fileId: `file_${i}`, versionId: `fver_${i}`, hash });
  }
  const { api, calls } = mockApi({ blobs: new Map() });
  // maxHashChecks = 1 → exactly one record hashed this cycle.
  const first = await reconcileDurableStore({ store, api, worker: 'w', now: LATER, maxHashChecks: 1, maxHashBytes: 1024 });
  assert.equal(first.hashed, 1);
  // Oldest-unchecked was file_0.
  const rec0 = store.readRecord(WS, 'file_0', 'fver_0');
  assert.equal(rec0.content_checked_at, LATER);
  const rec1 = store.readRecord(WS, 'file_1', 'fver_1');
  assert.equal(rec1.content_checked_at, null);
  // Next cycle picks file_1 (oldest unchecked), not file_0 again.
  const second = await reconcileDurableStore({ store, api, worker: 'w', now: '2026-12-20T15:00:00.000Z', maxHashChecks: 1, maxHashBytes: 1024 });
  assert.equal(second.hashed, 1);
  assert.equal(store.readRecord(WS, 'file_1', 'fver_1').content_checked_at, '2026-12-20T15:00:00.000Z');
  assert.equal(store.readRecord(WS, 'file_0', 'fver_0').content_checked_at, LATER);
  assert.equal(calls.filter((c) => c.method === 'GET').length, 0, 'no repair fetches for healthy entries');
  // Byte cap also bounds a cycle: one 10-byte file with a 5-byte budget still checks one
  // (a single entry over budget is checked so progress is possible), then stops.
  const third = await reconcileDurableStore({ store, api, worker: 'w', now: '2026-12-21T15:00:00.000Z', maxHashChecks: 8, maxHashBytes: 5 });
  assert.equal(third.hashed, 1);
});

test('filesTick: reconcile runs on the first tick and then only when the interval elapses', async () => {
  const store = new DurableStore({ root: tmpRoot() });
  const bytes = buf('tick reconcile');
  const hash = sha(bytes);
  await store.put(WS, { fileId: 'file_a', versionId: 'fver_a1', sha256: hash, bytes, now: NOW });
  writeFileSync(store.blobPath(WS, hash), 'gone'); // local copy damaged
  const { api } = mockApi({ blobs: new Map([['file_a:fver_a1', bytes]]) });
  const opts = {
    api, store, worker: 'w', workspace: WS, log: { info() {}, error() {} },
    reconcileIntervalMs: 6 * 60 * 60 * 1000,
  };
  const first = await filesTick({ ...opts, now: NOW });
  assert.equal(first.reconciled?.repaired, 1, 'startup reconcile repairs the damaged copy');
  const second = await filesTick({ ...opts, now: '2026-12-19T17:00:00.000Z' });
  assert.equal(second.reconciled, null, 'not due before the interval');
  const third = await filesTick({ ...opts, now: '2026-12-20T03:00:00.000Z' });
  assert.ok(third.reconciled, 'due after the interval');
});
