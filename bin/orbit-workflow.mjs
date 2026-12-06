#!/usr/bin/env node
// orbit-workflow — operator/reviewer CLI for the native scheduling adapter.
//
// This is the same code the bridge runs when it handles a workflow.* action.
// It is exposed separately so an installation can be inspected or repaired
// without waiting for a queued action, and so a reviewer can see the runtime's
// own answer rather than the product's rendering of it.
//
// Usage:
//   orbit-workflow verify    --spec spec.json
//   orbit-workflow scan      --spec spec.json
//   orbit-workflow ensure    --spec spec.json [--conflict keep-both|replace|default]
//   orbit-workflow reconcile --spec spec.json [--repair]
//   orbit-workflow pause     --spec spec.json
//   orbit-workflow resume    --spec spec.json
//   orbit-workflow remove    --spec spec.json
//   orbit-workflow run       --spec spec.json
//
// Spec shape (the action payload Orbit enqueues):
//   {"installationId":"wfinst_…","definition":{"skill":"quick-wins","label":"Quick Wins","prompt":"…"},
//    "schedule":{"cron":"0 9 * * *"},"desired":{"timezone":"America/Los_Angeles","paused":false,
//     "conflictDecision":"keep-both"}}
//
// `scan` lists the native jobs that already share this workflow's cadence or
// topic. `ensure` refuses to write anything until a personal (non-Orbit) match
// is answered with --conflict keep-both|replace; keep-both is the default, and
// `replace` disables the existing job — it never deletes it.
//
// Env: ORBIT_WORKFLOW_RUNTIME=openclaw|hermes (default: inferred from ORBIT_AGENT_CMD)

import { readFileSync } from 'node:fs';
import { adapterFor, inferRuntime, reconcile, RuntimeUnavailable } from '../lib/native-schedule.mjs';

const COMMANDS = ['verify', 'scan', 'ensure', 'reconcile', 'pause', 'resume', 'remove', 'run'];

function usage(code = 2) {
  process.stderr.write(`usage: orbit-workflow <${COMMANDS.join('|')}> --spec <file|-> [--runtime openclaw|hermes] [--conflict keep-both|replace|default] [--repair] [--json]\n`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const command = argv[0];
if (!COMMANDS.includes(command)) usage();

let specPath = '';
let runtime = '';
let repair = false;
let conflictDecision = null;
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === '--spec') specPath = argv[++i];
  else if (argv[i] === '--runtime') runtime = argv[++i];
  else if (argv[i] === '--conflict') conflictDecision = argv[++i];
  else if (argv[i] === '--repair') repair = true;
  else if (argv[i] === '--json') { /* output is always JSON */ }
  else usage();
}
if (!specPath) usage();

const raw = specPath === '-' ? readFileSync(0, 'utf8') : readFileSync(specPath, 'utf8');
let spec;
try { spec = JSON.parse(raw); } catch (e) { process.stderr.write(`orbit-workflow: spec is not JSON: ${e.message}\n`); process.exit(2); }

const installationId = String(spec.installationId || '');
const def = spec.definition || {};
const schedule = spec.schedule || {};
const desired = spec.desired || {};
if (!installationId) { process.stderr.write('orbit-workflow: installationId is required\n'); process.exit(2); }
if (!def.skill) { process.stderr.write('orbit-workflow: definition.skill is required\n'); process.exit(2); }

const adapter = adapterFor(runtime || inferRuntime());
const observationSpec = { installationId, skill: def.skill };

async function ensureSpec() {
  if (!schedule.cron || !desired.timezone) {
    process.stderr.write('orbit-workflow: schedule.cron and desired.timezone are required\n');
    process.exit(2);
  }
  return adapter.ensure({
    installationId,
    skill: def.skill,
    label: def.label || def.skill,
    prompt: def.prompt || `Run the ${def.label || def.skill} workflow.`,
    cron: schedule.cron,
    timezone: desired.timezone,
    paused: Boolean(desired.paused),
    conflictDecision: conflictDecision ?? desired.conflictDecision ?? null,
    topics: Array.isArray(spec.topics) ? spec.topics.map(String) : [],
  });
}

try {
  let result;
  if (command === 'verify') {
    result = await adapter.verify(observationSpec);
  } else if (command === 'scan') {
    result = await adapter.scanConflicts({
      installationId,
      skill: def.skill,
      label: def.label || def.skill,
      prompt: def.prompt || `Run the ${def.label || def.skill} workflow.`,
      cron: schedule.cron,
      timezone: desired.timezone || schedule.timezone || '',
      topics: Array.isArray(spec.topics) ? spec.topics.map(String) : [],
    });
  } else if (command === 'reconcile') {
    let observed = await adapter.verify(observationSpec);
    const decision = reconcile({ desired: { ...desired, cron: schedule.cron }, observed });
    let repaired = false;
    if (repair && observed.transport.ok && decision.status === 'diverged') {
      // Only a divergence that names a native object is repairable in place.
      await ensureSpec();
      observed = await adapter.verify(observationSpec);
      repaired = true;
    }
    result = { decision, repaired, observed };
  } else if (command === 'remove') {
    result = await adapter.remove(installationId);
    result.observed = await adapter.verify(observationSpec);
  } else if (command === 'pause' || command === 'resume') {
    result = await adapter.setEnabled(installationId, command === 'resume');
    result.observed = await adapter.verify(observationSpec);
  } else if (command === 'run') {
    result = await adapter.runNow(installationId);
  } else {
    result = await ensureSpec();
    result.observed = await adapter.verify(observationSpec);
  }
  // Non-zero exit when the runtime could not be observed, so a shell caller
  // does not mistake "unknown" for success.
  const evidence = result?.observed ?? result;
  const unreachable = evidence?.transport?.ok === false;
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  // 4 = installed nothing because a personal loop needs an explicit decision.
  if (result?.needsDecision) process.exit(4);
  process.exit(unreachable ? 3 : 0);
} catch (e) {
  if (e instanceof RuntimeUnavailable) {
    process.stdout.write(JSON.stringify({
      ok: false,
      transport: { ok: false, code: e.code, message: e.message },
      detail: e.detail || null,
    }, null, 2) + '\n');
    process.exit(3);
  }
  process.stderr.write(`orbit-workflow: ${e.message}\n`);
  process.exit(1);
}
