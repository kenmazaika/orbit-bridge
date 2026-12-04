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
 * Prose stays prose: an answer that is not a JSON object is passed through unchanged.
 */
export function agentPayload(text) {
  const raw = String(text ?? '').trim();
  const block = raw.match(/\{[\s\S]*\}/);
  if (block) {
    try {
      const obj = JSON.parse(block[0]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)
          && typeof obj.reply === 'string' && obj.reply.trim()) {
        return { ...obj, reply: obj.reply.trim() };
      }
    } catch {
      // A half-written object is not an answer; fall through to the prose path.
    }
  }
  return { reply: raw };
}
