#!/usr/bin/env node
// Adapter between orbit-bridge (prompt on stdin, one JSON object on stdout)
// and Hermes' one-shot CLI: `hermes -z "<prompt>" --cli`, which prints plain text.
//
// Two things this has to get right, both learned the hard way:
//
// 1. The agent binary. Under systemd there is no shell profile, so a bare
//    `hermes` can be ENOENT even though it works in the user's terminal. Resolve
//    an absolute path, then fall back to PATH.
// 2. Provider auth. Hermes keeps its provider config in ~/.hermes (config.yaml
//    model.default, auth.json, .env). The user already configured it once; the
//    bridge must reuse that, not ask again. We load ~/.hermes/.env into the child
//    environment when the variables are not already set, and we treat Hermes'
//    "not connected to any AI provider" banner as a hard error so it can never be
//    posted to Orbit as if it were the agent's reply.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentPayload, saveRawOutput } from './agent-payload.mjs';
import { CleanRoomRefused, adapterIsolationViolations } from './lib/clean-room.mjs';

// Refuse BEFORE the agent binary is spawned when this is a clean-room-like run
// whose runtime state resolves into the operator's live agent state. A replaced
// HOME is the signature of an isolation harness; if the run does not declare a
// clean-room root, its state cannot be proven isolated, so it does not run.
const isolationProblems = adapterIsolationViolations(process.env);
if (isolationProblems.length) {
  const error = new CleanRoomRefused(isolationProblems, { root: process.env.ORBIT_CLEAN_ROOM_ROOT || '' });
  process.stderr.write(error.message + '\n');
  process.exit(error.exitCode);
}

const HOME = process.env.HOME || homedir();

function resolveBin() {
  if (process.env.ORBIT_HERMES_BIN) return process.env.ORBIT_HERMES_BIN;
  const candidates = [
    join(HOME, '.local/bin/hermes'),
    join(HOME, '.hermes/bin/hermes'),
    '/usr/local/bin/hermes',
    '/usr/bin/hermes',
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return 'hermes';
}

// Hermes has no single configured workspace; ordinary sessions run in $HOME
// unless the caller changed directory. Run the Orbit turn from the same place so
// the agent's files, AGENTS.md and session history are the same ones it sees
// outside Orbit. ORBIT_HERMES_WORKSPACE overrides.
function expandPath(value) {
  let out = String(value || '').trim();
  if (!out) return '';
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => process.env[name] ?? m);
  if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(out)) return '';
  if (out === '~') return HOME;
  if (out.startsWith('~/')) out = join(HOME, out.slice(2));
  return out;
}

function resolveWorkspace() {
  return expandPath(process.env.ORBIT_HERMES_WORKSPACE) || HOME;
}

// Minimal KEY=VALUE reader for the agent's own .env. Only fills gaps: anything
// already in the environment (a real shell, the service's EnvironmentFile) wins.
function loadAgentEnv() {
  const file = process.env.ORBIT_AGENT_ENV_FILE || join(HOME, '.hermes/.env');
  if (!existsSync(file)) return file;
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return file; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
  return file;
}

const NO_PROVIDER = /not connected to any AI provider/i;

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const envFile = loadAgentEnv();
  const args = [];
  // Run in the same directory ordinary Hermes sessions use, so the agent's files
  // and CWD-loaded rules are the ones it already knows. Without this the turn
  // runs in the bridge's working directory.
  const workspace = resolveWorkspace();
  if (workspace && existsSync(workspace)) args.push('--in', workspace);
  args.push('-z', prompt, '--cli');
  if (process.env.ORBIT_HERMES_MODEL) args.push('-m', process.env.ORBIT_HERMES_MODEL);
  if (process.env.ORBIT_HERMES_PROVIDER) args.push('--provider', process.env.ORBIT_HERMES_PROVIDER);

  const bin = resolveBin();
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => {
    process.stderr.write(`hermes spawn failed: ${e.message} (bin: ${bin})\n`);
    process.exit(1);
  });
  child.on('close', (code) => {
    const clean = out.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (NO_PROVIDER.test(clean) || NO_PROVIDER.test(err)) {
      process.stderr.write(
        `agent provider auth missing — ${bin} has no usable AI provider configured.\n` +
        `Reuse the machine's existing provider config once: add the key to ${envFile} ` +
        `(or run \`hermes model\`), then restart the bridge.\n`
      );
      process.exit(1);
    }
    if (code !== 0) {
      process.stderr.write((err || clean || `hermes exited ${code}`).slice(-500) + '\n');
      process.exit(code || 1);
    }
    if (!clean) {
      process.stderr.write((err || `hermes exited ${code} with no output`).slice(-500) + '\n');
      process.exit(code || 1);
    }
    // Same contract as the OpenClaw adapter: the CLI prints the model's answer, and
    // the answer is the bridge's JSON object. Forward it whole, or the artifact a
    // person asked for dies here. A malformed answer is typed and the raw text is kept
    // on disk — never forwarded, never printed as the answer.
    const payload = agentPayload(out);
    if (!payload.reply) {
      const saved = saveRawOutput(out);
      process.stderr.write(
        `hermes returned no readable answer (${payload.reason || 'unparsed'})` +
        `${saved ? `; raw output saved to ${saved}` : ''}\n`,
      );
      process.exit(1);
    }
    if (payload.truncated) {
      const saved = saveRawOutput(out);
      process.stderr.write(`hermes reply truncated${saved ? `; raw output saved to ${saved}` : ''}\n`);
    }
    process.stdout.write(JSON.stringify(payload));
  });
});
