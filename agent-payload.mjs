/**
 * Turn a model's final text into the object the bridge actually understands.
 *
 * Both adapters hand the bridge one JSON object on stdout. The bridge prompt asks the
 * model for exactly that object, but the agent CLI returns the model's answer as plain
 * text, so the envelope has to be parsed here. Shipping that text as `reply` was a
 * double encoding: the chat pane showed `{"reply":"…` to the person, and every other
 * field the prompt asked for — plan, result, state, and the artifact they had just
 * asked for — was dropped on the floor (D38: "put the section into an artifact" was
 * answered with a promise, because the artifact never left the model's text).
 *
 * The transport is not the answer. A model can emit a code fence, a partial object, two
 * JSON objects (a progress object then the envelope), an OpenClaw envelope whose `final`
 * carries the object, or plain prose. The parser below recovers the object in every one
 * of those cases, and when it genuinely cannot, it says so instead of forwarding the
 * envelope to a person. A malformed answer must never leak a transport field, a
 * diagnostic line or a credential into the chat pane.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Contract fields the bridge and its handlers understand. Everything else is transport. */
const PAYLOAD_KEYS = new Set([
  'reply', 'plan', 'interaction', 'result', 'continue', 'state', 'artifact',
  'markdown', 'review', 'dispositions', 'brief', 'asset', 'publication',
]);

/** Envelope fields that carry the model's own text, in preference order. */
const TEXT_CARRIERS = [
  'final', 'finalAssistantRawText', 'finalAssistantVisibleText', 'text', 'message', 'output', 'content',
];

/**
 * Action-item statuses the Orbit contract allows (K04 D3 / K05 `ActionItemStatus`).
 * `plan.items` and `result.items` are optional and agent-authored, so the parser
 * reads them defensively: a malformed or future-shaped list is dropped rather than
 * forwarded, and an unknown status is never guessed. Old payloads without `items`
 * pass through byte-for-byte.
 */
const ACTION_ITEM_STATUSES = new Set(['pending', 'active', 'done', 'failed', 'skipped', 'not_run']);

/**
 * Filter an optional action-item list.
 *
 * Keeps entries that are objects with a non-empty string `id`. A present `status`
 * must be one of the contract statuses (case-insensitive; normalized to lowercase),
 * otherwise the entry is dropped. `result.items` must carry a status (the server
 * ledgers them by status); `plan.items` may omit one because a proposed plan's
 * status is server-defaulted from the item's disposition. Every other key on a kept
 * entry survives untouched. Returns `undefined` when the input is not an array so
 * the caller can remove the unusable field.
 */
function sanitizeActionItems(raw, { requireStatus = false } = {}) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) continue;
    let status;
    if (entry.status !== undefined && entry.status !== null) {
      if (typeof entry.status !== 'string') continue;
      status = entry.status.trim().toLowerCase();
      if (!ACTION_ITEM_STATUSES.has(status)) continue;
    }
    if (requireStatus && !status) continue;
    out.push(status ? { ...entry, id, status } : { ...entry, id });
  }
  return out;
}

/** Sanitize `plan.items` or `result.items` on an object carrier, leaving other fields alone. */
function sanitizeItemsCarrier(value, requireStatus) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (!Object.prototype.hasOwnProperty.call(value, 'items')) return value;
  const items = sanitizeActionItems(value.items, { requireStatus });
  const copy = { ...value };
  if (items === undefined) delete copy.items;
  else copy.items = items;
  return copy;
}

/** How much human-facing reply we will post. The raw output is kept on disk. */
export const MAX_REPLY_CHARS = 60_000;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '');
}

/**
 * Remove credential-shaped strings from text that is about to be shown to a person or
 * posted back to Orbit. Logs stay on the user's machine; the chat pane never needs a
 * token, a bearer header or a private key.
 */
export function redactSecrets(text) {
  let out = String(text ?? '');
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[redacted private key]');
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, '$1[redacted]');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}\b/g, '$1[redacted]');
  out = out.replace(/\b(orb_(?:live|test|dev)_[A-Za-z0-9_-]{6,})\b/g, '[redacted]');
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[redacted]');
  out = out.replace(/\b(xox[baprs]-[A-Za-z0-9-]{8,})\b/g, '[redacted]');
  out = out.replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[redacted]');
  return out;
}

/** Balanced top-level `{...}` objects, ignoring braces inside JSON strings. */
export function scanJsonObjects(text) {
  const s = String(text ?? '');
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(s.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function tryParse(text) {
  try {
    const value = JSON.parse(String(text).trim());
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * A runtime error envelope is a failed turn, not an answer. Its `final`/`payloads` may
 * contain an error sentence (with an endpoint, an auth header or a credential); that text
 * must never be posted as the agent's reply. Recognize the documented OpenClaw shapes:
 * `{ok:false,status:"error",error:{…}}`, and the same with status alone or an error field.
 */
function isRuntimeFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const status = typeof value.status === 'string' ? value.status.toLowerCase() : '';
  if (value.ok === false || status === 'error' || status === 'failed' || status === 'failure') return true;
  if (value.error !== undefined && value.error !== null && value.error !== '') return true;
  return false;
}

/** The authoritative (last) object in a stream: the whole text, else the last complete object. */
function lastParsedObject(raw) {
  const whole = tryParse(raw);
  if (whole) return whole;
  const objects = scanJsonObjects(raw).map(tryParse).filter(Boolean);
  return objects.length ? objects[objects.length - 1] : null;
}

/**
 * A runtime's own text carrier is the human answer when it is not a structured document.
 * A leading `{`/`[` (after an optional code fence) is a contract attempt even when it does
 * not parse, and a `"reply":` marker outside inline code is the same signal. Everything
 * else — a sentence, Markdown, a list — is prose and must survive as the reply. Inline code
 * spans are excluded so a prose answer may quote the contract shape; fenced blocks are not,
 * so a prefaced or fenced contract is still handed to `fromText`/recovery.
 */
function carrierProse(text) {
  if (typeof text !== 'string') return null;
  const stripped = stripAnsi(text).trim();
  if (!stripped) return null;
  const unfenced = stripped.replace(/^```[a-zA-Z0-9_-]*[^\S\r\n]*\r?\n?/, '');
  if (/^[\[{]/.test(unfenced)) return null;
  const outsideInline = unfenced.replace(/`[^`\n]*`/g, ' ');
  if (/"reply"\s*:/.test(outsideInline)) return null;
  const prose = redactSecrets(stripLeadingDiagnostics(stripped)).trim();
  return prose ? { reply: prose } : null;
}

function asPayload(value, depth) {
  if (depth > 8 || !value || typeof value !== 'object') return null;
  if (isRuntimeFailure(value)) return null;
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      const found = asPayload(value[i], depth + 1);
      if (found) return found;
    }
    return null;
  }

  if (typeof value.reply === 'string' && value.reply.trim()) {
    // A model sometimes double-encodes the contract: reply holds the object again.
    const nested = tryParse(value.reply);
    if (nested && typeof nested.reply === 'string' && nested.reply.trim()) {
      const inner = asPayload(nested, depth + 1);
      if (inner) return inner;
    }
    return value;
  }

  // Carrier order is contract order: the runtime's explicit final answer first, then the
  // payload/output records, which are printed in order (the last record is the final one).
  // This is what stops a progress record from being reported as the answer to a person.
  const carriers = [];
  const push = (v) => { if (typeof v === 'string') carriers.push(v); };
  push(value.final);
  if (value.result && typeof value.result === 'object' && !Array.isArray(value.result)) {
    push(value.result.final);
  }
  const payloadArrays = [];
  if (value.result && typeof value.result === 'object' && Array.isArray(value.result.payloads)) {
    payloadArrays.push(value.result.payloads);
  }
  if (Array.isArray(value.payloads)) payloadArrays.push(value.payloads);
  for (const arr of payloadArrays) {
    for (let i = arr.length - 1; i >= 0; i -= 1) {
      const p = arr[i];
      if (typeof p === 'string') push(p);
      else if (p && typeof p === 'object') {
        push(p.text);
        push(p.final);
        push(p.content);
      }
    }
  }
  if (value.result && typeof value.result === 'object' && !Array.isArray(value.result)) {
    for (const key of ['text', 'output', 'content']) push(value.result[key]);
  }
  for (const key of ['finalAssistantRawText', 'finalAssistantVisibleText', 'text', 'message', 'output', 'content']) {
    push(value[key]);
  }

  for (const carrier of carriers) {
    if (!carrier || !carrier.trim()) continue;
    // Prose wins over an embedded object, so an answer that quotes the contract in inline
    // code is not replaced by its own example. Structured carriers (leading object, fence
    // or `"reply":` marker) never reach this branch and are parsed/recovered below.
    const prose = carrierProse(carrier);
    if (prose) return prose;
    const found = fromText(carrier, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Models sometimes emit a contract with literal newlines inside a string. Strict JSON
 * rejects that, so the envelope looks malformed even though the answer is complete.
 * Escape raw control characters that appear inside strings, leaving structure intact.
 */
function repairJsonControlChars(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

function fromText(text, depth = 0) {
  if (depth > 8) return null;
  const raw = stripAnsi(text).trim();
  if (!raw) return null;

  const whole = tryParse(raw) ?? tryParse(repairJsonControlChars(raw));
  if (whole) {
    const found = asPayload(whole, depth);
    if (found) return found;
  }

  const fenced = [];
  const fence = /```[a-zA-Z0-9_-]*[^\S\r\n]*\r?\n([\s\S]*?)```/g;
  let m;
  while ((m = fence.exec(raw))) fenced.push(m[1]);

  for (const block of fenced) {
    const parsed = tryParse(block);
    if (parsed) {
      const found = asPayload(parsed, depth);
      if (found) return found;
    }
    for (const object of scanJsonObjects(block).reverse()) {
      const found = asPayload(tryParse(object), depth);
      if (found) return found;
    }
  }

  // Last complete object wins: a progress/diagnostic object is usually printed before
  // the answer, so scanning backwards reaches the envelope first.
  for (const object of scanJsonObjects(raw).reverse()) {
    const found = asPayload(tryParse(object), depth);
    if (found) return found;
  }
  return null;
}

/** Read one JSON string body starting just after its opening quote. */
function readJsonString(text, start) {
  let out = '';
  let i = start;
  let closed = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        break;
      }
      const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (!(next in map)) break;
      out += map[next];
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') { out += ch; i += 1; continue; }
    if (ch === '"') {
      // A terminator is a quote followed by the rest of the object, not a stray quote in prose.
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const after = text[j];
      if (after === undefined || after === ',' || after === '}' || after === ']') { closed = true; i += 1; break; }
      out += ch; i += 1; continue;
    }
    out += ch;
    i += 1;
  }
  return { value: out, closed };
}

/**
 * Recover the human `reply` from an object that never closed (the v2 failure: 3652
 * characters, a fenced contract, one brace short). The reply string itself was
 * complete, so it can be decoded without trusting the broken object around it.
 */
function recoverReply(text) {
  const re = /"reply"\s*:\s*"/g;
  let m;
  while ((m = re.exec(text))) {
    const parsed = readJsonString(text, m.index + m[0].length);
    if (parsed.value.trim()) return parsed;
  }
  return null;
}

/**
 * The model's own text inside an envelope, even when that text is malformed. An
 * OpenClaw envelope can parse cleanly while the contract inside `final` is one stray
 * quote short; `reply` is still complete and recoverable from that inner text.
 */
function modelTexts(value, depth = 0, out = []) {
  if (depth > 6 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) modelTexts(item, depth + 1, out);
    return out;
  }
  if (value.result && typeof value.result === 'object') {
    const result = value.result;
    if (Array.isArray(result.payloads)) {
      for (const p of result.payloads) out.push(typeof p === 'string' ? p : p?.text);
    }
    for (const key of ['text', 'final', 'output', 'content']) {
      if (typeof result[key] === 'string') out.push(result[key]);
    }
  }
  if (Array.isArray(value.payloads)) {
    for (const p of value.payloads) out.push(typeof p === 'string' ? p : p?.text);
  }
  for (const key of TEXT_CARRIERS) {
    if (typeof value[key] === 'string') out.push(value[key]);
  }
  return out.filter((x) => typeof x === 'string' && x.trim());
}

/**
 * Read one balanced `{...}` or `[...]` value starting at `start`. Returns null when
 * the value never closes, so a half-written object is never mistaken for a whole one.
 */
function readJsonValue(text, start) {
  const open = text[start];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Recover a complete object value for `key` from text whose outer object never
 * closed. This is how a document that DID reach the model's text survives a missing
 * final brace, without trusting a partial object.
 */
function recoverObjectField(text, key) {
  const re = new RegExp(`"${key}"\\s*:\\s*`, 'g');
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length;
    if (text[start] !== '{') continue;
    const value = readJsonValue(text, start);
    if (!value) continue;
    const parsed = tryParse(value);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * An artifact object is only usable when the title and one body source are complete.
 * A truncated `markdown` string leaves the object unparseable and is refused; the
 * caller then reports the delivery as unconfirmed rather than inventing a document.
 */
function recoverArtifact(text) {
  const spec = recoverObjectField(text, 'artifact');
  if (!spec) return null;
  const title = typeof spec.title === 'string' && spec.title.trim();
  const body = (typeof spec.markdown === 'string' && spec.markdown.trim())
    || (typeof spec.content === 'string' && spec.content.trim())
    || (typeof spec.file === 'string' && spec.file.trim());
  return title && body ? spec : null;
}

function recoverFromEnvelope(raw) {
  const texts = [];
  const whole = tryParse(raw);
  if (whole) modelTexts(whole, 0, texts);
  for (const object of scanJsonObjects(raw)) {
    const parsed = tryParse(object);
    if (parsed) modelTexts(parsed, 0, texts);
  }
  texts.push(raw);
  const seen = new Set();
  for (const text of texts) {
    if (seen.has(text)) continue;
    seen.add(text);
    const recovered = recoverReply(text);
    if (recovered && recovered.value.trim()) return { reply: recovered, artifact: recoverArtifact(text) };
  }
  return null;
}

/** Does this look like an envelope/contract dump rather than a human answer? */
function looksStructured(text) {
  const t = stripAnsi(text).trim().replace(/^```[a-zA-Z0-9_-]*[^\S\r\n]*\r?\n?/, '');
  if (!/^[\[{]/.test(t)) return false;
  // A whole text that parses as an object is structured even when it has no transport
  // key at all: an object missing `reply` is a failed contract, not a prose answer.
  if (tryParse(t)) return true;
  if (/"reply"\s*:/.test(text)) return true;
  return /"(?:final|payloads|status|usage|costUsd|sessionId|provider|model|result|error|ok)"\s*:/.test(text);
}

/** Drop leading diagnostics a CLI prints on stdout before its answer. */
function stripLeadingDiagnostics(text) {
  const lines = String(text ?? '').split('\n');
  const diagnostic = /^(?:openclaw|hermes)\s*:\s*(?:retrying|warning|log directory|using|starting)\b/i;
  const level = /^\[?\d{4}-\d\d-\d\dT[\d:.]+Z?\]?\s*(?:INFO|WARN|WARNING|DEBUG|TRACE)\b/;
  let i = 0;
  while (i < lines.length && (diagnostic.test(lines[i].trim()) || level.test(lines[i].trim()))) i += 1;
  return lines.slice(i).join('\n').trim();
}

function describeUnreadable(text) {
  const bytes = String(text ?? '').length;
  if (!scanJsonObjects(text).length && /"reply"\s*:/.test(text)) return `partial JSON object (${bytes} chars)`;
  if (scanJsonObjects(text).length) return `JSON without a readable reply (${bytes} chars)`;
  return `unreadable structured output (${bytes} chars)`;
}

function capReply(payload) {
  const reply = String(payload.reply ?? '');
  if (reply.length <= MAX_REPLY_CHARS) return payload;
  return {
    ...payload,
    reply: reply.slice(0, MAX_REPLY_CHARS)
      + `\n\n_[The agent's reply was ${reply.length} characters; it is truncated here at ${MAX_REPLY_CHARS}. The full output is saved next to the bridge cache as last-agent-output.txt.]_`,
    truncated: true,
    fullLength: reply.length,
  };
}

/**
 * Pick the contract object out of one model answer.
 *
 * Returns `{...contract fields, reply}` on success. On a genuine failure it returns
 * `{ reply: '', unreadable: true, reason }` — never the input text. Callers must treat an
 * empty reply as a failed turn, not as an answer.
 */
export function agentPayload(text) {
  const raw = stripAnsi(text).trim();
  if (!raw) return { reply: '', unreadable: true, reason: 'empty output' };

  // A genuine runtime failure is never a successful reply, even when its `final` is a
  // readable error sentence. Check before any carrier extraction, and never return the
  // error text (it can carry an endpoint, an auth header or a credential).
  const authoritative = lastParsedObject(raw);
  if (isRuntimeFailure(authoritative)) {
    return {
      reply: '',
      unreadable: true,
      runtimeError: true,
      reason: `runtime error (${describeUnreadable(raw)})`,
    };
  }

  const found = fromText(raw);
  if (found && typeof found.reply === 'string' && found.reply.trim()) {
    const clean = { reply: redactSecrets(found.reply).trim() };
    for (const key of PAYLOAD_KEYS) {
      if (key === 'reply') continue;
      if (found[key] !== undefined) clean[key] = found[key];
    }
    if (clean.plan !== undefined) clean.plan = sanitizeItemsCarrier(clean.plan, false);
    if (clean.result !== undefined) clean.result = sanitizeItemsCarrier(clean.result, true);
    return capReply(clean);
  }

  const directReply = recoverReply(raw);
  const recovered = directReply
    ? { reply: directReply, artifact: recoverArtifact(raw) }
    : recoverFromEnvelope(raw);
  if (recovered && recovered.reply && recovered.reply.value.trim()) {
    let reply = redactSecrets(recovered.reply.value).trim();
    if (!recovered.reply.closed) reply += '\n\n_[The agent\'s reply was cut off mid-message.]_';
    const payload = { reply, recovered: true };
    // A complete artifact inside the broken object is the document the model actually
    // produced. Keeping it is what stops "saved it" from being a promise (D38).
    if (recovered.artifact) payload.artifact = recovered.artifact;
    return capReply(payload);
  }

  // A contract/envelope dump with no recoverable reply is a failure. Forwarding it is the
  // defect this parser exists to remove; callers save the raw text to disk and fail the turn.
  if (looksStructured(raw)) return { reply: '', unreadable: true, reason: describeUnreadable(raw) };

  const prose = redactSecrets(stripLeadingDiagnostics(raw)).trim();
  if (prose) return capReply({ reply: prose });
  return { reply: '', unreadable: true, reason: 'empty output' };
}

/**
 * Keep the raw agent output for diagnosis without putting it in the chat or in Orbit.
 * 0600, in the same per-user cache the self-check already uses.
 */
export function saveRawOutput(text) {
  try {
    const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'orbit-bridge');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'last-agent-output.txt');
    writeFileSync(file, String(text ?? ''));
    try { chmodSync(file, 0o600); } catch {}
    return file;
  } catch {
    return null;
  }
}
