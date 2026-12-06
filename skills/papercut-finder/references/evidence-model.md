# Evidence model — symptom, signature, cause, root cause

The central failure this model prevents: a broad error category is presented as one defect because the
counts look impressive. The source fixture had `path-missing ×61` across 47 sessions, but it combined a
retired path, missing temp files, and wrong repository directories. Only one of those was a single fixable
defect. `rate-limit ×15` was only 3 sessions, including a duplicate burst. `json-parse ×19` grouped
different bad commands and upstream responses with no single fix.

## 1. The four layers

### Symptom

The observed failure text and time. This is what the agent saw.

```
sed: can't read /old/map.md: No such file or directory
```

### Signature

A coarse class used to search and to suggest candidates. It is **not** a defect and **not** a fix target.

```
path-missing
```

Common signatures: `path-missing`, `cmd-missing`, `json-parse`, `rate-limit`, `timeout`, `auth-denied`,
`edit-no-match`, `http-404`, `other`.

### Cause

The concrete normalized failure behind the signature. This is the unit of grouping.

```
/old/map.md
```

Derivation rules:

- keep the missing path, the command name, the parser marker, the provider, or the operation scope;
- strip volatile ids, timestamps, line numbers, and hashes;
- do not strip the detail that distinguishes two fixes.

Two `path-missing` events for `/old/map.md` and `/tmp/other.txt` are two causes. Two `json-parse` events
with `Expecting value` and `Extra data` are two causes. Two `cmd-missing` events for `jq` and `magick` are
two causes.

### Root cause

The mechanism, only when the evidence supplies it.

```
the scheduled job still references the pre-rename path
```

Status:

| Status | Definition | Card? |
|---|---|---|
| `confirmed` | The mechanism is established for every event of that cause, and the events agree. | Yes, if a durable fix exists and coverage is adequate. |
| `suspected` | Some evidence points to a mechanism, but it is not established. | No; separate section. |
| `unknown` | Only the symptom is known. | No; investigate next week. |

Never infer a root cause from the signature. "It is a path problem, so the rename caused it" is a guess, and
the source fixture shows why: the rename explained only one of the missing-path causes.

## 2. Recurrence

**Recurrence = distinct sessions affected.**

| Case | Sessions | Occurrences | Recurring? |
|---|---|---|---|
| One session, 13 identical errors | 1 | 13 | No — a burst |
| Two sessions, one error each | 2 | 2 | Yes |
| Three sessions, five errors each | 3 | 15 | Yes |
| No session ids | unknown | n | Not established |

Rules:

- Deduplicate retries inside one session for recurrence.
- Report raw occurrences separately; they describe effort, not recurrence.
- If session ids are missing, do not claim recurrence. Report the gap.
- A user report is one session. It needs a second session or a verified repeated mechanism.

## 3. Fix readiness

An item is actionable only when all of these hold:

1. it recurs across at least two distinct sessions;
2. its root cause is `confirmed`;
3. a durable fix is proposed;
4. the fix is cheap and safe enough for a decision;
5. coverage is complete, ≥5 sessions, ≥7 days.

If any is missing, the item goes in the report but not the fix card. This is deliberately conservative: a
confident-sounding guess should not consume the week's decision.

## 4. Ranking

For actionable items, rank by:

1. distinct sessions affected;
2. unnecessary effort per occurrence (the workaround cost);
3. confidence in the root cause;
4. fix cost and risk;
5. whether the fix prevents a class of failures or one instance.

Do not bundle different mechanisms to make the report look bigger. If two confirmed causes are genuinely
one mechanism, group them and say so; if they are different, keep them separate.

## 5. Worked example

Raw report:

```
path-missing — 61 sightings (bash/exec/read)
```

Decomposition:

| Cause | Sessions | Root cause | Status | Action |
|---|---|---|---|---|
| `/old/map.md` (retired path) | 3 | the scheduled job still references the pre-rename path | confirmed | fix the path source |
| `/tmp/missing-*.txt` | 12 | temp files are read after a cleanup step | suspected | investigate |
| `/wrong/repo/dir` | 7 | a command runs from the wrong working directory | confirmed | fix the working directory |
| other paths | 39 | unknown, unrelated | unknown | do not card |

The broad signature was one row; the causes are four different findings, and only two were fixable with
evidence. That is the difference between a papercut report and an error count.

## 6. What not to do

- Do not group by signature and call the total "recurrence".
- Do not treat a retry burst as many sessions.
- Do not call a suspected cause confirmed because the fix sounds plausible.
- Do not bundle unrelated causes into "fix the top 3".
- Do not claim a trend from a partial scan.
- Do not mark a cause fixed because a change was made; mark it fixed when verification shows the failure
  stopped.
