#!/usr/bin/env node
// Adapter between orbit-bridge (prompt on stdin, one JSON object on stdout)
// and Hermes' one-shot CLI: `hermes -z "<prompt>" --cli`, which prints plain text.
import { spawn } from 'node:child_process';

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const args = ['-z', prompt, '--cli'];
  if (process.env.ORBIT_HERMES_MODEL) args.push('-m', process.env.ORBIT_HERMES_MODEL);
  if (process.env.ORBIT_HERMES_PROVIDER) args.push('--provider', process.env.ORBIT_HERMES_PROVIDER);

  const bin = process.env.ORBIT_HERMES_BIN || 'hermes';
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => {
    process.stderr.write(`hermes spawn failed: ${e.message}\n`);
    process.exit(1);
  });
  child.on('close', (code) => {
    const clean = out.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!clean) {
      process.stderr.write((err || `hermes exited ${code} with no output`).slice(-500) + '\n');
      process.exit(code || 1);
    }
    process.stdout.write(JSON.stringify({ reply: clean }));
  });
});
