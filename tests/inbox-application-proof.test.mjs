// A direct execution is reported to Orbit with proof, or not at all.
//
// t_3f391359: on staging the agent was refused `403 human_only`, replied "Not
// enabled … No schedule was created", and the product still recorded the execution
// `succeeded` — because the completion carried a reply and nothing else. The
// product now refuses a bare reply, so the bridge has to send what it actually
// knows: whether the agent carried the action out, and what it observed.
//
// These tests start the REAL bridge against a fake Orbit that records the exact
// completion body. `applicationProof` is the only thing under test; nothing here
// re-implements the transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

process.env.ORBIT_BASE = 'https://orbit.example.com/api/v1';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = 'orb_live_test';
process.env.ORBIT_AGENT_CMD = 'true';
const { applicationProof, APPLICATION_PROOF_SCHEMA } = await import('../bridge.mjs');

const bridgePath = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const ACTION_ID = 'action_inbox_exec_object1';

const BOUNDED_ACTION = {
  kind: 'archive_items',
  label: 'Archive the three duplicate drafts',
  description: 'Move the three duplicate drafts into Archive. Nothing is deleted.',
  reversible: true,
  external: false,
};

const json = (res, status, data) => {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

// ------------------------------------------------------- the forwarded shape ---

test('a report that says it applied the action carries the evidence through', () => {
  const proof = applicationProof({
    reply: 'Archived three drafts.', applied: true,
    evidence: { what: 'workspace listing after the change', observed: '3 drafts in Archive, 0 in Drafts' },
  });
  assert.equal(proof.schema, APPLICATION_PROOF_SCHEMA);
  assert.equal(proof.applied, true);
  assert.equal(proof.evidence.observed, '3 drafts in Archive, 0 in Drafts');
});

test('anything short of an explicit applied:true is sent as not applied', () => {
  // The refusal the staging agent actually produced.
  const refused = applicationProof({ reply: 'Not enabled. 403 human_only. No schedule was created.' });
  assert.equal(refused.applied, false);
  assert.equal(refused.evidence, null);
  // A claim without evidence is not proof either — the product decides, not the bridge.
  assert.equal(applicationProof({ applied: true }).applied, true);
  assert.equal(applicationProof({ applied: true }).evidence, null);
  assert.equal(applicationProof({ applied: 'true', evidence: 'x' }).applied, false);
  assert.equal(applicationProof(null).applied, false);
  // A string observation is kept as evidence.
  assert.equal(applicationProof({ applied: true, observed: 'schedule now 0 8 * * 1' }).evidence,
    'schedule now 0 8 * * 1');
});

// ------------------------------------------------- end to end, real bridge ---

/**
 * A fake Orbit with one `inbox.decision` execute action. It records the completion
 * body verbatim, which is the only thing these tests assert about transport.
 */
function fakeOrbit() {
  const state = { status: 'pending', claim_token: null, completions: [], claims: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (path === '/agent/actions' && req.method === 'GET') {
        const ready = ['pending', 'stale'].includes(state.status);
        return json(res, 200, {
          requests: ready ? [{
            id: ACTION_ID, action: 'inbox.decision', kind: 'inbox.decision',
            object_id: 'object1', title: 'Archive the three duplicate drafts',
            body: 'The import created three copies.', choices: ['Archive them'],
            instruction: 'Move them to Archive.', outcome: 'execute',
            bounded_action: BOUNDED_ACTION, status: 'pending', attempts: 0,
          }] : [],
        });
      }
      if (path === `/agent/actions/${ACTION_ID}/claim` && req.method === 'POST') {
        if (!['pending', 'stale'].includes(state.status)) return json(res, 409, { error: 'already_claimed' });
        state.claims += 1;
        state.status = 'claimed';
        state.claim_token = `ct-${state.claims}`;
        return json(res, 200, { ok: true, id: ACTION_ID, token: state.claim_token, attempt: 1, maxAttempts: 3 });
      }
      if (path === `/agent/actions/${ACTION_ID}/complete` && req.method === 'POST') {
        if (state.claim_token && body?.token !== state.claim_token) return json(res, 409, { error: 'claim_lost' });
        state.completions.push(body || {});
        state.status = 'completed';
        return json(res, 200, { ok: true });
      }
      if (path.endsWith('/progress') || path.endsWith('/heartbeat')) return json(res, 200, { ok: true });
      if (path.startsWith('/work/')) return json(res, 200, { work: null, messages: [] });
      return json(res, 200, { ok: true });
    });
  });
  return { server, state };
}

function startBridge({ root, port, agentReport }) {
  const home = join(root, 'home');
  mkdirSync(join(home, '.local', 'state'), { recursive: true });
  mkdirSync(join(home, '.cache'), { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const agent = join(root, 'agent.mjs');
  writeFileSync(agent, `
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  const report = ${JSON.stringify(agentReport)};
  process.stdout.write(JSON.stringify({ ...report, prompt_seen: prompt.length > 0 }));
});
`.trim());
  const env = cleanRoomEnv({
    root,
    identity: 'orbit-bridge-inbox-proof-test',
    overrides: {
      ORBIT_BASE: `http://127.0.0.1:${port}`,
      ORBIT_ARTIFACT_BRIDGE_TOKEN: 'orb_inbox_proof_test',
      ORBIT_AGENT_CMD: `${process.execPath} ${agent}`,
      ORBIT_BRIDGE_ENVIRONMENT: 'inboxprooftest',
      ORBIT_BRIDGE_WORKER: 'inboxprooftest',
      ORBIT_BRIDGE_INTERVAL_MS: '60',
      ORBIT_BRIDGE_REQUEST_TIMEOUT_MS: '500',
    },
  });
  const child = spawn(process.execPath, [bridgePath], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(String(chunk)));
  child.stderr.on('data', (chunk) => output.push(String(chunk)));
  return { child, output };
}

async function waitFor(predicate, { timeoutMs = 20000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

const TEST_TMP = process.env.ORBIT_BRIDGE_TEST_TMP || '/tmp';

async function runOnce(agentReport) {
  const root = mkdtempSync(join(TEST_TMP, 'orbit-inbox-proof-'));
  const { server, state } = fakeOrbit();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const bridge = startBridge({ root, port, agentReport });
  try {
    const settled = await waitFor(() => state.completions.length >= 1, { label: 'the completion' });
    assert.equal(settled, true, `the bridge never completed the action:\n${bridge.output.join('')}`);
    return state.completions[0];
  } finally {
    const exited = new Promise((resolve) => bridge.child.once('exit', resolve));
    bridge.child.kill('SIGKILL');
    await exited;
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

test('the bridge sends the agent\'s application report with the completion', async () => {
  const body = await runOnce({
    reply: 'Archived three drafts.',
    applied: true,
    evidence: { what: 'archive listing', observed: '3 drafts in Archive' },
  });
  assert.ok(body.proof, 'the completion carried no proof, so the product cannot record it as executed');
  assert.equal(body.proof.schema, APPLICATION_PROOF_SCHEMA);
  assert.equal(body.proof.applied, true);
  assert.equal(body.proof.evidence.observed, '3 drafts in Archive');
  assert.equal(body.token, 'ct-1');
});

test('a refused action is reported as not applied, with the agent\'s reason', async () => {
  const body = await runOnce({
    reply: 'Not enabled. Orbit rejected the setup request with 403 human_only. No schedule was created.',
    applied: false,
  });
  assert.equal(body.proof.applied, false);
  assert.match(body.reply, /human_only/);
});
