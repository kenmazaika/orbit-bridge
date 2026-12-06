# Dedupe, per-day cap, and retry protection

Two deterministic invariants and three duplicate checks. The prose contract is not enough for either; the
guard script enforces the invariants, and the run must write the evidence.

## 1. The send ledger

`state/quickwins.json`:

```json
{
  "schema_version": 2,
  "sends": [
    {
      "at": "2026-12-05T08:03:11-08:00",
      "date": "2026-12-05",
      "key": "qw-2026-12-05-popup-routing",
      "subject": "Make the popups deliver the sequence they promise",
      "status": "delivered-to-inbox",
      "destination_id": "itm_9f2c1a7e",
      "read_back_at": "2026-12-05T08:03:12-08:00",
      "note": "GET /inbox/itm_9f2c1a7e returned the item"
    }
  ]
}
```

Statuses — the destination states are distinct and truthful. A local write is never `sent`:

| Status | Meaning | Next action |
|---|---|---|
| `intent` | A send was started; outcome not yet known. | Reconcile at the destination before doing anything else. |
| `held` | Nothing was sent: duplicate, per-day cap, or abstention. | No slot consumed; name the best candidate in `00-held.md`. |
| `written-to-outbox` | The card is durable locally; the destination is **not** confirmed. | Retry with the same key; never describe it as delivered. |
| `delivered-to-feed` | The product API read back the published Feed (dispatch) item. | Same key is a duplicate; same day is held. |
| `delivered-to-inbox` | The product API read back the Inbox item. | Same key is a duplicate; same day is held. |
| `delivery-failed` | The destination refused, or read back a different item. | May retry the same key after fixing the cause. |
| `unknown` | The outcome is ambiguous (timeout, crash after call). | Reconcile at the destination; never blind-retry. |

`sent` is not a valid state. The guard rejects it, and a schema-v1 ledger row that says
`sent` without a `destination_id` proves nothing about the destination — it is treated as
unverified and forces a reconcile. That is the D4 correction applied to history.

## 2. The per-day cap

**At most one new card per calendar day, however many runs fire.**

- The check is on the destination's date, not the run's date field alone.
- An open card from an earlier day does not hold today's slot; it is aged separately.
- A second card on the same day is held, even if the first card came from a retry storm.
- The cap is a deterministic invariant. It is not a quality claim and it does not fix poor candidate
  selection; it only prevents a run storm from spending the user's attention twice.

## 3. Retry protocol

The failure the guard prevents: a send succeeds at the destination but the local process dies before
recording it, and the retry sends a second card.

1. Record `intent` before the destination call.
2. Call `scripts/deliver.py publish --destination inbox` with the stable idempotency key. It
   writes the outbox first, posts the item, and reads it back from the product API.
3. Record the state the deliverer returned: `delivered-to-inbox` **only** with the
   `destination_id` the read-back produced; `written-to-outbox` when the item is local but
   unconfirmed; `delivery-failed` on a refusal or a read-back mismatch.
4. On the next run, `check` returns `reconcile` for `intent`, `unknown`,
   `written-to-outbox`, or a legacy unverified `sent`. Read the destination by key:
   - card exists → record `delivered-to-inbox` with its id, do not send;
   - no card → record `delivery-failed`, then proceed within the day cap.

Never record `delivered-to-*` from the local write alone. The guard refuses that record
without a destination id, so the mistake D4 described cannot be written down.

If the state file is unreadable or corrupt, `check` returns `denied` and the run sends nothing. A missing
state file is allowed because it is a first run; a corrupt one is not.

## 4. Three duplicate checks

### A. State ledger

Match on the **subject fingerprint**, not just the title. A reworded version of the same opportunity is a
duplicate.

- `proposed` / `pending` → open; do not duplicate.
- `accepted` / `executed` → landed; do not re-propose unless materially changed.
- `dismissed` / `declined` → needs materially new evidence, not a rewording.
- `retired-unanswered` → do not re-propose without materially changed evidence.
- `superseded` → the replacement is the active record.

### B. Live destination

Read open cards and recent outbox items. Match on subject fingerprint and key words, not exact title. A
card that exists live but not locally is still a duplicate.

### C. Open work and artifacts

Check active work, open tasks, and in-progress artifacts. If the subject is already being worked, the
opportunity is held, not carded.

## 5. Aging lifecycle

| Age | Action |
|---|---|
| 0–2 days | Leave it. It does not block a new card today; do not nudge and do not duplicate. |
| 2 days, materially new evidence on the same opportunity | Re-surface **once**: one replacement card citing the original id and the new evidence; mark the old entry `superseded`; the re-surface spends today's one-card budget. |
| 2 days, no materially new evidence | Leave it. Do not nudge, do not duplicate. |
| 3+ days | Retire locally: `status: retired-unanswered`, `disposition_checked: <date>`, `retire_reason`. The card stays in the destination because closing may be human-only; the local record no longer holds the slot. |

An unanswered card is never counted as consent. A retired card is never silently re-sent.

## 6. What the run writes

- `00-held.md` — a card already left today; name the best candidate and the card that used the slot.
- `00-none.md` — no candidate cleared the gate.
- `01-verdict.md` — one recommendation, score, floors, evidence, human action, agent action, limits,
  rejected candidates, and the guard result.
- `state/seen.json` — appended proposal with subject fingerprint and disposition.

## 7. Failure modes

| Failure | Behaviour |
|---|---|
| Guard says `held` | Stop; do not send. |
| Guard says `duplicate` | Stop; the card exists. |
| Guard says `reconcile` | Read the destination; record the true outcome; do not send until resolved. |
| Guard says `denied` | Send nothing; report the state problem. |
| Destination timeout | Record `unknown`; reconcile next run; never blind-retry. |
| Read-back mismatch | `delivery-failed`; reconcile by key; do not announce it. |
| Only the local outbox was written | `written-to-outbox`; report it as held locally, never as sent. |
| State write fails after send | Record `unknown` if possible; otherwise the next run must reconcile by key before sending. |
