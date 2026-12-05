#!/usr/bin/env node
// Adapter between orbit-bridge (prompt on stdin, one JSON object on stdout)
// and OpenClaw's headless one-shot (`openclaw agent exec --json`).
//
// OpenClaw prints an envelope with `final`; the bridge reads `reply`.
// On failure this exits non-zero so the bridge surfaces the real error text.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { agentPayload, saveRawOutput } from './agent-payload.mjs';

const HOME = process.env.HOME || homedir();

// systemd starts the bridge without the user's shell profile, so a bare
// `openclaw` can be ENOENT while working fine in a terminal. Resolve an absolute
// path first; ORBIT_OPENCLAW_BIN still wins when the user set it.
function resolveBin() {
  if (process.env.ORBIT_OPENCLAW_BIN) return process.env.ORBIT_OPENCLAW_BIN;
  for (const c of [
    join(HOME, '.npm-global/bin/openclaw'),
    join(HOME, '.local/bin/openclaw'),
    '/usr/local/bin/openclaw',
    '/usr/bin/openclaw',
  ]) if (existsSync(c)) return c;
  return 'openclaw';
}

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-openclaw-'));
  const file = join(dir, 'prompt.txt');
  writeFileSync(file, prompt);

  const bin = resolveBin();
  const args = ['agent', 'exec', '--json', '--message-file', file];
  if (process.env.ORBIT_OPENCLAW_MODEL) args.push('--model', process.env.ORBIT_OPENCLAW_MODEL);
  // A clean-room or test run can isolate OpenClaw's own SQLite state from the live agent
  // database. Without this, two bridge runs (or a bridge plus the user's gateway) contend
  // on the same agent DB and OpenClaw's slow-transaction guard fails the turn.
  if (process.env.ORBIT_OPENCLAW_STATE_DIR) args.push('--state-dir', process.env.ORBIT_OPENCLAW_STATE_DIR);
  if (process.env.ORBIT_OPENCLAW_CONFIG) args.push('--config', process.env.ORBIT_OPENCLAW_CONFIG);
  if (process.env.ORBIT_OPENCLAW_ISOLATED === '1') args.push('--isolated');

  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => {
    process.stderr.write(`openclaw spawn failed: ${e.message} (bin: ${bin})\n`);
    process.exit(1);
  });
  child.on('close', (code) => {
    if (code !== 0) {
      process.stderr.write((err || `openclaw exited ${code}`).slice(-500) + '\n');
      process.exit(code || 1);
    }
    // `openclaw agent exec --json` prints one envelope whose `final` carries the model's
    // own text. `agentPayload` unwraps `final`/`payloads`/gateway envelopes, tolerates a
    // diagnostic prefix or several objects, and never returns transport outside the
    // contract. A hard failure is typed: the raw stdout goes to the local cache, not into
    // the console line, the action error or the chat pane.
    const payload = agentPayload(out);
    if (!payload.reply) {
      const saved = saveRawOutput(out);
      process.stderr.write(
        `openclaw returned no readable answer (${payload.reason || 'unparsed'})` +
        `${saved ? `; raw output saved to ${saved}` : ''}\n`,
      );
      process.exit(1);
    }
    if (payload.truncated) {
      const saved = saveRawOutput(out);
      process.stderr.write(`openclaw reply truncated${saved ? `; raw output saved to ${saved}` : ''}\n`);
    }
    process.stdout.write(JSON.stringify(payload));
  });
});
