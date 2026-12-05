#!/usr/bin/env node
// Adapter between orbit-bridge (prompt on stdin, one JSON object on stdout)
// and OpenClaw's headless one-shot (`openclaw agent exec --json`).
//
// OpenClaw prints an envelope with `final`; the bridge reads `reply`.
// On failure this exits non-zero so the bridge surfaces the real error text.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { agentPayload, saveRawOutput } from './agent-payload.mjs';
import { CleanRoomRefused, adapterIsolationViolations } from './lib/clean-room.mjs';

// OpenClaw's own exec tool exports OPENCLAW_STATE_DIR pointing at a throwaway per-call
// directory (/tmp/openclaw-agent-exec-*). When the bridge is started from such a shell —
// or from a unit that was written by one — every inherited `openclaw` invocation resolves
// its config, agent database and workspace under that temp path, reports "no model
// configured" and loses the user's real agent. Only an explicitly configured state dir
// should survive; a per-call temp dir must not. The bridge's own ORBIT_OPENCLAW_STATE_DIR
// is passed as `--state-dir` below and is unaffected.
// This runs BEFORE the isolation guard so the guard sees the state the child will
// actually use, not a throwaway directory that is about to be discarded.
const inheritedStateDir = process.env.OPENCLAW_STATE_DIR || '';
if (inheritedStateDir && inheritedStateDir !== process.env.ORBIT_OPENCLAW_STATE_DIR
    && /(^|[/\\])openclaw-agent-exec-/.test(inheritedStateDir)) {
  delete process.env.OPENCLAW_STATE_DIR;
}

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

// `openclaw agent exec` runs in the *current directory* unless told otherwise.
// The bridge's cwd (systemd WorkingDirectory, or wherever `node bridge.mjs` was
// started) is not the agent's workspace, so a request like "turn the plan we
// worked on into an artifact" searches the wrong tree and correctly reports the
// material missing. Resolve the same workspace the agent uses in ordinary
// sessions and pass it explicitly.
function expandPath(value) {
  let out = String(value || '').trim();
  if (!out) return '';
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => process.env[name] ?? m);
  // An unresolved config variable cannot be a workspace. Treat it as absent so
  // the install's default applies instead of a literal "${VAR}" directory.
  if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(out)) return '';
  if (out === '~') return HOME;
  if (out.startsWith('~/')) out = join(HOME, out.slice(2));
  return out;
}

function resolveWorkspace() {
  const override = expandPath(process.env.ORBIT_OPENCLAW_WORKSPACE);
  if (override) return override;
  let config = null;
  try {
    config = JSON.parse(readFileSync(process.env.ORBIT_OPENCLAW_CONFIG || join(HOME, '.openclaw', 'openclaw.json'), 'utf8'));
  } catch { config = null; }
  const agentId = String(process.env.ORBIT_OPENCLAW_AGENT || '').trim() || 'main';
  const agents = config?.agents || {};
  const configured = agents.entries?.[agentId]?.workspace || agents.defaults?.workspace;
  const expanded = configured ? expandPath(configured) : '';
  return expanded || join(HOME, '.openclaw', 'workspace');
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
  // Run in the agent's own workspace, not the bridge's cwd. `agent exec` treats
  // --cwd as "both the agent workspace and tool working directory", so this is
  // what makes the agent's own files and prior work reachable.
  const workspace = resolveWorkspace();
  if (workspace && existsSync(workspace)) args.push('--cwd', workspace);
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
