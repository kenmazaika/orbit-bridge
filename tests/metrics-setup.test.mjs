// Guided metrics setup on the bridge: the single `metrics.setup` action kind, the
// six-step prompt shared with the server renderer (M-6), the OpenClaw/Hermes parity
// of that instruction, the M-11 CLI capability handshake in readiness, and the orbit
// skill's metrics contract.
//
// The in-process tests drive the real bridge module against a stubbed Orbit API and
// a throwaway agent command that records the prompt it received and replies from a
// control file. The process-level test starts the real bridge against a local HTTP
// server to prove the queue wiring (complete / needs_input / non-retryable fail).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRoomEnv } from '../lib/clean-room.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..');
const BRIDGE = join(ROOT, 'bridge.mjs');
const WORK = mkdtempSync(join(tmpdir(), 'orbit-metrics-'));
const CONTROL = join(WORK, 'control.json');
const PROMPT_LOG = join(WORK, 'prompts.jsonl');
const AGENT = join(WORK, 'agent.mjs');
const TOKEN = 'runner-secret-token-value';

writeFileSync(AGENT, `
import { appendFileSync, readFileSync } from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  appendFileSync(process.env.METRICS_TEST_LOG, JSON.stringify({
    prompt, url: process.env.ORBIT_URL || null, token: process.env.ORBIT_TOKEN || null,
  }) + '\\n');
  const ctl = JSON.parse(readFileSync(process.env.METRICS_TEST_CONTROL, 'utf8'));
  process.stdout.write(ctl.raw !== undefined ? ctl.raw : JSON.stringify(ctl));
});
`);

process.env.ORBIT_BASE = 'https://orbit.test';
process.env.ORBIT_ARTIFACT_BRIDGE_TOKEN = TOKEN;
process.env.ORBIT_AGENT_CMD = `${process.execPath} ${AGENT}`;
process.env.METRICS_TEST_CONTROL = CONTROL;
process.env.METRICS_TEST_LOG = PROMPT_LOG;
process.env.ORBIT_BRIDGE_BOOT_STATE = join(WORK, 'boot.json');
process.env.ORBIT_BRIDGE_INSTALL = 'manual';
process.env.ORBIT_CLI_BIN = join(WORK, 'no-such-orbit');

const bridge = await import('../bridge.mjs');

const INPUT = {
  request_id: 'req_abc123',
  prompt: 'how my Twitter audience is doing',
  existing_groups: [{ id: 'grp_search', title: 'Search', slug: 'search' }],
  report_time: '07:00',
  timezone: 'America/Los_Angeles',
};

function action(input = INPUT, extra = {}) {
  return {
    id: 'act_metrics_1', action: 'metrics.setup', kind: 'metrics', object_id: input.request_id,
    request_id: input.request_id, status: 'pending', attempts: 0,
    input: { ...input, attempt: 1 }, ...extra,
  };
}

function setAgentReply(payload) {
  writeFileSync(CONTROL, JSON.stringify(payload));
}

function stubOrbit() {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method: opts.method || 'GET', body });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  return calls;
}

function readPrompts() {
  try {
    return readFileSync(PROMPT_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

const ORIGIN = 'https://orbit.test';

// ------------------------------------------------------- prompt contract ---

test('metrics.setup is the only metric action kind and existing kinds are preserved', () => {
  const kinds = bridge.actionKinds();
  assert.ok(kinds.includes('metrics.setup'), 'metrics.setup must be dispatched');
  assert.ok(!kinds.includes('metrics.suggest'), 'metrics.suggest is deferred out of the MVP');
  for (const existing of ['work.plan', 'work.execute', 'artifact.feedback', 'inbox.decision',
    'workflow.install', 'workflow.run']) {
    assert.ok(kinds.includes(existing), `${existing} must keep its handler`);
  }
  const source = readFileSync(BRIDGE, 'utf8');
  assert.ok(!/['"]metrics\.suggest['"]\s*:/.test(source), 'no metrics.suggest handler key in bridge.mjs');
});

test('the metrics prompt carries the request id, the words, existing groups and all six steps', () => {
  const prompt = bridge.metricsSetupPrompt(action());
  assert.match(prompt, /Setup request: req_abc123/);
  assert.match(prompt, /Help me start tracking: "how my Twitter audience is doing"\./);
  assert.match(prompt, /Existing groups:\n {3}- Search — grp_search \(search\)/);
  assert.match(prompt, /Report time: 07:00 \(America\/Los_Angeles\)\./);
  for (const step of bridge.METRICS_SETUP_STEPS) {
    assert.ok(prompt.includes(step), `prompt must include step: ${step.slice(0, 40)}`);
  }
  assert.match(prompt, /^1\. Check for an existing tracked group/m);
  assert.match(prompt, /^6\. Tell me, in two sentences/m);
});

test('the metrics prompt checks the CLI against the I06 minimum and asks one access step', () => {
  const prompt = bridge.metricsSetupPrompt(action());
  assert.equal(bridge.METRICS_MIN_CLI_VERSION, '0.2.0');
  assert.match(prompt, /`orbit --version`/);
  assert.match(prompt, /older than 0\.2\.0/);
  assert.match(prompt, /`orbit metrics` is not a command, re-run pairing STEP 5-6/);
  assert.match(prompt, /sign-in or an API key, stop and tell me exactly what to do \(one step\)/);
  assert.match(prompt, /Never put a credential in Orbit or in a message/);
  assert.match(prompt, /never invent a measurement and never record 0/);
  assert.match(prompt, /stays Setting up until you record a measurement with `orbit metrics measure`/);
  assert.match(prompt, /orbit metrics observe/);
  assert.match(prompt, /orbit-metrics:<group_id>/);
  assert.match(prompt, /"state":"completed"/);
  assert.match(prompt, /"state":"needs_input"/);
  assert.match(prompt, /"state":"failed"/);
  assert.match(prompt, /two sentences/);
  assert.match(prompt, /Orbit API: https:\/\/orbit\.test/);
  assert.match(prompt, /stays Setting up/);
});

test('the metrics prompt lists "none yet" when there are no existing groups', () => {
  const prompt = bridge.metricsSetupPrompt(action({ ...INPUT, existing_groups: [] }));
  assert.match(prompt, /Existing groups:\n {3}none yet/);
  assert.ok(!prompt.includes('— grp_'));
});

test('the metrics prompt carries no secret, credential path or local credential file', () => {
  const prompt = bridge.metricsSetupPrompt(action());
  const instruction = bridge.metricsSetupInstruction(INPUT);
  // The only local path in the full prompt is the agent's own workspace, which the
  // shared agentContext names; the metrics instruction itself names none.
  assert.ok(!instruction.includes('/home/'), 'the setup instruction names no local path');
  const withoutContext = prompt.replace(bridge.agentContext(process.env), '');
  for (const forbidden of [
    TOKEN, /ORBIT_TOKEN\s*[:=]\s*\S/, /Bearer\s+\S/, /~\/\.config/, /~\/\.cache/,
    /\.config\/orbit/, /pass show/, /sk-[A-Za-z0-9]{8,}/, /ghp_[A-Za-z0-9]{8,}/,
    /BEGIN [A-Z ]*PRIVATE KEY/, /\/home\//,
  ]) {
    if (typeof forbidden === 'string') {
      assert.ok(!prompt.includes(forbidden), 'prompt must not contain the runner key');
      assert.ok(!instruction.includes(forbidden));
    } else {
      assert.ok(!withoutContext.match(forbidden), `prompt must not match ${forbidden}`);
      assert.ok(!instruction.match(forbidden), `instruction must not match ${forbidden}`);
    }
  }
  // The token is exported to the agent's environment by the bridge instead.
  assert.match(prompt, /ORBIT_URL and ORBIT_TOKEN are set in your environment/);
});

test('a caller-supplied orbit_base_url is honoured and /api/v1 is normalized off', () => {
  const prompt = bridge.metricsSetupPrompt(action({ ...INPUT, orbit_base_url: 'https://orbit.example.com/api/v1/' }));
  assert.match(prompt, /Orbit API: https:\/\/orbit\.example\.com\./);
  assert.ok(!prompt.includes('https://orbit.example.com/api/v1'));
});

// ---------------------------------------------------------- validation ---

test('metrics.setup input validation rejects a malformed action before any spawn or request', async () => {
  const calls = stubOrbit();
  const cases = [
    [{ ...INPUT, request_id: '' }, /metrics_setup_invalid_request_id/],
    [{ ...INPUT, prompt: '   ' }, /metrics_setup_invalid_prompt/],
    [{ ...INPUT, existing_groups: 'Search' }, /metrics_setup_invalid_existing_groups/],
    [{ ...INPUT, existing_groups: [{ slug: 'x' }] }, /metrics_setup_invalid_existing_groups/],
    [{ ...INPUT, report_time: 700 }, /metrics_setup_invalid_report_time/],
    [{ ...INPUT, timezone: ['PST'] }, /metrics_setup_invalid_timezone/],
    [{ ...INPUT, orbit_base_url: 42 }, /metrics_setup_invalid_orbit_base_url/],
  ];
  for (const [input, pattern] of cases) {
    await assert.rejects(
      () => bridge.metricsSetupAction(action(input), 'claim-token'),
      (error) => pattern.test(error.message) && error.retryable === false,
    );
  }
  assert.equal(calls.length, 0, 'invalid input must not touch Orbit or run an agent turn');
});

test('null report_time/timezone are tolerated, as the server may send them', () => {
  const input = bridge.metricsSetupInput(action({ ...INPUT, report_time: null, timezone: null }));
  assert.equal(input.report_time, '');
  assert.equal(input.timezone, '');
  const prompt = bridge.metricsSetupPrompt(action({ ...INPUT, report_time: null, timezone: null }));
  assert.match(prompt, /Report time: \(not set\) \(\(not set\)\)\./);
});

// ----------------------------------------------------------- lifecycle ---

test('a completed setup replies with two sentences, completes the action, and writes no metrics state', async () => {
  const calls = stubOrbit();
  writeFileSync(PROMPT_LOG, '');
  setAgentReply({
    reply: 'Now tracking Search metrics: impressions and clicks. I still need your X sign-in to see revenue.',
    state: 'completed',
  });
  const result = await bridge.metricsSetupAction(action(), 'claim-token');
  assert.equal(result.status, 'completed');
  assert.equal(result.reply, 'Now tracking Search metrics: impressions and clicks. I still need your X sign-in to see revenue.');

  const progress = calls.filter((c) => c.url.endsWith('/agent/actions/act_metrics_1/progress'));
  assert.equal(progress.length, 1, 'runActionAgent marks the action working');
  assert.equal(progress[0].body.status, 'working');
  const complete = calls.filter((c) => c.url.endsWith('/agent/actions/act_metrics_1/complete'));
  assert.equal(complete.length, 1);
  assert.equal(complete[0].body.reply, result.reply);
  assert.equal(complete[0].body.token, 'claim-token');
  assert.equal(calls.filter((c) => c.url.endsWith('/fail')).length, 0);
  // The bridge never writes a measurement or an observation: only the agent does,
  // through the orbit CLI, so a reply alone leaves the group Setting up.
  for (const call of calls) {
    assert.ok(!/\/(metrics|measurements|observe|reports)\b/.test(call.url), `unexpected metrics write: ${call.url}`);
  }

  // The agent received the exact prompt, with the CLI's own connection exported.
  const [turn] = readPrompts();
  assert.equal(turn.prompt, bridge.metricsSetupPrompt(action()));
  assert.equal(turn.url, ORIGIN);
  assert.equal(turn.token, TOKEN);
  assert.ok(!turn.prompt.includes(TOKEN), 'the prompt itself never carries the key');
});

test('needs_input is reported through progress and never completed', async () => {
  const calls = stubOrbit();
  writeFileSync(PROMPT_LOG, '');
  setAgentReply({
    reply: 'Sign in to X in the browser your agent uses',
    state: 'needs_input',
  });
  const result = await bridge.metricsSetupAction(action(), 'claim-token');
  assert.equal(result.status, 'needs_input');
  assert.equal(result.reply, 'Sign in to X in the browser your agent uses');

  const needs = calls.filter((c) => c.url.endsWith('/progress') && c.body.status === 'needs_input');
  assert.equal(needs.length, 1, 'one needs_input progress call');
  assert.equal(needs[0].body.reply, 'Sign in to X in the browser your agent uses');
  assert.equal(needs[0].body.token, 'claim-token');
  assert.equal(calls.filter((c) => c.url.endsWith('/complete')).length, 0, 'needs_input is not completion');
  assert.equal(calls.filter((c) => c.url.endsWith('/fail')).length, 0);
});

test('state is case-insensitive and a missing state completes the action', async () => {
  const calls = stubOrbit();
  setAgentReply({ reply: 'Please sign in.', state: 'NEEDS_INPUT' });
  const first = await bridge.metricsSetupAction(action(), 'claim-token');
  assert.equal(first.status, 'needs_input');
  assert.equal(first.reply, 'Please sign in.');

  const calls2 = stubOrbit();
  setAgentReply({ reply: 'Tracking three metrics now.' });
  const second = await bridge.metricsSetupAction(action(), 'claim-token');
  assert.equal(second.status, 'completed');
  assert.equal(calls2.filter((c) => c.url.endsWith('/progress') && c.body.status === 'needs_input').length, 0);
  assert.equal(calls2.filter((c) => c.url.endsWith('/complete')).length, 1);
  assert.ok(calls.length >= 2);
});

test('an agent-declared failure is terminal by default and carries the one-line reason', async () => {
  const calls = stubOrbit();
  setAgentReply({
    reply: 'Orbit CLI is older than 0.2.0 — re-run pairing STEP 5-6',
    state: 'failed',
  });
  await assert.rejects(
    () => bridge.metricsSetupAction(action(), 'claim-token'),
    (error) => /older than 0\.2\.0/.test(error.message) && error.retryable === false,
  );
  assert.equal(calls.filter((c) => c.url.endsWith('/complete')).length, 0);
  // The handler throws; processAction posts the fail with the declared retryability.
  assert.equal(calls.filter((c) => c.url.endsWith('/fail')).length, 0);
});

test('an agent-declared failure honours continue:true as retryable', async () => {
  stubOrbit();
  setAgentReply({ reply: 'No readable source found', state: 'failed' });
  await assert.rejects(
    () => bridge.metricsSetupAction(action(), 'claim-token'),
    (error) => /No readable source found/.test(error.message) && error.retryable === false,
  );
  setAgentReply({ reply: 'The provider timed out', state: 'failed', continue: true });
  await assert.rejects(
    () => bridge.metricsSetupAction(action(), 'claim-token'),
    (error) => /provider timed out/.test(error.message) && error.retryable === true,
  );
});

test('an unreadable agent reply rejects before anything is completed', async () => {
  const calls = stubOrbit();
  setAgentReply({ raw: '{"error":{"message":"provider failed"}}' });
  await assert.rejects(() => bridge.metricsSetupAction(action(), 'claim-token'), /runtime error|could not be read|no readable answer/);
  assert.equal(calls.filter((c) => c.url.endsWith('/complete')).length, 0);
});

// ------------------------------------------- OpenClaw / Hermes parity ---

test('OpenClaw and Hermes receive the identical setup instruction', () => {
  const openclawEnv = {
    ...process.env,
    ORBIT_AGENT_CMD: 'openclaw agent exec --json --message-file /srv/oc/prompt.txt',
    ORBIT_OPENCLAW_WORKSPACE: '/srv/openclaw/workspace',
    ORBIT_OPENCLAW_AGENT: 'main',
    ORBIT_CLI_BIN: '/opt/orbit/bin/orbit',
  };
  const hermesEnv = {
    ...process.env,
    ORBIT_AGENT_CMD: 'hermes -z --cli',
    ORBIT_HERMES_WORKSPACE: '/srv/hermes-home',
    ORBIT_HERMES_PROFILE: 'default',
    ORBIT_CLI_BIN: '/opt/orbit/bin/orbit',
  };
  const a = action();
  const instruction = bridge.metricsSetupInstruction({ ...bridge.metricsSetupInput(a), orbit_base_url: ORIGIN });
  const openclaw = bridge.metricsSetupPrompt(a, openclawEnv);
  const hermes = bridge.metricsSetupPrompt(a, hermesEnv);

  // The instruction block (M-6 six steps + version check + access ask) is byte-identical.
  assert.ok(openclaw.includes(instruction));
  assert.ok(hermes.includes(instruction));
  // The full prompts differ only in the existing YOUR OWN WORKING CONTEXT block.
  const strip = (prompt, env) => prompt.replace(bridge.agentContext(env), '');
  assert.equal(strip(openclaw, openclawEnv), strip(hermes, hermesEnv));
  assert.match(openclaw, /This run uses your OpenClaw agent "main"/);
  assert.match(openclaw, /use sessions_search/);
  assert.match(hermes, /This run uses your Hermes profile "default"/);
  assert.match(hermes, /use session_search/);
  for (const step of bridge.METRICS_SETUP_STEPS) {
    assert.ok(openclaw.includes(step) && hermes.includes(step), 'both harnesses see all six steps');
  }
  assert.equal(
    openclaw.split('\n').filter((l) => l.includes('0.2.0')).join('\n'),
    hermes.split('\n').filter((l) => l.includes('0.2.0')).join('\n'),
    'the CLI version check is the same on both harnesses',
  );

  // Both real adapter files exist and only translate stdin -> the runtime command;
  // the prompt is built once, in bridge.mjs, so no harness can drift its wording.
  for (const file of ['agent-openclaw.mjs', 'agent-hermes.mjs']) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.ok(!/metrics\.setup|Help me start tracking|orbit metrics/.test(text),
      `${file} must not carry its own metrics instruction`);
  }
});

// ------------------------------------------------ readiness capability ---

function fakeCli(name, { json = null, version = '', exit = 0 } = {}) {
  const path = join(WORK, name);
  const script = `#!/bin/sh
if [ "$1 $2" = "version --json" ] && [ -n "${json ? '1' : ''}" ]; then
  printf '%s' '${json}'
  exit ${exit}
fi
if [ "$1" = "--version" ]; then
  printf '%s\\n' '${version}'
  exit 0
fi
exit 1
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

test('the CLI probe reports the version and metrics support from version --json', () => {
  const env = { ...process.env, ORBIT_CLI_BIN: fakeCli('orbit-new', {
    json: '{"name":"orbit-cli","version":"0.2.0","supports_metrics":true}', version: 'orbit 0.2.0',
  }) };
  const probe = bridge.probeOrbitCli(env);
  assert.deepEqual(probe, { installed: true, cli_version: '0.2.0', metrics_support: true });
});

test('an older CLI, a CLI without metrics, and a missing CLI are all honest', () => {
  const oldEnv = { ...process.env, ORBIT_CLI_BIN: fakeCli('orbit-old', { version: 'orbit 0.1.4' }) };
  assert.deepEqual(bridge.probeOrbitCli(oldEnv), { installed: true, cli_version: '0.1.4', metrics_support: false });

  const noMetricsEnv = { ...process.env, ORBIT_CLI_BIN: fakeCli('orbit-nometrics', {
    json: '{"name":"orbit-cli","version":"0.2.0","supports_metrics":false}', version: 'orbit 0.2.0',
  }) };
  assert.deepEqual(bridge.probeOrbitCli(noMetricsEnv), { installed: true, cli_version: '0.2.0', metrics_support: false });

  const missingEnv = { ...process.env, ORBIT_CLI_BIN: join(WORK, 'definitely-not-here') };
  assert.deepEqual(bridge.probeOrbitCli(missingEnv), { installed: false, cli_version: null, metrics_support: false });
});

test('semver comparison follows the I06 minimum 0.2.0', () => {
  assert.equal(bridge.parseOrbitVersion('orbit 0.2.0'), '0.2.0');
  assert.equal(bridge.parseOrbitVersion('nonsense'), null);
  assert.equal(bridge.orbitSupportsMetrics('0.2.0'), true);
  assert.equal(bridge.orbitSupportsMetrics('orbit 0.2.0'), true);
  assert.equal(bridge.orbitSupportsMetrics('0.10.0'), true);
  assert.equal(bridge.orbitSupportsMetrics('1.0.0'), true);
  assert.equal(bridge.orbitSupportsMetrics('0.1.9'), false);
  assert.equal(bridge.orbitSupportsMetrics('0.0.1'), false);
  assert.equal(bridge.orbitSupportsMetrics('garbage'), false);
});

test('the readiness report carries metrics_support and cli_version, identically on both harnesses', async () => {
  const calls = stubOrbit();
  const base = {
    ok: true, at: '2026-12-28T00:00:00.000Z',
    checks: { orbit_api: { ok: true }, agent_reply: { ok: true, reply: 'ready' } },
  };
  const newCli = fakeCli('orbit-ready', {
    json: '{"name":"orbit-cli","version":"0.2.0","supports_metrics":true}', version: 'orbit 0.2.0',
  });
  process.env.ORBIT_CLI_BIN = newCli;
  assert.equal(await bridge.reportReadiness(base), true);
  const [post] = calls.filter((c) => c.url.endsWith('/connections/readiness'));
  assert.equal(post.body.metrics_support, true);
  assert.equal(post.body.cli_version, '0.2.0');

  process.env.ORBIT_CLI_BIN = fakeCli('orbit-older', { version: 'orbit 0.1.0' });
  assert.equal(await bridge.reportReadiness(base), true);
  const older = calls.filter((c) => c.url.endsWith('/connections/readiness')).at(-1);
  assert.equal(older.body.metrics_support, false);
  assert.equal(older.body.cli_version, '0.1.0');

  // OpenClaw and Hermes environments resolve the same CLI and the same answer.
  const ocEnv = { ...process.env, ORBIT_AGENT_CMD: 'openclaw', ORBIT_CLI_BIN: newCli };
  const hmEnv = { ...process.env, ORBIT_AGENT_CMD: 'hermes', ORBIT_CLI_BIN: newCli };
  assert.deepEqual(bridge.probeOrbitCli(ocEnv), bridge.probeOrbitCli(hmEnv));
});

// ------------------------------------------------------- skill contract ---

test('the orbit skill is shipped with the metrics reference and a bumped version', async () => {
  const { shipped, previousHashes } = await import('../scripts/orbit-guidance.mjs');
  const s = shipped();
  assert.equal(s.version, '2.3.0');
  assert.ok(!previousHashes().includes(s.contentHash));
  const dir = join(ROOT, 'skills', 'orbit');
  const files = readdirSync(join(dir, 'references'));
  assert.ok(files.includes('metrics.md'), 'references/metrics.md must ship with the skill');
  assert.ok(files.includes('scenarios.md'));
  const skill = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  assert.match(skill, /## Metrics and the Daily Report/);
  assert.match(skill, /references\/metrics\.md/);
  const reference = readFileSync(join(dir, 'references', 'metrics.md'), 'utf8');
  for (const required of [
    'orbit --version', '0.2.0', 'supports_metrics', 'orbit metrics list', 'orbit metrics show',
    'orbit metrics track', 'orbit metrics metric-add', 'orbit metrics measure', 'orbit metrics observe',
    'orbit metrics pause', 'orbit report show', 'orbit-metrics:<group_id>', 'partial', 'needs_access',
    'needs_input', 'never store 0', 'one setup flow',
  ]) {
    assert.ok(reference.toLowerCase().includes(required.toLowerCase()),
      `references/metrics.md must cover: ${required}`);
  }
});

// --------------------------------------------- process-level end-to-end ---

test('the real bridge process completes, waits for input, and fails invalid setup non-retryably', async () => {
  const api = {
    actions: [
      { ...action(INPUT, { id: 'act_e2e_ok' }) },
      { id: 'act_e2e_wait', action: 'metrics.setup', kind: 'metrics', object_id: 'req_wait',
        request_id: 'req_wait', status: 'pending', attempts: 0,
        input: { ...INPUT, request_id: 'req_wait', prompt: 'track my GitHub stars', attempt: 1 } },
      { id: 'act_e2e_bad', action: 'metrics.setup', kind: 'metrics', object_id: 'req_bad',
        request_id: 'req_bad', status: 'pending', attempts: 0,
        input: { request_id: 'req_bad', attempt: 1 } },
    ],
    completed: [], needs: [], failures: [], prompts: [], claims: 0,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const reply = (status, data) => {
        const text = JSON.stringify(data);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      if (path === '/agent/actions' && req.method === 'GET') return reply(200, { requests: api.actions });
      if (path.endsWith('/claim')) {
        api.claims += 1;
        const id = path.split('/').at(-2);
        api.actions = api.actions.filter((a) => a.id !== id);
        return reply(200, { ok: true, claim_token: 'claim', token: 'claim' });
      }
      if (path.endsWith('/progress') || path.endsWith('/heartbeat')) {
        if (path.endsWith('/progress') && body.status === 'needs_input') api.needs.push({ path, body });
        return reply(200, { ok: true });
      }
      if (path.endsWith('/complete')) { api.completed.push({ path, body }); return reply(200, { ok: true }); }
      if (path.endsWith('/fail')) { api.failures.push({ path, body }); return reply(200, { ok: true }); }
      if (path === '/workflows/sync' || path === '/connections/readiness') return reply(200, { ok: true });
      return reply(200, { ok: true });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const root = mkdtempSync(join(tmpdir(), 'orbit-metrics-e2e-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const control = join(root, 'control.json');
  writeFileSync(control, JSON.stringify({
    reply: 'Tracking is set up. Nothing else is needed from you.', state: 'completed',
  }));
  const log = join(root, 'prompts.jsonl');
  const agent = join(root, 'agent.mjs');
  writeFileSync(agent, `
import { appendFileSync, readFileSync } from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt }) + '\\n');
  if (/This is an Orbit connection self-test/.test(prompt)) {
    process.stdout.write(JSON.stringify({ reply: 'ready' }));
    return;
  }
  if (/track my GitHub stars/.test(prompt)) {
    process.stdout.write(JSON.stringify({
      reply: 'Sign in to GitHub in the browser your agent uses',
      state: 'needs_input',
    }));
    return;
  }
  process.stdout.write(readFileSync(${JSON.stringify(control)}, 'utf8'));
});
`);
  const cli = fakeCli2(join(root, 'orbit'), '{"name":"orbit-cli","version":"0.2.0","supports_metrics":true}');
  const env = cleanRoomEnv({
    root, home, identity: `metrics-${Date.now()}@cleanroom.invalid`, env: process.env,
    overrides: {
      ORBIT_BASE: `http://127.0.0.1:${port}`,
      ORBIT_ARTIFACT_BRIDGE_TOKEN: 'test-token',
      ORBIT_AGENT_CMD: `${process.execPath} ${agent}`,
      ORBIT_BRIDGE_INTERVAL_MS: '100',
      ORBIT_BRIDGE_BOOT_STATE: join(home, '.local', 'state', 'orbit-bridge', 'boot.json'),
      ORBIT_CLI_BIN: cli,
    },
  });
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: root });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(api.completed.length >= 1 && api.needs.length >= 1 && api.failures.length >= 1)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill('SIGTERM');
    await new Promise((r) => child.once('close', r));

    assert.equal(api.completed.length, 1, `one completion; stderr: ${stderr.slice(-300)}`);
    assert.equal(api.completed[0].path, '/agent/actions/act_e2e_ok/complete');
    assert.equal(api.completed[0].body.reply, 'Tracking is set up. Nothing else is needed from you.');
    assert.equal(api.needs.length, 1, 'one needs_input progress for the access ask');
    assert.equal(api.needs[0].body.reply, 'Sign in to GitHub in the browser your agent uses');
    assert.equal(api.failures.length, 1, 'the malformed metrics.setup input fails once');
    assert.equal(api.failures[0].path, '/agent/actions/act_e2e_bad/fail');
    assert.equal(api.failures[0].body.retryable, false);
    assert.match(api.failures[0].body.error, /metrics_setup_invalid_prompt/);
    // The bad action never spawned an agent turn.
    const prompts = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).prompt);
    assert.equal(prompts.filter((p) => p.includes('act_e2e_bad') || p.includes('req_bad')).length, 0);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise((r) => server.close(r));
  }
});

function fakeCli2(path, jsonOut) {
  writeFileSync(path, `#!/bin/sh
if [ "$1 $2" = "version --json" ]; then printf '%s' '${jsonOut}'; exit 0; fi
if [ "$1" = "--version" ]; then printf 'orbit 0.2.0\\n'; exit 0; fi
exit 1
`);
  chmodSync(path, 0o755);
  return path;
}
