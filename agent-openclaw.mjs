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
import { agentPayload } from './agent-payload.mjs';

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
    let envelope;
    try {
      const m = out.match(/\{[\s\S]*\}/);
      if (!m) throw new Error('no json object');
      envelope = JSON.parse(m[0]);
    } catch {
      process.stderr.write(`openclaw produced non-JSON: ${out.slice(0, 300)}\n`);
      process.exit(1);
    }
    // `final` is the model's own text, not this adapter's contract: it still has to be
    // parsed into the object the bridge prompt asked for, or every field but `reply`
    // (plan, result, artifact) is lost between the model and Orbit.
    const payload = agentPayload(envelope.final ?? envelope.reply ?? envelope.text ?? '');
    if (!payload.reply) {
      process.stderr.write(`openclaw returned an empty reply (status ${envelope.status || 'unknown'})\n`);
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(payload));
  });
});
