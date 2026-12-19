# Durable files (agent-side custody, auto-persist, auto-retrieval)

Implements the bridge half of the Great Sage corrective design
(`evidence/corrective/C02/ARCHITECTURE.md` §4–§5, plus Ken's 14:30 PT addendum §A.1).

The bridge process already polls Orbit for actions. The same poll loop now also calls
`filesTick()` from `durable-files.mjs`. **The agent is not involved**: no LLM turn, no
approval, no Work session, no outbox. Nothing on the agent side needs configuration —
this is automatic once the bridge is running.

## What the bridge does

| Job | Action |
|---|---|
| `persist` | download every new binary file/version from Orbit (bounded by `ORBIT_FILES_MAX_BYTES`, default 25 MiB), verify sha256, write it to the durable store atomically, re-hash the local file, then POST the durable attestation (`/files/:id/versions/:vid/durable`) with the job id. |
| `rehydrate` | read the durable local copy, verify its sha256, PUT the bytes back to Orbit (`/bridge/files/:id/versions/:vid/blob`) so the same version id becomes active again. A missing or corrupt local copy fails the job non-retryably (`durable_copy_missing` / `local_hash_mismatch`) so the UI shows a clear state instead of spinning. |
| `purge` | delete the manifest record, and the blob only when no other record in the workspace references that sha, then complete the job. |

Jobs are retried by the server's own backoff; the bridge only reports failures with
`retryable` true/false. Per tick the bridge takes at most 1 rehydrate, 1 purge and 2
persist jobs from one `GET /bridge/files/jobs?limit=5`.

## Durable store layout

Default root: `$ORBIT_BRIDGE_STATE_DIR/durable-files`
(`~/.local/state/orbit-bridge/<environment>/durable-files`); override with
`ORBIT_DURABLE_FILES_DIR`. Each bridge environment has its own root so production and
staging never share custody of bytes.

```
<root>/
  <workspace>/blobs/<sha[0:2]>/<sha256>                 exact bytes (content-addressed)
  <workspace>/versions/<file_id>/<version_id>.json      manifest record (commit point)
  <workspace>/quarantine/<sha256>.<pid>.<ts>            corrupt bytes, never served
  tmp/                                                  partial downloads
  reconcile-status.json                                 last reconciliation counters
  events.jsonl                                          loss/quarantine audit trail
```

- A blob is written and verified (fsync + atomic rename) **before** the manifest record.
- Content-addressed dedupe: one blob per sha per workspace; records reference it.
- Orbit eviction and GC never touch this directory. Only a server-issued `purge`, the
  operator CLI `orbit files durable prune`, or quarantine on hash mismatch remove bytes.
- `ORBIT_BRIDGE_FILES=0` disables the files tick entirely (rollback lever, no redeploy).

## Periodic reconciliation (Addendum A.1)

On startup and every `ORBIT_BRIDGE_RECONCILE_INTERVAL_MS` (default 6 h):

1. **Cheap pass** — `stat` + size for every manifest entry.
2. **Rotating hash slice** — hash the oldest-unchecked entries first, capped by count
   (default 8) and bytes (default 64 MiB) per cycle. No continuous full-store hashing.
3. **Repair** — if the local copy is missing or corrupt while R2 still holds the blob,
   re-download it, verify sha256, rewrite the durable file atomically, then re-attest
   (refreshing the server's `verified_at` freshness stamp).
4. **Loss** — if the local copy is gone and R2 is gone too, the manifest entry is
   invalidated (`lost: true`), an event is recorded, and the bridge stops refreshing its
   attestation. It never claims possession of a file it does not have.

Counters from the last run (`entries`, `checked`, `hashed`, `repaired`, `missing`,
`corrupt`, `lost`, `errors`) are written to `<root>/reconcile-status.json`, shown by
`orbit files durable status`, and logged one line per repair/loss.

## Inspecting the store

```
orbit files durable list [--json]
orbit files durable status <file-id|path> [--json]
orbit files durable verify [<file-id>] [--json]
```

`status` joins the local manifest record with `GET /files/:id` and
`GET /files/:id/content-status` (`attested`, `state`, `expires_at`, `local_copy`
present/missing/corrupt). `verify` re-hashes local blobs and exits 1 on any mismatch.
