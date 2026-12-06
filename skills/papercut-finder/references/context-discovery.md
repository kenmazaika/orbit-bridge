# Context discovery — papercut finder

The papercut workflow needs **execution evidence**. A profile, a goals document, or a project map is not a
substitute for tool calls, errors, retries, and recoveries.

## 1. Execution sources

Probe in this order:

1. **Session transcripts / agent history**
   - Tool calls and tool results, especially results marked as errors.
   - Retries, fallbacks, and workarounds inside successful sessions.
   - The session id is essential for recurrence; capture it.

2. **Execution logs / job history**
   - Scheduled jobs, cron runs, background tasks, command output, exit codes.
   - Jobs that failed and were retried; jobs that timed out mid-phase.

3. **Agent memory notes**
   - Lines containing "had to", "workaround", "the fix was", "root cause", "turned out", "only works",
     "silently", "manual".
   - These are leads, not evidence on their own; confirm against an execution record.

4. **Prior papercut registry and receipts**
   - What was already found, fixed, documented, or dismissed.
   - A fixed cause that returns is a regression, not a new finding.

5. **User-reported friction**
   - A message naming a repeated annoyance.
   - It counts as one report; recurrence still needs a second session or a verified repeated mechanism.

## 2. Adapters

The workflow is runtime-agnostic. An adapter should provide:

| Operation | Requirement |
|---|---|
| `list_sessions(window)` | Returns session ids and their time range. |
| `iter_events(session)` | Yields normalized events: time, session, tool, status, message, optional root cause/fix. |
| `list_jobs(window)` | Returns job runs with status and error text. |
| `read_memory_notes(window)` | Returns friction-like lines with dates. |
| `read_registry()` | Returns prior causes and resolutions. |

If an adapter is unavailable, coverage is partial. Do not reconstruct the missing source from memory or
imagination.

## 3. The normalized event shape

```json
{
  "at": "2026-12-05T10:00:00-08:00",
  "session": "s-1",
  "tool": "bash",
  "status": "error",
  "message": "sed: can't read /old/map.md: No such file or directory",
  "root_cause": "optional; only when verified",
  "fix": "optional; only when proposed"
}
```

`message` should be the real failure text, not a summary. Do not include secrets; redact tokens, keys, and
private message content before writing the event file.

## 4. Coverage table

Write it before the report:

| Source | Status | Sessions | Window | What it gave |
|---|---|---|---|---|
| sessions | complete · partial · unavailable | n | days | tool errors and recoveries |
| jobs | … | n | days | failed/timed-out runs |
| memory | … | — | days | friction notes |
| registry | … | — | — | prior causes and resolutions |
| user report | — | — | — | one reported annoyance |

Then state:

- **Coverage status:** `complete`, `partial`, or `unknown`.
- **Sessions observed:** a number. If unknown, say unknown.
- **Window:** days.
- **Deduplication:** whether retries inside a session were collapsed.

A fix card requires complete coverage, at least 5 sessions, and at least 7 days. Anything less is a report,
not a card.

## 5. Tiers

### Rich

Complete execution evidence, ≥5 sessions, ≥7 days. Full scan, recurrence, root-cause verification, card if
actionable.

### Moderate

Partial coverage or a short window. Scan and report internally; no fix card. Name the gap and what would
make the next report eligible.

### Sparse

No usable execution history. Do not claim recurrence. Write a coverage note. At most once per 30 days, one
setup card naming the single source to connect. Do not ask for a profile.

## 6. Privacy and redaction

- Read only sources the user made available.
- Redact credentials, tokens, private message content, and employer-confidential material before writing an
  event file or a report.
- A report should contain the failure text needed to identify the cause, not the whole session.
- Do not exfiltrate private material into an Inbox card.

## 7. What counts as "not enough history"

- Fewer than 5 distinct sessions.
- A window shorter than 7 days.
- Only memory notes, no execution evidence.
- Session ids missing, so recurrence cannot be established.
- A source is unavailable and would plausibly contain the relevant failures.

In all of these, say so. An honest "not enough history" is more useful than a fabricated trend.
