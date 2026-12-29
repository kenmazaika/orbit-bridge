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
//   orbit-workflow adopt     --spec spec.json
//   orbit-workflow unregister --spec spec.json
//   orbit-workflow reconcile --spec spec.json [--repair]
//   orbit-workflow pause     --spec spec.json
//   orbit-workflow resume    --spec spec.json
//   orbit-workflow remove    --spec spec.json
//   orbit-workflow run       --spec spec.json
//
// Spec shape (the action payload Orbit enqueues):
//   {"installationId":"wfinst_…","definition":{"skill":"research-brief","label":"Research Brief","prompt":"…"},
//    "schedule":{"cron":"0 9 * * *"},"desired":{"timezone":"America/Los_Angeles","paused":false,
//     "conflictDecision":"keep-both"}}
//
// `scan` lists the native jobs that already share this workflow's cadence or
// topic. `ensure` refuses to write anything until a personal (non-Orbit) match
// is answered with --conflict keep-both|replace; keep-both is the default, and
// `replace` disables the existing job — it never deletes it.
//
// An adopted (registered) workflow carries the person's own job instead of a
// schedule Orbit may write:
//   {"installationId":"wfinst_…","adoption":{"mode":"adopted","nativeJobId":"<runtime job id>",
//     "fingerprint":"sha256:…"},"definition":{"skill":"research-brief"}}
//
// Env: ORBIT_WORKFLOW_RUNTIME=openclaw|hermes (default: inferred from ORBIT_AGENT_CMD)

import { readFileSync } from 'node:fs';
import { adapterFor, inferRuntime, reconcile, RuntimeUnavailable } from '../lib/native-schedule.mjs';

const COMMANDS = ['verify', 'scan', 'ensure', 'adopt', 'unregister', 'reconcile', 'pause', 'resume', 'remove', 'run'];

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
const adoption = spec.adoption && typeof spec.adoption === 'object' ? spec.adoption : {};
const adopted = adoption.mode === 'adopted' || spec.adopted === true;
const nativeJobId = String(adoption.nativeJobId || spec.nativeJobId || '');
const fingerprint = String(adoption.fingerprint || spec.fingerprint || '');
if (!installationId) { process.stderr.write('orbit-workflow: installationId is required\n'); process.exit(2); }
if (!def.skill) { process.stderr.write('orbit-workflow: definition.skill is required\n'); process.exit(2); }
if (adopted && !nativeJobId) { process.stderr.write('orbit-workflow: adoption.nativeJobId is required for an adopted workflow\n'); process.exit(2); }

const adapter = adapterFor(runtime || inferRuntime());
const observationSpec = adopted
  ? { nativeJobId, fingerprint, skill: def.skill }
  : { installationId, skill: def.skill };
const adoptionSpec = { nativeJobId, fingerprint, skill: def.skill };

async function ensureSpec() {
  if (adopted) {
    // Registration never installs: report the refusal instead of writing.
    return adapter.ensure({ installationId, skill: def.skill, label: def.label || def.skill, adopted: true });
  }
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

async function observe() {
  return adopted ? adapter.verifyAdopted(observationSpec) : adapter.verify(observationSpec);
}

try {
  let result;
  if (command === 'verify') {
    result = await observe();
  } else if (command === 'adopt') {
    const adoptedResult = await adapter.adopt(adoptionSpec);
    result = { ...adoptedResult, observed: await observe() };
    if (!adoptedResult.adopted) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      process.exit(1);
    }
  } else if (command === 'unregister') {
    result = await adapter.unregister({ nativeJobId });
    result.observed = await observe();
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
    let observed = await observe();
    const decision = adopted
      ? { status: observed.adoptionDrift ? 'diverged' : 'active', reasons: observed.adoptionDrift ? [{ code: observed.adoptionDrift, message: 'The native job changed since it was registered.' }] : [] }
      : reconcile({ desired: { ...desired, cron: schedule.cron }, observed });
    let repaired = false;
    if (!adopted && repair && observed.transport.ok && decision.status === 'diverged') {
      // Only a divergence that names a native object is repairable in place.
      await ensureSpec();
      observed = await observe();
      repaired = true;
    }
    result = { decision, repaired, observed };
  } else if (command === 'remove') {
    if (adopted) {
      // Removing an adopted workflow must never remove the person's schedule.
      result = await adapter.unregister({ nativeJobId });
      result.note = 'Adopted workflows are unregistered, not removed: the native schedule is untouched.';
    } else {
      result = await adapter.remove(installationId);
    }
    result.observed = await observe();
  } else if (command === 'pause' || command === 'resume') {
    result = adopted
      ? await adapter.setEnabledForJob(nativeJobId, command === 'resume')
      : await adapter.setEnabled(installationId, command === 'resume');
    result.observed = await observe();
  } else if (command === 'run') {
    result = adopted ? await adapter.runNowForJob(nativeJobId) : await adapter.runNow(installationId);
  } else {
    result = await ensureSpec();
    result.observed = await observe();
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
