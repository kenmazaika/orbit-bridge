#!/usr/bin/env node
// Preflight a clean-room run before it launches an agent.
//
//   node bin/orbit-clean-room.mjs preflight --root /tmp/room --identity ken+test@example.com
//   node bin/orbit-clean-room.mjs describe  --root /tmp/room
//
// Exit 0 = isolated. Exit 78 (EX_CONFIG) = refused, with the exact path and the
// personal location it resolved into. Harnesses must run this (or import
// assertCleanRoom) BEFORE any agent process is spawned; the adapters also refuse
// on their own when a clean-room run is declared.
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CleanRoomRefused, assertCleanRoom, preflight, realHome, resolveRuntimeState,
} from '../lib/clean-room.mjs';

const USAGE = `usage: orbit-clean-room <preflight|describe> [options]

  --root <dir>            disposable root that must hold all runtime state
  --identity <email>      the isolated test account this run acts as
  --home <dir>            the real operator home (default: passwd entry)
  --allow-production      permit the production Orbit endpoint (final acceptance only)
  --json                  machine-readable output
  -h, --help              this text

Exit codes: 0 isolated, 78 refused before launching anything.
`;

function operatorIdentities() {
  const found = [];
  for (const key of ['ORBIT_OPERATOR_EMAIL', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
    if (process.env[key]) found.push(process.env[key]);
  }
  try {
    const email = execFileSync('git', ['config', '--global', 'user.email'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (email) found.push(email);
  } catch {
    // no global git identity is not an error
  }
  return [...new Set(found.filter(Boolean))];
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        identity: { type: 'string' },
        home: { type: 'string' },
        'allow-production': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${USAGE}`);
    process.exit(64);
  }
  const { values, positionals } = parsed;
  const command = positionals[0] || 'preflight';
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (!['preflight', 'describe'].includes(command)) {
    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    process.exit(64);
  }

  const root = values.root || process.env.ORBIT_CLEAN_ROOM_ROOT || '';
  const home = values.home || realHome();
  const identity = values.identity || process.env.ORBIT_TEST_ACCOUNT || '';
  const allowProductionEndpoint = values['allow-production']
    || process.env.ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION === '1';

  const env = { ...process.env };
  if (root) env.ORBIT_CLEAN_ROOM_ROOT = root;
  if (identity) env.ORBIT_TEST_ACCOUNT = identity;

  if (command === 'describe') {
    const state = resolveRuntimeState(env, { cwd: process.cwd(), home });
    const report = {
      ok: null,
      operator_home: state.operatorHome,
      root: root || null,
      endpoint: state.endpoint,
      identity: state.identity,
      runtime_state: state.entries.map(({ check, key, path, requireRoot }) => ({ check, key, path, require_root: requireRoot })),
    };
    if (values.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write(`operator home: ${report.operator_home}\nroot: ${report.root || '(not set)'}\n`);
      for (const item of report.runtime_state) {
        process.stdout.write(`  ${item.check.padEnd(24)} ${item.path}${item.require_root ? '' : '  (not required under root)'}\n`);
      }
    }
    return;
  }

  // preflight: create the disposable tree's base so the resolved paths can be
  // compared as real paths even on a fresh machine.
  if (root) {
    for (const dir of [root, join(root, 'tmp')]) {
      try { mkdirSync(dir, { recursive: true }); } catch { /* reported below as a violation if unusable */ }
    }
    try { accessSync(root, constants.W_OK); } catch {
      process.stderr.write(`clean-room refused: root ${root} is not writable\n`);
      process.exit(78);
    }
  }

  const result = preflight(env, {
    root,
    cwd: process.cwd(),
    home,
    inheritedEnv: process.env,
    allowProductionEndpoint,
    operatorIdentities: operatorIdentities(),
  });

  if (values.json) {
    process.stdout.write(JSON.stringify({
      ok: result.ok,
      root: result.root || null,
      identity: result.state.identity || null,
      endpoint: result.state.endpoint || null,
      violations: result.violations,
    }, null, 2) + '\n');
  } else if (result.ok) {
    process.stdout.write(`clean room OK: root=${result.root} identity=${result.state.identity} endpoint=${result.state.endpoint || '(none)'}\n`);
    for (const item of result.state.entries) {
      process.stdout.write(`  ${item.check.padEnd(24)} ${item.path}\n`);
    }
  } else {
    const error = new CleanRoomRefused(result.violations, { root: result.root });
    process.stderr.write(error.message + '\n');
  }
  process.exit(result.ok ? 0 : 78);
}

try {
  main();
} catch (e) {
  if (e instanceof CleanRoomRefused) {
    process.stderr.write(e.message + '\n');
    process.exit(e.exitCode);
  }
  process.stderr.write(`clean-room preflight failed: ${e.message}\n`);
  process.exit(70);
}
