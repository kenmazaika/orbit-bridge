// Durable agent-side file store + automatic persistence / retrieval tick.
//
// Shared byte-for-byte between the public bridge (`orbit-bridge/bridge.mjs`) and the
// hosted bridge (`orbit-cloud/bin/orbit-bridge.mjs`), so the two editions keep exactly
// one implementation of the durable store and its job handlers.
//
// Design: evidence/corrective/C02/ARCHITECTURE.md §4, §5 (plus Ken's 14:30 PT addendum
// §A.1 — lightweight periodic reconciliation).
//
// This module is pure Node stdlib: it never spawns an agent, never writes a Work object,
// never requests an approval, and never calls an LLM. The bridge loop calls `filesTick`
// once per iteration next to the existing `/agent/actions` poll.

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

const SAFE_ID = /^[A-Za-z0-9._-]{1,160}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const RECORD_SCHEMA = 1;

export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 h
export const DEFAULT_RECONCILE_MAX_HASH_CHECKS = 8;
export const DEFAULT_RECONCILE_MAX_HASH_BYTES = 64 * 1024 * 1024;

export class DurableStoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'DurableStoreError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8');
  throw new DurableStoreError('bad_bytes', 'bytes must be a Buffer, Uint8Array or string');
}

function safeId(value, what) {
  const text = String(value ?? '');
  if (!SAFE_ID.test(text) || text === '.' || text === '..') {
    throw new DurableStoreError('bad_id', `invalid ${what}: ${JSON.stringify(String(value))}`);
  }
  return text;
}

/** Default durable store directory: ${ORBIT_BRIDGE_STATE_DIR}/durable-files (D6). */
export function durableFilesDir(env = process.env, stateDir = null) {
  if (env.ORBIT_DURABLE_FILES_DIR) return env.ORBIT_DURABLE_FILES_DIR;
  if (stateDir) return join(stateDir, 'durable-files');
  return '';
}

function writeAtomic(path, data, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', mode);
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let offset = 0;
    while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
    try { fsyncSync(fd); } catch { /* fsync is best-effort on some filesystems */ }
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
  return path;
}

function fsyncDir(path) {
  try {
    const fd = openSync(path, 'r');
    try { fsyncSync(fd); } catch {}
    closeSync(fd);
  } catch { /* ignore */ }
}

const shaWriteLocks = new Map();
async function withShaLock(key, fn) {
  const previous = shaWriteLocks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  shaWriteLocks.set(key, run.catch(() => {}));
  try { return await run; } finally {
    if (shaWriteLocks.get(key) === run) shaWriteLocks.delete(key);
  }
}

/**
 * Managed durable store (ARCHITECTURE §4).
 *
 * Layout:
 *   <root>/<workspace>/blobs/<sha[0:2]>/<sha>          exact bytes (content-addressed)
 *   <root>/<workspace>/versions/<file_id>/<version_id>.json   manifest record (commit point)
 *   <root>/<workspace>/quarantine/<sha>.<pid>.<ts>     corrupt bytes, never served
 *   <root>/tmp/                                        partial downloads (same filesystem)
 *   <root>/reconcile-status.json                       last reconciliation counters
 *   <root>/events.jsonl                                reconcile/loss audit trail
 */
export class DurableStore {
  constructor({ root, mode = 0o700 } = {}) {
    if (!root) throw new DurableStoreError('no_root', 'DurableStore needs a root directory');
    this.root = root;
    this.mode = mode;
    mkdirSync(join(root, 'tmp'), { recursive: true, mode });
    try { mkdirSync(root, { recursive: true, mode }); } catch {}
  }

  workspaceDir(workspace) { return join(this.root, safeId(workspace, 'workspace')); }
  blobPath(workspace, sha256) {
    const sha = String(sha256 || '');
    if (!SHA256.test(sha)) throw new DurableStoreError('bad_sha', `invalid sha256: ${sha}`);
    return join(this.workspaceDir(workspace), 'blobs', sha.slice(0, 2), sha);
  }
  recordPath(workspace, fileId, versionId) {
    return join(this.workspaceDir(workspace), 'versions',
      safeId(fileId, 'fileId'), `${safeId(versionId, 'versionId')}.json`);
  }
  quarantineDir(workspace) { return join(this.workspaceDir(workspace), 'quarantine'); }

  // ------------------------------------------------------------- manifest ---

  readRecord(workspace, fileId, versionId) {
    try { return JSON.parse(readFileSync(this.recordPath(workspace, fileId, versionId), 'utf8')); }
    catch { return null; }
  }

  writeRecord(record) {
    const path = this.recordPath(record.workspace_id, record.file_id, record.version_id);
    writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  _workspaces() {
    let entries = [];
    try { entries = readdirSync(this.root, { withFileTypes: true }); } catch { return []; }
    return entries
      .filter((e) => e.isDirectory() && !['tmp', 'quarantine'].includes(e.name))
      .map((e) => e.name);
  }

  /** Every manifest record (one workspace, or all workspaces under this root). */
  list(workspace = null) {
    const workspaces = workspace ? [safeId(workspace, 'workspace')] : this._workspaces();
    const out = [];
    for (const ws of workspaces) {
      const versionsDir = join(this.workspaceDir(ws), 'versions');
      let fileDirs = [];
      try { fileDirs = readdirSync(versionsDir, { withFileTypes: true }); } catch { continue; }
      for (const fd of fileDirs) {
        if (!fd.isDirectory()) continue;
        let records = [];
        try { records = readdirSync(join(versionsDir, fd.name)); } catch { continue; }
        for (const name of records) {
          if (!name.endsWith('.json')) continue;
          try {
            const rec = JSON.parse(readFileSync(join(versionsDir, fd.name, name), 'utf8'));
            if (rec && rec.file_id && rec.version_id && rec.sha256) out.push(rec);
          } catch { /* unreadable record; ignore, verify reports blobs only */ }
        }
      }
    }
    return out.sort((a, b) => String(a.stored_at || '').localeCompare(String(b.stored_at || '')));
  }

  findRecord(workspace, { fileId, versionId, sha256 }) {
    if (workspace && fileId && versionId) {
      const rec = this.readRecord(workspace, fileId, versionId);
      if (rec) return rec;
    }
    if (sha256) {
      const recs = this.list(workspace).filter((r) => r.sha256 === sha256);
      if (recs.length) return recs[0];
    }
    return null;
  }

  // ---------------------------------------------------------------- write ---

  /**
   * Write one blob + manifest record atomically (ARCHITECTURE §4.3).
   * Verifies the computed sha256 against the expected value before anything is
   * committed: a mismatch throws and leaves no record.
   */
  async put(workspace, {
    fileId, versionId, sha256, bytes, mime = null, filename = null,
    source = 'persist', bridge = null, now = new Date().toISOString(),
    resetAttestation = false, maxBytes = DEFAULT_MAX_BYTES,
  }) {
    const ws = safeId(workspace, 'workspace');
    const fid = safeId(fileId, 'fileId');
    const vid = safeId(versionId, 'versionId');
    const expected = String(sha256 || '').toLowerCase();
    if (!SHA256.test(expected)) throw new DurableStoreError('bad_sha', `invalid sha256: ${sha256}`);
    const buf = toBuffer(bytes);
    if (Number.isFinite(maxBytes) && maxBytes > 0 && buf.length > maxBytes) {
      throw new DurableStoreError('too_large', `file is ${buf.length} bytes; limit ${maxBytes}`);
    }
    return withShaLock(`${this.root}:${ws}:${expected}`, async () => {
      const actual = sha256Hex(buf);
      if (actual !== expected) {
        throw new DurableStoreError('hash_mismatch', `sha256 mismatch: got ${actual}, expected ${expected}`,
          { actual, expected });
      }
      const blob = this.blobPath(ws, expected);
      // Content-addressed dedupe: keep an existing identical blob untouched. A blob that
      // does not match its name is quarantined first and rewritten from the verified bytes.
      let needWrite = true;
      if (existsSync(blob)) {
        try {
          const existing = readFileSync(blob);
          if (existing.length === buf.length && sha256Hex(existing) === expected) needWrite = false;
          else this._quarantineFile(ws, expected, 'hash_mismatch_on_put');
        } catch { needWrite = true; }
      }
      if (needWrite) {
        const tmpDir = join(this.root, 'tmp');
        mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        const part = join(tmpDir, `${expected}.${process.pid}.${randomBytes(4).toString('hex')}.part`);
        const fd = openSync(part, 'wx', 0o600);
        try {
          let offset = 0;
          while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
          try { fsyncSync(fd); } catch {}
        } finally {
          closeSync(fd);
        }
        mkdirSync(dirname(blob), { recursive: true, mode: 0o700 });
        renameSync(part, blob);
        fsyncDir(dirname(blob));
      }
      const prior = this.readRecord(ws, fid, vid);
      const keepAttested = !resetAttestation && prior && prior.sha256 === expected && prior.attested_at
        ? prior.attested_at : null;
      const record = {
        schema: RECORD_SCHEMA,
        workspace_id: ws,
        file_id: fid,
        version_id: vid,
        sha256: expected,
        bytes: buf.length,
        mime: mime || null,
        filename_hint: filename || prior?.filename_hint || null,
        stored_at: prior && prior.sha256 === expected && prior.stored_at ? prior.stored_at : now,
        source: source || prior?.source || 'persist',
        attested_at: keepAttested,
        bridge: bridge || prior?.bridge || null,
        content_checked_at: resetAttestation ? null : (prior?.content_checked_at || null),
      };
      this.writeRecord(record);
      return { record, stored: true, deduped: !needWrite };
    });
  }

  // ----------------------------------------------------------------- read ---

  /**
   * Read a durable copy for rehydration. Never returns bytes whose hash does not match:
   * a corrupt blob is moved to quarantine and the record flagged `corrupt`.
   * Returns { ok: true, bytes, record } or { ok: false, reason, record }.
   */
  read(workspace, { fileId, versionId, sha256 } = {}) {
    const ws = workspace ? safeId(workspace, 'workspace') : null;
    let rec = ws ? this.findRecord(ws, { fileId, versionId, sha256 }) : null;
    if (!rec && !ws && sha256) rec = this.findRecord(null, { fileId, versionId, sha256 });
    if (!rec) return { ok: false, reason: 'missing', record: null };
    const recWs = rec.workspace_id;
    if (rec.lost) return { ok: false, reason: 'missing', record: rec };
    const blob = this.blobPath(recWs, rec.sha256);
    if (!existsSync(blob)) return { ok: false, reason: 'missing', record: rec };
    let buf;
    try { buf = readFileSync(blob); } catch { return { ok: false, reason: 'missing', record: rec }; }
    if (buf.length !== Number(rec.bytes) || sha256Hex(buf) !== rec.sha256) {
      this._quarantineFile(recWs, rec.sha256, 'hash_mismatch_on_read');
      const updated = { ...rec, corrupt: true, corrupt_at: new Date().toISOString() };
      this.writeRecord(updated);
      return { ok: false, reason: 'corrupt', record: updated };
    }
    return { ok: true, bytes: buf, record: rec };
  }

  /** Re-hash one record's blob without quarantining; caller decides what to do. */
  verifyOne(workspace, { fileId, versionId } = {}) {
    const rec = this.findRecord(workspace, { fileId, versionId });
    if (!rec) return { ok: false, reason: 'missing', record: null };
    const blob = this.blobPath(rec.workspace_id, rec.sha256);
    if (!existsSync(blob)) return { ok: false, reason: 'missing', record: rec };
    try {
      const buf = readFileSync(blob);
      if (buf.length !== Number(rec.bytes)) return { ok: false, reason: 'size_mismatch', record: rec, actual_bytes: buf.length };
      const hash = sha256Hex(buf);
      if (hash !== rec.sha256) return { ok: false, reason: 'hash_mismatch', record: rec, actual: hash };
      return { ok: true, record: rec, bytes: buf.length };
    } catch {
      return { ok: false, reason: 'missing', record: rec };
    }
  }

  _quarantineFile(workspace, sha256, reason = 'corrupt') {
    const blob = this.blobPath(workspace, sha256);
    if (!existsSync(blob)) return null;
    const dir = this.quarantineDir(workspace);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dest = join(dir, `${sha256}.${process.pid}.${Date.now()}`);
    try { renameSync(blob, dest); } catch { try { rmSync(blob, { force: true }); } catch {} }
    this._appendEvent({ type: 'durable.quarantine', at: new Date().toISOString(), workspace_id: workspace, sha256, reason });
    return dest;
  }

  quarantine(workspace, sha256, reason = 'corrupt') {
    const recs = this.list(workspace).filter((r) => r.sha256 === sha256);
    const dest = this._quarantineFile(workspace, sha256, reason);
    for (const rec of recs) {
      this.writeRecord({ ...rec, corrupt: true, corrupt_at: new Date().toISOString() });
    }
    return { dest, records: recs.length };
  }

  recordAttested(workspace, fileId, versionId, at = new Date().toISOString()) {
    const rec = this.findRecord(workspace, { fileId, versionId });
    if (!rec) return null;
    const updated = { ...rec, attested_at: at, corrupt: undefined, corrupt_at: undefined, lost: undefined, lost_at: undefined, lost_reason: undefined };
    for (const key of ['corrupt', 'corrupt_at', 'lost', 'lost_at', 'lost_reason']) if (updated[key] === undefined) delete updated[key];
    return this.writeRecord(updated);
  }

  markContentChecked(workspace, fileId, versionId, at = new Date().toISOString()) {
    const rec = this.findRecord(workspace, { fileId, versionId });
    if (!rec) return null;
    return this.writeRecord({ ...rec, content_checked_at: at });
  }

  /** Stop claiming possession: the local copy is gone and R2 could not be repaired. */
  invalidate(workspace, fileId, versionId, { reason = 'durable_copy_lost', at = new Date().toISOString() } = {}) {
    const rec = this.findRecord(workspace, { fileId, versionId });
    if (!rec) return null;
    const updated = {
      ...rec, attested_at: null, lost: true, lost_at: at, lost_reason: reason, corrupt: true,
    };
    this.writeRecord(updated);
    this._appendEvent({
      type: 'durable.lost', at, workspace_id: rec.workspace_id, file_id: rec.file_id,
      version_id: rec.version_id, sha256: rec.sha256, bytes: rec.bytes, reason,
    });
    return updated;
  }

  /** Remove one version's record and, when unreferenced, its blob. */
  purge(workspace, fileId, versionId) {
    const ws = safeId(workspace, 'workspace');
    const rec = this.findRecord(ws, { fileId, versionId });
    if (!rec) return { removed_record: false, removed_blob: false };
    try { rmSync(this.recordPath(ws, rec.file_id, rec.version_id), { force: true }); } catch {}
    try {
      const dir = join(this.workspaceDir(ws), 'versions', safeId(rec.file_id, 'fileId'));
      if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    } catch {}
    const stillReferenced = this.list(ws).some((r) => r.sha256 === rec.sha256);
    let removedBlob = false;
    if (!stillReferenced) {
      try { rmSync(this.blobPath(ws, rec.sha256), { force: true }); removedBlob = true; } catch {}
    }
    return { removed_record: true, removed_blob: removedBlob, record: rec };
  }

  /** Sweep stale temp leftovers from a previous crash (safe at startup). */
  cleanupTmp() {
    const tmpDir = join(this.root, 'tmp');
    let removed = 0;
    let names = [];
    try { names = readdirSync(tmpDir); } catch { return { removed }; }
    for (const name of names) {
      const path = join(tmpDir, name);
      try {
        const st = statSync(path);
        if (Number.isFinite(st.mtimeMs) && Date.now() - st.mtimeMs < 60 * 60 * 1000 && name.endsWith('.tmp')) continue;
        rmSync(path, { force: true, recursive: true });
        removed += 1;
      } catch {}
    }
    return { removed };
  }

  // --------------------------------------------------------- bookkeeping ---

  readState(name) {
    try { return JSON.parse(readFileSync(join(this.root, name), 'utf8')); } catch { return null; }
  }

  writeState(name, value) {
    writeAtomic(join(this.root, name), `${JSON.stringify(value, null, 2)}\n`);
    return value;
  }

  _appendEvent(event) {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const path = join(this.root, 'events.jsonl');
      const line = `${JSON.stringify(event)}\n`;
      writeAtomic(path, `${existsSync(path) ? readFileSync(path, 'utf8') : ''}${line}`);
    } catch { /* audit trail must never break a job */ }
  }

  events(limit = 50) {
    try {
      const lines = readFileSync(join(this.root, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  stats() {
    const records = this.list();
    const lost = records.filter((r) => r.lost).length;
    const corrupt = records.filter((r) => r.corrupt && !r.lost).length;
    const attested = records.filter((r) => r.attested_at && !r.lost).length;
    const shas = new Set(records.map((r) => `${r.workspace_id}:${r.sha256}`));
    return {
      entries: records.length,
      attested,
      lost,
      corrupt,
      blobs: shas.size,
      bytes: records.reduce((sum, r) => sum + Number(r.bytes || 0), 0),
      reconciled: this.readState('reconcile-status.json'),
      root: this.root,
    };
  }
}

// ---------------------------------------------------------------- helpers ---

function noop() {}

function ioLog(log) {
  return {
    info: (line) => (log?.info || log?.log || noop)(line),
    error: (line) => (log?.error || noop)(line),
  };
}

function statusOf(error) {
  const status = Number(error?.status || 0);
  if (status) return status;
  const match = /->\s*(\d{3})\b/.exec(String(error?.message || ''));
  return match ? Number(match[1]) : 0;
}

function isRetryableHttp(error) {
  const status = statusOf(error);
  if (!status) return true; // transport failure
  return status === 408 || status === 429 || status >= 500;
}

function isGoneHttp(error) {
  const status = statusOf(error);
  return status === 404 || status === 409 || status === 410;
}

async function apiRaw(api, path, opts = {}) {
  const result = await api(path, { ...opts, raw: true });
  if (result instanceof Uint8Array) return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
  if (Buffer.isBuffer(result)) return result;
  if (result && result.bytes instanceof Uint8Array) return Buffer.from(result.bytes);
  if (result instanceof ArrayBuffer) return Buffer.from(result);
  return Buffer.from(result || '');
}

function bridgeInfo({ worker, bridgeLabel, bridgeHost } = {}) {
  return {
    label: bridgeLabel || `${worker || 'orbit-bridge'}@${bridgeHost || hostname()}`,
    host: bridgeHost || hostname(),
    worker: worker || 'orbit-bridge',
  };
}

// ------------------------------------------------------------- reconcile ---

/**
 * Lightweight periodic reconciliation of the managed durable store (Ken addendum A.1).
 *
 * Cheap by construction: every cycle stats every entry (existence + size), and hashes
 * only a bounded slice — oldest-unchecked first, capped by count and bytes — so every
 * entry is content-verified on some cadence without continuous hashing and without any
 * model call.
 *
 * - Missing/corrupt local copy while R2 still has the blob → re-download, verify,
 *   rewrite atomically, then re-attest (refreshes server `verified_at`).
 * - Missing/corrupt local copy AND R2 gone → invalidate the manifest entry, record the
 *   loss, never claim durable.
 */
export async function reconcileDurableStore({
  store, api, worker, bridgeLabel, bridgeHost, log,
  now = new Date().toISOString(),
  maxHashChecks = DEFAULT_RECONCILE_MAX_HASH_CHECKS,
  maxHashBytes = DEFAULT_RECONCILE_MAX_HASH_BYTES,
  repair = true,
} = {}) {
  const out = ioLog(log);
  const bridge = bridgeInfo({ worker, bridgeLabel, bridgeHost });
  const counters = {
    at: now, entries: 0, checked: 0, hashed: 0, repaired: 0,
    missing: 0, corrupt: 0, lost: 0, errors: 0,
  };
  const records = store.list();
  counters.entries = records.length;
  if (!records.length) {
    store.writeState('reconcile-status.json', counters);
    return counters;
  }

  const repairRecord = async (rec, kind) => {
    if (!repair) return 'skipped';
    const fileId = encodeURIComponent(rec.file_id);
    const versionId = encodeURIComponent(rec.version_id);
    let bytes;
    try {
      bytes = await apiRaw(api, `/bridge/files/${fileId}/versions/${versionId}/blob`, { method: 'GET' });
    } catch (error) {
      if (isGoneHttp(error)) {
        if (kind === 'corrupt') store.quarantine(rec.workspace_id, rec.sha256, 'corrupt');
        store.invalidate(rec.workspace_id, rec.file_id, rec.version_id, { reason: 'durable_copy_lost', at: now });
        out.info(`files reconcile: lost ${rec.file_id} ${rec.version_id} (local ${kind}, R2 gone)`);
        return 'lost';
      }
      out.error(`files reconcile: repair fetch failed for ${rec.file_id} ${rec.version_id}: ${error.message}`);
      return 'error';
    }
    const actual = sha256Hex(bytes);
    if (actual !== rec.sha256 || bytes.length !== Number(rec.bytes)) {
      out.error(`files reconcile: R2 bytes mismatch for ${rec.file_id} ${rec.version_id}`);
      return 'error';
    }
    try {
      await store.put(rec.workspace_id, {
        fileId: rec.file_id, versionId: rec.version_id, sha256: rec.sha256, bytes,
        mime: rec.mime, filename: rec.filename_hint, source: rec.source,
        bridge: rec.bridge || bridge.label, now, resetAttestation: true,
      });
    } catch (error) {
      out.error(`files reconcile: repair write failed for ${rec.file_id} ${rec.version_id}: ${error.message}`);
      return 'error';
    }
    try {
      await api(`/files/${fileId}/versions/${versionId}/durable`, {
        method: 'POST',
        body: {
          sha256: rec.sha256, bytes: Number(rec.bytes), verified_at: now,
          bridge, job_id: null,
        },
      });
      store.recordAttested(rec.workspace_id, rec.file_id, rec.version_id, now);
    } catch (error) {
      out.error(`files reconcile: re-attest failed for ${rec.file_id} ${rec.version_id}: ${error.message}`);
      return 'repaired_unattested';
    }
    out.info(`files reconcile: repaired ${rec.file_id} ${rec.version_id} from R2`);
    return 'repaired';
  };

  // 1. Cheap pass: stat + size for every entry.
  const healthy = [];
  for (const rec of records) {
    counters.checked += 1;
    let kind = 'ok';
    const blob = store.blobPath(rec.workspace_id, rec.sha256);
    try {
      const st = statSync(blob);
      if (Number(st.size) !== Number(rec.bytes)) kind = 'corrupt';
    } catch {
      kind = 'missing';
    }
    if (kind === 'ok') { healthy.push(rec); continue; }
    if (kind === 'missing') counters.missing += 1;
    else counters.corrupt += 1;
    if (repair) {
      const outcome = await repairRecord(rec, kind);
      if (outcome === 'repaired' || outcome === 'repaired_unattested') counters.repaired += 1;
      else if (outcome === 'lost') counters.lost += 1;
      else if (outcome === 'error') counters.errors += 1;
    }
  }

  // 2. Rotating bounded hash slice: oldest-unchecked first, capped by count and bytes.
  const candidates = healthy
    .slice()
    .sort((a, b) => String(a.content_checked_at || '').localeCompare(String(b.content_checked_at || ''))
      || String(a.stored_at || '').localeCompare(String(b.stored_at || '')));
  let hashCount = 0;
  let hashBytes = 0;
  for (const rec of candidates) {
    if (hashCount >= maxHashChecks) break;
    if (hashBytes + Number(rec.bytes || 0) > maxHashBytes && hashCount > 0) continue;
    let buf;
    try { buf = readFileSync(store.blobPath(rec.workspace_id, rec.sha256)); } catch { continue; }
    hashCount += 1;
    hashBytes += buf.length;
    counters.hashed += 1;
    const actual = sha256Hex(buf);
    if (actual === rec.sha256 && buf.length === Number(rec.bytes)) {
      store.markContentChecked(rec.workspace_id, rec.file_id, rec.version_id, now);
      continue;
    }
    counters.corrupt += 1;
    store.quarantine(rec.workspace_id, rec.sha256, 'hash_mismatch_reconcile');
    if (repair) {
      const outcome = await repairRecord(rec, 'corrupt');
      if (outcome === 'repaired' || outcome === 'repaired_unattested') counters.repaired += 1;
      else if (outcome === 'lost') counters.lost += 1;
      else if (outcome === 'error') counters.errors += 1;
    }
  }

  store.writeState('reconcile-status.json', counters);
  return counters;
}

// ------------------------------------------------------------ job handlers ---

function makeLogger(log) {
  const out = ioLog(log);
  return {
    info: out.info,
    error: out.error,
    job: (job, outcome, detail = '') =>
      out.info(`files job ${job.id} ${job.kind} ${outcome}${detail ? ` (${detail})` : ''}`),
  };
}

async function failJob(api, job, claimToken, error, retryable, logger) {
  try {
    await api(`/bridge/files/jobs/${encodeURIComponent(job.id)}/fail`, {
      method: 'POST',
      body: { error: String(error).slice(0, 300), retryable: Boolean(retryable), claim_token: claimToken },
    });
  } catch (e) {
    // 409 not_claimed means the server already moved the job (e.g. 429 backoff) — harmless.
    if (statusOf(e) !== 409) logger.error(`files job ${job.id} fail report: ${e.message}`);
  }
  logger.job(job, 'failed', String(error).slice(0, 120));
  return { ok: false, job, error: String(error), retryable: Boolean(retryable) };
}

async function runPersistJob({ api, store, workspace, job, claimToken, bridge, maxBytes, now, logger }) {
  if (Number(job.bytes) > maxBytes) {
    return failJob(api, job, claimToken, 'file_too_large', false, logger);
  }
  const fileId = encodeURIComponent(job.file_id);
  const versionId = encodeURIComponent(job.version_id);
  let bytes;
  try {
    bytes = await apiRaw(api, `/bridge/files/${fileId}/versions/${versionId}/blob`, { method: 'GET' });
  } catch (error) {
    const retryable = isRetryableHttp(error);
    return failJob(api, job, claimToken, retryable ? `download_failed: ${error.message}` : 'blob_unavailable', retryable, logger);
  }
  if (bytes.length > maxBytes) {
    return failJob(api, job, claimToken, 'file_too_large', false, logger);
  }
  const actual = sha256Hex(bytes);
  if (actual !== job.sha256 || (Number.isFinite(Number(job.bytes)) && bytes.length !== Number(job.bytes))) {
    return failJob(api, job, claimToken,
      `download_mismatch: got ${actual} (${bytes.length}B), expected ${job.sha256} (${job.bytes}B)`, true, logger);
  }
  try {
    await store.put(workspace, {
      fileId: job.file_id, versionId: job.version_id, sha256: job.sha256, bytes,
      mime: job.mime, filename: job.filename, source: 'persist', bridge: bridge.label, now, maxBytes,
    });
  } catch (error) {
    return failJob(api, job, claimToken, error.code || error.message, false, logger);
  }
  // Post-write confirmation: hash the local file we actually wrote, not the memory buffer.
  const local = store.verifyOne(workspace, { fileId: job.file_id, versionId: job.version_id });
  if (!local.ok) {
    if (local.reason === 'hash_mismatch' || local.reason === 'size_mismatch') {
      store.quarantine(workspace, job.sha256, 'local_hash_mismatch');
    }
    return failJob(api, job, claimToken, 'local_hash_mismatch', false, logger);
  }
  try {
    await api(`/files/${fileId}/versions/${versionId}/durable`, {
      method: 'POST',
      body: {
        sha256: local.record.sha256,
        bytes: Number(local.record.bytes),
        verified_at: now,
        bridge,
        job_id: job.id,
      },
    });
  } catch (error) {
    const retryable = isRetryableHttp(error);
    return failJob(api, job, claimToken, `attest_failed: ${error.message}`, retryable, logger);
  }
  store.recordAttested(workspace, job.file_id, job.version_id, now);
  logger.job(job, 'done');
  return { ok: true, job, kind: 'persist' };
}

async function runRehydrateJob({ api, store, workspace, job, claimToken, logger }) {
  const local = store.read(workspace, { fileId: job.file_id, versionId: job.version_id, sha256: job.sha256 });
  if (!local.ok) {
    const reason = local.reason === 'corrupt' ? 'local_hash_mismatch' : 'durable_copy_missing';
    return failJob(api, job, claimToken, reason, false, logger);
  }
  if (sha256Hex(local.bytes) !== job.sha256 || local.bytes.length !== Number(job.bytes)) {
    store.quarantine(workspace, job.sha256, 'rehydrate_hash_mismatch');
    return failJob(api, job, claimToken, 'local_hash_mismatch', false, logger);
  }
  const fileId = encodeURIComponent(job.file_id);
  const versionId = encodeURIComponent(job.version_id);
  try {
    await api(`/bridge/files/${fileId}/versions/${versionId}/blob`, {
      method: 'PUT',
      body: local.bytes,
      headers: {
        'content-type': job.mime || 'application/octet-stream',
        'x-orbit-job': job.id,
        'x-orbit-claim-token': claimToken,
        'x-orbit-sha256': job.sha256,
      },
    });
  } catch (error) {
    const retryable = isRetryableHttp(error);
    return failJob(api, job, claimToken, `restore_failed: ${error.message}`, retryable, logger);
  }
  logger.job(job, 'done');
  return { ok: true, job, kind: 'rehydrate' };
}

async function runPurgeJob({ api, store, workspace, job, claimToken, logger }) {
  const result = store.purge(workspace, job.file_id, job.version_id);
  try {
    await api(`/bridge/files/jobs/${encodeURIComponent(job.id)}/complete`, {
      method: 'POST',
      body: { claim_token: claimToken },
    });
  } catch (error) {
    return failJob(api, job, claimToken, `complete_failed: ${error.message}`, isRetryableHttp(error), logger);
  }
  logger.job(job, 'done', result.removed_blob ? 'record+blob removed' : 'record removed');
  return { ok: true, job, kind: 'purge' };
}

/**
 * One files tick for the bridge poll loop (ARCHITECTURE §5.5).
 *
 * - One `GET /bridge/files/jobs?limit=5` per tick.
 * - Bounded work: at most `maxRehydrate` rehydrate, `maxPurge` purge, `maxPersist` persist
 *   jobs per tick (defaults 1 / 1 / 2).
 * - Runs the periodic reconciliation when due (and on the first tick after startup);
 *   `reconcileIntervalMs` defaults to ORBIT_BRIDGE_RECONCILE_INTERVAL_MS (6 h).
 * - Never invokes an agent runtime, writes a Work object, or touches the outbox.
 */
export async function filesTick({
  api, store, worker = 'orbit-bridge', bridgeLabel, bridgeHost,
  workspace = 'default',
  log, now = new Date().toISOString(),
  maxBytes = DEFAULT_MAX_BYTES,
  maxPersist = 2, maxRehydrate = 1, maxPurge = 1,
  reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
  reconcileNow = false,
  reconcileMaxHashChecks = DEFAULT_RECONCILE_MAX_HASH_CHECKS,
  reconcileMaxHashBytes = DEFAULT_RECONCILE_MAX_HASH_BYTES,
  reconcile = true,
} = {}) {
  const logger = makeLogger(log);
  const bridge = bridgeInfo({ worker, bridgeLabel, bridgeHost });
  const summary = {
    listed: 0, claimed: 0, persisted: 0, rehydrated: 0, purged: 0, failed: 0, reconciled: null, errors: [],
  };
  if (!api || !store) throw new DurableStoreError('missing_deps', 'filesTick needs api and store');

  try {
    const { jobs = [] } = await api('/bridge/files/jobs?limit=5');
    summary.listed = jobs.length;
    const budgets = { persist: maxPersist, rehydrate: maxRehydrate, purge: maxPurge };
    for (const job of jobs) {
      if ((budgets[job.kind] || 0) <= 0) continue;
      budgets[job.kind] -= 1;
      let claimed;
      try {
        claimed = await api(`/bridge/files/jobs/${encodeURIComponent(job.id)}/claim`, {
          method: 'POST',
          body: { worker: bridge.label },
        });
      } catch (error) {
        if (statusOf(error) !== 409) {
          summary.errors.push(`claim ${job.id}: ${error.message}`);
          logger.error(`files job ${job.id} claim failed: ${error.message}`);
        }
        continue;
      }
      summary.claimed += 1;
      const claimToken = claimed.claim_token;
      const jobBody = claimed.job || job;
      let result;
      if (job.kind === 'persist') {
        result = await runPersistJob({ api, store, workspace, job: jobBody, claimToken, bridge, maxBytes, now, logger });
        if (result.ok) summary.persisted += 1;
      } else if (job.kind === 'rehydrate') {
        result = await runRehydrateJob({ api, store, workspace, job: jobBody, claimToken, logger });
        if (result.ok) summary.rehydrated += 1;
      } else if (job.kind === 'purge') {
        result = await runPurgeJob({ api, store, workspace, job: jobBody, claimToken, logger });
        if (result.ok) summary.purged += 1;
      } else {
        result = await failJob(api, jobBody, claimToken, 'unknown_job_kind', false, logger);
      }
      if (!result.ok) summary.failed += 1;
    }
  } catch (error) {
    // Transport errors in the files tick are logged and never break the action poller.
    summary.errors.push(`jobs: ${error.message}`);
    logger.error(`files tick: ${error.message}`);
  }

  if (reconcile) {
    try {
      const last = store.readState('reconcile-status.json');
      const lastMs = last && last.at ? Date.parse(last.at) : 0;
      const nowMs = Date.parse(now);
      const due = reconcileNow || !lastMs || !Number.isFinite(nowMs)
        || nowMs - lastMs >= reconcileIntervalMs;
      if (due) {
        summary.reconciled = await reconcileDurableStore({
          store, api, worker, bridgeLabel, bridgeHost, log, now,
          maxHashChecks: reconcileMaxHashChecks, maxHashBytes: reconcileMaxHashBytes,
        });
        const c = summary.reconciled;
        logger.info(`files reconcile: entries=${c.entries} checked=${c.checked} hashed=${c.hashed} `
          + `repaired=${c.repaired} missing=${c.missing} corrupt=${c.corrupt} lost=${c.lost} errors=${c.errors}`);
      }
    } catch (error) {
      summary.errors.push(`reconcile: ${error.message}`);
      logger.error(`files reconcile: ${error.message}`);
    }
  }
  return summary;
}
