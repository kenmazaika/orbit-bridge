// Clean-room preflight for Orbit harnesses and agent adapters.
//
// The failure this exists for: an evaluator harness created a disposable HOME and
// workspace, spawned the real `hermes` CLI, and inherited the operator's
// HERMES_HOME from its own environment. The disposable HOME did not matter —
// Hermes resolved its config, memory and session store from HERMES_HOME and wrote
// eight test sessions into the live store. A fresh working directory is not
// isolation; only the resolved runtime state is.
//
// Rules enforced here:
//   1. Resolve the paths the runtime will ACTUALLY use (HOME -> HERMES_HOME ->
//      state.db / sessions / memory, OpenClaw state + config + agent DB, the
//      `orbit` CLI config, bridge credentials, workspaces, cwd). No name-based
//      guessing: the resolved path is compared against the operator's real
//      locations, which are derived from the passwd entry, not from $HOME.
//   2. A run that declares itself a clean room (ORBIT_CLEAN_ROOM=1 or
//      ORBIT_CLEAN_ROOM_ROOT) must keep every runtime-state path under that root
//      and outside every personal location.
//   3. A process whose HOME was replaced by the caller is treated as an isolated
//      run even without the marker: refusing is the only safe answer, because
//      the child's runtime state can no longer be proven to be the caller's own.
//   4. Provider credentials are the one thing inherited from the operator, and
//      only through an explicit allowlist. Runtime state is never inherited.
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

/** Provider keys a clean room may inherit: they authenticate a model, nothing else. */
export const PROVIDER_KEY_ALLOWLIST = Object.freeze([
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'MISTRAL_API_KEY',
  'OPENROUTER_API_KEY',
  'ZAI_API_KEY',
  'GLM_API_KEY',
  'MOONSHOT_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'PERPLEXITY_API_KEY',
]);

/** Environment that is safe to carry into a clean room (no runtime state). */
export const SAFE_PASSTHROUGH = Object.freeze([
  'PATH', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  'SHELL', 'USER', 'LOGNAME', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS', 'NODE_PATH',
  'CI', 'GITHUB_ACTIONS', 'RUNNER_OS', 'RUNNER_ARCH',
]);

/** Variables that name runtime state. They are dropped by cleanRoomEnv(). */
export const RUNTIME_STATE_ENV = Object.freeze([
  'HOME', 'HERMES_HOME', 'HERMES_CONFIG', 'HERMES_CONFIG_PATH', 'HERMES_PROFILE',
  'HERMES_STATE_DB', 'HERMES_SESSIONS_DIR', 'HERMES_MEMORY_DB',
  'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_CONFIG', 'OPENCLAW_HOME',
  'OPENCLAW_WORKSPACE', 'ORBIT_CONFIG', 'ORBIT_CONFIG_PATH', 'ORBIT_BRIDGE_ENV',
  'ORBIT_AGENT_ENV_FILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'XDG_STATE_HOME', 'ORBIT_ARTIFACT_BRIDGE_TOKEN', 'ORBIT_TOKEN', 'ORBIT_BRIDGE_TOKEN',
  'ORBIT_BASE', 'ORBIT_URL', 'ORBIT_TEST_ACCOUNT', 'ORBIT_CLEAN_ROOM',
  'ORBIT_CLEAN_ROOM_ROOT', 'ORBIT_CLEAN_ROOM_ENDPOINT',
]);

const PRODUCTION_ORIGINS = Object.freeze(['https://orbit.notesfromtheloop.com']);

export class CleanRoomRefused extends Error {
  constructor(violations, { root = '', exitCode = 78 } = {}) {
    const lines = violations.map((v) => `  - ${v.check}: ${v.reason}${v.path ? ` [${v.path}]` : ''}`);
    super([
      `clean-room refused before launching an agent: ${violations.length} isolation violation(s)`,
      ...lines,
      'Refusing to start. Give the run a disposable ORBIT_CLEAN_ROOM_ROOT and build its',
      'environment with cleanRoomEnv(), or remove the inherited runtime-state variables.',
    ].join('\n'));
    this.name = 'CleanRoomRefused';
    this.code = 'ORBIT_CLEAN_ROOM_REFUSED';
    this.exitCode = exitCode;
    this.violations = violations;
    this.root = root;
  }
}

/** The operator's real home: the passwd entry, never the possibly-replaced $HOME. */
export function realHome() {
  try {
    return userInfo().homedir;
  } catch {
    return process.env.HOME || '';
  }
}

export function normalizePath(value, base = process.cwd()) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  const absolute = isAbsolute(raw) ? raw : resolve(base, raw);
  try {
    return realpathSync.native(absolute);
  } catch {
    return resolve(absolute);
  }
}

/** True when `child` is `parent` or lives inside it (symlinks resolved). */
export function isWithin(child, parent) {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  if (!c || !p) return false;
  if (c === p) return true;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function parseEnvFile(file) {
  const values = {};
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return values;
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * Every place the operator's real agent state lives. `inheritedEnv` is the
 * operator's own environment (the parent process), used to add live roots the
 * operator named explicitly. It must not be the environment being checked.
 */
export function personalLocations({ home = realHome(), inheritedEnv = {} } = {}) {
  const h = normalizePath(home);
  const locations = [];
  // `cwd: false` means a broadly-scoped root that a harness may legitimately work
  // under (Kanban workspaces live inside ~/.hermes); it still shadows runtime
  // state, but not the working directory check.
  const add = (check, path, note, { cwd = true, exclude = [] } = {}) => {
    const p = normalizePath(path);
    if (p) locations.push({ check, path: p, note, cwd, exclude: exclude.map((e) => normalizePath(e)) });
  };
  add('hermes-home', join(h, '.hermes'), "the live Hermes config, memory and session store", {
    cwd: false,
    // ~/.hermes/cache holds model catalogs and scratch data, never the session
    // store or memory. A disposable root there does not resolve into live state.
    exclude: [join(h, '.hermes', 'cache')],
  });
  add('hermes-sessions', join(h, '.hermes', 'sessions'), 'the live Hermes transcript directory');
  add('hermes-state-db', join(h, '.hermes', 'state.db'), 'the live Hermes session database');
  add('hermes-memory-db', join(h, '.hermes', 'memory_store.db'), 'the live Hermes memory database');
  add('hermes-profiles', join(h, '.hermes', 'profiles'), "the operator's Hermes profiles");
  add('hermes-config', join(h, '.hermes', 'config.yaml'), "the operator's Hermes configuration");
  add('openclaw-home', join(h, '.openclaw'), "the live OpenClaw install");
  add('openclaw-state-db', join(h, '.openclaw', 'state', 'openclaw.sqlite'), 'the live OpenClaw state database');
  add('openclaw-agent-store', join(h, '.openclaw', 'agents'), 'the live OpenClaw agent/session databases');
  add('openclaw-workspace', join(h, '.openclaw', 'workspace'), "the operator's OpenClaw workspace");
  add('cli-config', join(h, '.config', 'orbit'), "the operator's `orbit` CLI login", { cwd: false });
  add('bridge-credentials', join(h, '.config', 'orbit-bridge.env'), "the operator's bridge credentials");
  add('bridge-credentials', join(h, '.openclaw', 'workspace', 'state', 'orbit-bridge.env'), "the operator's bridge credentials");
  add('hermes-env', join(h, '.hermes', '.env'), "the operator's provider keys");

  // The parent environment can name additional live roots (e.g. a non-default
  // HERMES_HOME or an OpenClaw state directory). Those are personal too.
  const named = {
    HERMES_HOME: 'hermes-home',
    OPENCLAW_STATE_DIR: 'openclaw-state',
    OPENCLAW_CONFIG_PATH: 'openclaw-config',
    OPENCLAW_CONFIG: 'openclaw-config',
    ORBIT_CONFIG: 'cli-config',
    ORBIT_CONFIG_PATH: 'cli-config',
    ORBIT_BRIDGE_ENV: 'bridge-credentials',
  };
  for (const [key, check] of Object.entries(named)) {
    if (inheritedEnv[key]) {
      add(check, inheritedEnv[key], `the operator's live ${key}`, {
        cwd: !['hermes-home', 'cli-config'].includes(check),
        exclude: check === 'hermes-home' ? [join(h, '.hermes', 'cache')] : [],
      });
    }
  }
  return locations;
}

function expandPath(value, env, effectiveHome) {
  let out = String(value || '').trim();
  if (!out) return '';
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => env[name] ?? m);
  if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(out)) return '';
  if (out === '~') return effectiveHome;
  if (out.startsWith('~/')) return join(effectiveHome, out.slice(2));
  return out;
}

function openclawWorkspace(env, effectiveHome, openclawConfig) {
  const override = expandPath(env.ORBIT_OPENCLAW_WORKSPACE, env, effectiveHome);
  if (override) return override;
  let config = null;
  try {
    config = JSON.parse(readFileSync(openclawConfig, 'utf8'));
  } catch {
    config = null;
  }
  const agentId = String(env.ORBIT_OPENCLAW_AGENT || '').trim() || 'main';
  const agents = config?.agents || {};
  const configured = agents.entries?.[agentId]?.workspace || agents.defaults?.workspace;
  const expanded = configured ? expandPath(configured, env, effectiveHome) : '';
  return expanded || join(effectiveHome, '.openclaw', 'workspace');
}

/**
 * Resolve what the runtime will actually use for this environment. Every entry
 * carries the variable that named it and whether it must live inside the
 * clean-room root.
 */
export function resolveRuntimeState(env = process.env, { cwd = process.cwd(), home } = {}) {
  const operatorHome = normalizePath(home || realHome());
  const effectiveHome = normalizePath(env.HOME || operatorHome);
  const hermesHome = normalizePath(env.HERMES_HOME || join(effectiveHome, '.hermes'));
  const openclawState = normalizePath(env.OPENCLAW_STATE_DIR || join(effectiveHome, '.openclaw'));
  const openclawConfig = normalizePath(
    env.OPENCLAW_CONFIG_PATH || env.OPENCLAW_CONFIG || join(openclawState, 'openclaw.json'),
  );
  const cliConfig = normalizePath(
    env.ORBIT_CONFIG || env.ORBIT_CONFIG_PATH || join(effectiveHome, '.config', 'orbit', 'config.json'),
  );
  const bridgeEnv = normalizePath(
    env.ORBIT_BRIDGE_ENV || join(effectiveHome, '.config', 'orbit-bridge.env'),
  );
  const agentEnvFile = normalizePath(
    env.ORBIT_AGENT_ENV_FILE || join(hermesHome, '.env'),
  );

  const entries = [];
  const entry = (check, key, path, requireRoot = true) => {
    if (path) entries.push({ check, key, path: normalizePath(path), requireRoot });
  };
  entry('home', 'HOME', effectiveHome, true);
  entry('hermes-home', 'HERMES_HOME', hermesHome, true);
  entry('hermes-sessions', 'HERMES_HOME/sessions', join(hermesHome, 'sessions'), true);
  entry('hermes-state-db', 'HERMES_HOME/state.db', env.HERMES_STATE_DB || join(hermesHome, 'state.db'), true);
  entry('hermes-memory-db', 'HERMES_HOME/memory_store.db', env.HERMES_MEMORY_DB || join(hermesHome, 'memory_store.db'), true);
  entry('hermes-profiles', 'HERMES_HOME/profiles', join(hermesHome, 'profiles'), true);
  entry('openclaw-state', 'OPENCLAW_STATE_DIR', openclawState, true);
  entry('openclaw-config', 'OPENCLAW_CONFIG_PATH', openclawConfig, true);
  entry('openclaw-state-db', 'state/openclaw.sqlite', join(openclawState, 'state', 'openclaw.sqlite'), true);
  entry('openclaw-agent-store', 'agents/', join(openclawState, 'agents'), true);
  entry('openclaw-credentials-db', 'client/credentials.sqlite', join(openclawState, 'client', 'credentials.sqlite'), true);
  entry('cli-config', 'ORBIT_CONFIG', cliConfig, true);
  entry('bridge-credentials', 'ORBIT_BRIDGE_ENV', bridgeEnv, true);
  entry('agent-env', 'ORBIT_AGENT_ENV_FILE', agentEnvFile, true);

  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
    if (env[key]) entry(key.toLowerCase().replace(/_/g, '-'), key, env[key], true);
  }

  const hermesWorkspace = resolve(expandPath(env.ORBIT_HERMES_WORKSPACE, env, effectiveHome) || effectiveHome);
  const ocWorkspace = resolve(openclawWorkspace(env, effectiveHome, openclawConfig));
  entry('hermes-workspace', 'ORBIT_HERMES_WORKSPACE', hermesWorkspace, true);
  entry('openclaw-workspace', 'ORBIT_OPENCLAW_WORKSPACE', ocWorkspace, true);

  // cwd is not runtime state, but it must never sit in a personal state tree.
  entry('cwd', 'cwd', cwd, false);

  return {
    operatorHome,
    home: effectiveHome,
    hermesHome,
    openclawState,
    openclawConfig,
    cliConfig,
    bridgeEnv,
    agentEnvFile,
    workspaces: { hermes: hermesWorkspace, openclaw: ocWorkspace },
    endpoint: String(env.ORBIT_BASE || env.ORBIT_URL || ''),
    declaredEndpoint: String(env.ORBIT_CLEAN_ROOM_ENDPOINT || ''),
    identity: String(env.ORBIT_TEST_ACCOUNT || env.ORBIT_CLEAN_ROOM_ID || ''),
    tokens: {
      bridge: env.ORBIT_ARTIFACT_BRIDGE_TOKEN || '',
      cli: env.ORBIT_TOKEN || '',
      bridgeAlt: env.ORBIT_BRIDGE_TOKEN || '',
    },
    entries,
  };
}

function personalCredentialHashes({ home = realHome(), inheritedEnv = {} } = {}) {
  const files = [
    join(home, '.config', 'orbit-bridge.env'),
    join(home, '.config', 'orbit-bridge-hermes.env'),
    join(home, '.openclaw', 'workspace', 'state', 'orbit-bridge.env'),
    join(home, '.openclaw', 'workspace', 'state', 'orbit-bridge-staging.env'),
    join(home, '.hermes', '.env'),
    join(home, '.openclaw', '.env'),
  ];
  if (inheritedEnv.ORBIT_BRIDGE_ENV) files.push(inheritedEnv.ORBIT_BRIDGE_ENV);
  const hashes = new Map();
  for (const file of files) {
    for (const [key, value] of Object.entries(parseEnvFile(file))) {
      if (!/TOKEN|KEY|SECRET/.test(key) || !value) continue;
      hashes.set(sha256(value), `${key} in ${file}`);
    }
  }
  // Do not treat values from `inheritedEnv` as the operator's here: in the
  // adapter and CLI the parent and child environment are the same object, so a
  // token the caller set for the clean room would match itself. A token is the
  // operator's when it is saved in one of the operator's credential files.
  return hashes;
}

/**
 * Compare a resolved runtime state against the clean-room root and the operator's
 * real locations. Pure: returns violations, never throws.
 */
export function evaluateCleanRoom({
  state,
  root = '',
  home = realHome(),
  inheritedEnv = {},
  allowProductionEndpoint = false,
  operatorIdentities = [],
  personalRoots = null,
} = {}) {
  const violations = [];
  const add = (check, path, reason) => violations.push({ check, path, reason });
  const rootPath = normalizePath(root);
  if (!rootPath) {
    add('root', '', 'ORBIT_CLEAN_ROOM_ROOT is not set; isolation cannot be proven');
  }
  const personal = personalRoots || personalLocations({ home, inheritedEnv });
  const hit = (path, { cwdCheck = false } = {}) => personal
    .filter((p) => {
      if (cwdCheck && p.cwd === false) return false;
      if (!isWithin(path, p.path)) return false;
      if ((p.exclude || []).some((excluded) => isWithin(path, excluded))) return false;
      return true;
    })
    // Prefer the most specific location so the message names the exact store.
    .sort((a, b) => b.path.length - a.path.length)[0];
  // Broad agent-home roots (marked cwd:false) shadow runtime state but not the
  // working directory: Kanban checkouts live under ~/.hermes and are still safe
  // to run from when the runtime state itself resolves elsewhere.

  if (state.home && state.operatorHome && state.home === state.operatorHome) {
    add('home', state.home, "HOME is the operator's own home; the runtime's default Hermes/OpenClaw state is the live store");
  }

  for (const item of state.entries) {
    if (item.check === 'cwd') {
      const cwdHit = hit(item.path, { cwdCheck: true });
      if (cwdHit) add('cwd', item.path, `the run's working directory is inside ${cwdHit.note} (${cwdHit.path})`);
      continue;
    }
    const personalHit = hit(item.path);
    if (personalHit) {
      add(item.check, item.path, `${item.key} resolves into ${personalHit.note} (${personalHit.path})`);
      continue;
    }
    if (rootPath && item.requireRoot && !isWithin(item.path, rootPath)) {
      add(item.check, item.path, `${item.key} resolves outside the clean-room root (${rootPath})`);
    }
  }

  const endpoint = state.endpoint.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  if (state.declaredEndpoint) {
    const declared = state.declaredEndpoint.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
    if (endpoint && declared !== endpoint) {
      add('endpoint', state.endpoint, `ORBIT_CLEAN_ROOM_ENDPOINT (${declared}) does not match the endpoint the run will call (${endpoint})`);
    }
  }
  if (endpoint && PRODUCTION_ORIGINS.includes(endpoint) && !allowProductionEndpoint) {
    add('endpoint', endpoint, 'the run points at production; set ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION=1 only for a disclosed final-acceptance run');
  }

  const personalHashes = personalCredentialHashes({ home, inheritedEnv });
  for (const [name, token] of Object.entries(state.tokens)) {
    if (!token) continue;
    if (personalHashes.has(sha256(token))) {
      add('bridge-credentials', name, `${name} is a credential that belongs to the operator (${personalHashes.get(sha256(token))})`);
    }
  }

  if (!state.identity) {
    add('identity', '', 'ORBIT_TEST_ACCOUNT is not set; the run does not declare an isolated test account');
  } else {
    for (const operator of operatorIdentities) {
      if (operator && String(operator).toLowerCase() === state.identity.toLowerCase()) {
        add('identity', state.identity, 'the declared test account is the operator identity');
      }
    }
  }

  return { ok: violations.length === 0, root: rootPath, state, violations };
}

/**
 * Preflight the environment a clean-room run is about to launch with. Never
 * throws: returns {ok, violations}. `assertCleanRoom` is the throwing form.
 */
export function preflight(env = process.env, {
  root = env.ORBIT_CLEAN_ROOM_ROOT || '',
  cwd = process.cwd(),
  home = realHome(),
  inheritedEnv = process.env,
  allowProductionEndpoint = env.ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION === '1',
  operatorIdentities = [],
  personalRoots = null,
} = {}) {
  const state = resolveRuntimeState(env, { cwd, home });
  // An inherited variable that points INTO the clean-room root is the room's own
  // configuration, not the operator's live state. Only outside-root values can
  // name a personal location.
  const rootPath = normalizePath(root);
  const inherited = { ...inheritedEnv };
  for (const key of ['HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH',
    'OPENCLAW_CONFIG', 'ORBIT_CONFIG', 'ORBIT_CONFIG_PATH', 'ORBIT_BRIDGE_ENV']) {
    if (inherited[key] && rootPath && isWithin(inherited[key], rootPath)) delete inherited[key];
  }
  return evaluateCleanRoom({
    state, root, home, inheritedEnv: inherited, allowProductionEndpoint, operatorIdentities, personalRoots,
  });
}

/** Throwing form. The error is typed and carries every violation. */
export function assertCleanRoom(env = process.env, options = {}) {
  const result = preflight(env, options);
  if (!result.ok) throw new CleanRoomRefused(result.violations, { root: result.root });
  return result.state;
}

/**
 * Build a clean-room environment: provider credentials may pass through (narrow
 * allowlist), every runtime-state variable is replaced with a path under `root`.
 * `env` must be the PARENT environment; nothing else from it is copied.
 */
export function cleanRoomEnv({
  root,
  home,
  identity = '',
  env = process.env,
  providerKeys = PROVIDER_KEY_ALLOWLIST,
  overrides = {},
} = {}) {
  const rootPath = normalizePath(root);
  if (!rootPath) throw new Error('cleanRoomEnv requires a root directory');
  const roomHome = normalizePath(home || join(rootPath, 'home'));
  const out = {};
  for (const key of SAFE_PASSTHROUGH) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  for (const key of providerKeys) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  Object.assign(out, {
    HOME: roomHome,
    HERMES_HOME: join(roomHome, '.hermes'),
    XDG_CONFIG_HOME: join(roomHome, '.config'),
    XDG_DATA_HOME: join(roomHome, '.local', 'share'),
    XDG_CACHE_HOME: join(roomHome, '.cache'),
    XDG_STATE_HOME: join(roomHome, '.local', 'state'),
    OPENCLAW_STATE_DIR: join(roomHome, '.openclaw'),
    OPENCLAW_CONFIG_PATH: join(roomHome, '.openclaw', 'openclaw.json'),
    ORBIT_CONFIG: join(roomHome, '.config', 'orbit', 'config.json'),
    ORBIT_AGENT_ENV_FILE: join(roomHome, '.hermes', '.env'),
    ORBIT_CLEAN_ROOM: '1',
    ORBIT_CLEAN_ROOM_ROOT: rootPath,
    TMPDIR: join(rootPath, 'tmp'),
  });
  if (identity) out.ORBIT_TEST_ACCOUNT = identity;
  return Object.assign(out, overrides);
}

/**
 * Adapter-side guard: decide whether this invocation is a clean-room-like run
 * and, if so, refuse before the agent binary is spawned.
 */
export function adapterIsolationViolations(env = process.env, {
  cwd = process.cwd(),
  home = realHome(),
  operatorIdentities = [],
  allowProductionEndpoint = env.ORBIT_CLEAN_ROOM_ALLOW_PRODUCTION === '1',
} = {}) {
  const declared = env.ORBIT_CLEAN_ROOM === '1' || Boolean(env.ORBIT_CLEAN_ROOM_ROOT);
  const replacedHome = Boolean(env.HOME) && normalizePath(env.HOME) !== normalizePath(home);
  if (!declared && !replacedHome) return [];
  if (!declared) {
    return [{
      check: 'clean-room-declaration',
      path: normalizePath(env.HOME),
      reason: `HOME is not the operator's home (${normalizePath(home)}) but the run does not declare ORBIT_CLEAN_ROOM_ROOT; isolated state cannot be proven`,
    }];
  }
  const root = env.ORBIT_CLEAN_ROOM_ROOT || '';
  const rootPath = normalizePath(root);
  // The adapter sees the child's environment, not the operator's shell. Carry over
  // only the runtime paths that point outside the room; credential comparison is
  // the harness's job (bin/orbit-clean-room.mjs), where parent and child differ.
  const inherited = {};
  for (const key of ['HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH',
    'OPENCLAW_CONFIG', 'ORBIT_CONFIG', 'ORBIT_CONFIG_PATH', 'ORBIT_BRIDGE_ENV']) {
    if (env[key] && !(rootPath && isWithin(env[key], rootPath))) inherited[key] = env[key];
  }
  return preflight(env, {
    root,
    cwd,
    home,
    inheritedEnv: inherited,
    operatorIdentities,
    allowProductionEndpoint,
  }).violations;
}
