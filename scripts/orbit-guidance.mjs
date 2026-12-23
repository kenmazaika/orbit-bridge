#!/usr/bin/env node
// Orbit agent guidance: version, install marker, and the update path.
//
// The `orbit` skill (skills/orbit/) is the single canonical source of Orbit's agent
// guidance — where output goes, default execution, grouping, the delivery contract. This
// module is how an installed copy stays current without a distribution system:
//
//   * the shipped package carries `version` in its SKILL.md front matter;
//   * onboarding writes an install marker (`.orbit-skill.json` in the agent's skills root)
//     recording the version and canonical content hash of the copy it installed;
//   * `upgrade.sh` (and `--guidance`) compares the installed hash with the shipped one and
//     replaces an unmodified copy; a locally edited copy is kept and reported;
//   * skills/orbit-versions.json lists the hashes of previously shipped copies, so an
//     install that predates the marker is still recognised as unmodified.
//
// The marker sits in the skills root, next to the skill directory, never inside it: the
// canonical package hash covers every file in the directory (native-schedule.mjs
// skillContentHash), so a marker inside would change the identity of the package it
// describes.
//
// Usage:
//   node scripts/orbit-guidance.mjs status  [--json]
//   node scripts/orbit-guidance.mjs refresh [--guidance] [--yes]
//   node scripts/orbit-guidance.mjs mark
//   node scripts/orbit-guidance.mjs pointer
//
// Exit codes: 0 ok, 2 usage error.
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillContentHash } from '../lib/native-schedule.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SHIPPED_DIR = join(HERE, '..', 'skills', 'orbit');
export const VERSIONS_FILE = join(HERE, '..', 'skills', 'orbit-versions.json');
export const MARKER_FILE = '.orbit-skill.json';
export const SKILL_NAME = 'orbit';
export const POINTER_START = '<!-- orbit-pointer:start -->';
export const POINTER_END = '<!-- orbit-pointer:end -->';

/** The always-on pointer an agent's own instruction file gets. Four lines, and the skill
 *  index already surfaces the skill; this is only so an agent that reads its instruction
 *  file first knows the guide exists. */
export const POINTER_BLOCK = [
  POINTER_START,
  '## Orbit',
  'Before delivering anything to Orbit (Files, Inbox, Work, Artifacts, Feed, or a sprint completion), load the `orbit` skill: it is the single source for routing, default execution, grouping and the delivery contract.',
  POINTER_END,
].join('\n');

/** The declared package version of a skill directory, or null. */
export function readSkillVersion(dir) {
  try {
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    const top = (text.match(/^\s*version:\s*["']?([0-9]+\.[0-9]+\.[0-9]+[^"'\s]*)["']?\s*$/m) || [])[1];
    if (top) return top;
    return (text.match(/^\s{2,}version:\s*["']?([0-9]+\.[0-9]+\.[0-9]+[^"'\s]*)["']?\s*$/m) || [])[1] || null;
  } catch {
    return null;
  }
}

function safeHash(dir) {
  try {
    return skillContentHash(dir);
  } catch {
    return null;
  }
}

/** The guidance package this checkout ships. */
export function shipped(shippedDir = SHIPPED_DIR) {
  return {
    dir: shippedDir,
    name: SKILL_NAME,
    version: readSkillVersion(shippedDir),
    contentHash: safeHash(shippedDir),
  };
}

/** Content hashes of previously shipped copies (unmodified older installs). */
export function previousHashes(versionsFile = VERSIONS_FILE) {
  try {
    const j = JSON.parse(readFileSync(versionsFile, 'utf8'));
    return (Array.isArray(j.previous) ? j.previous : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.contentHash))
      .filter((h) => typeof h === 'string' && h.startsWith('sha256:'));
  } catch {
    return [];
  }
}

/**
 * Skills roots that may hold an installed copy of the guide.
 *
 * Mirrors the installer's roots (orbit-bridge README §Skills): the agent's own skills
 * directory. A named Hermes profile (`ORBIT_HERMES_PROFILE`, or HERMES_HOME pointing at
 * the profile) is an install in its own right, so it is its own root.
 */
export function guidanceRoots(env = process.env, home = homedir()) {
  const dirs = [];
  const hermesHome = env.HERMES_HOME
    || (env.ORBIT_HERMES_PROFILE
      ? join(home, '.hermes', 'profiles', env.ORBIT_HERMES_PROFILE)
      : join(home, '.hermes'));
  dirs.push(join(hermesHome, 'skills'));
  const openclawState = env.OPENCLAW_STATE_DIR || join(home, '.openclaw');
  const openclawWorkspace = env.OPENCLAW_WORKSPACE || join(openclawState, 'workspace');
  dirs.push(join(openclawWorkspace, 'skills'));
  dirs.push(join(home, '.openclaw', 'workspace', 'skills'));
  for (const extra of String(env.ORBIT_SKILL_DIRS || '').split(':')) {
    if (extra.trim()) dirs.push(resolve(extra.trim()));
  }
  return [...new Set(dirs)];
}

/** The install marker for one skills root, or null. */
export function readMarker(root, markerFile = MARKER_FILE) {
  try {
    const j = JSON.parse(readFileSync(join(root, markerFile), 'utf8'));
    if (!j || typeof j !== 'object' || typeof j.contentHash !== 'string') return null;
    return j;
  } catch {
    return null;
  }
}

/** Write the install marker for the `orbit` copy found in `root`. */
export function writeMarker(root, { version = null, contentHash, skill = SKILL_NAME }, markerFile = MARKER_FILE) {
  mkdirSync(root, { recursive: true });
  const body = { skill, version, contentHash, updatedAt: new Date().toISOString() };
  writeFileSync(join(root, markerFile), `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

function skillDirIn(root) {
  const direct = join(root, SKILL_NAME);
  if (existsSync(join(direct, 'SKILL.md'))) return direct;
  return null;
}

/**
 * What is installed in each root, and what a refresh would do with it.
 *
 * state:
 *   absent   no orbit skill in this root
 *   current  the installed copy is the shipped one (marker refreshed if stale)
 *   refresh  unmodified older copy (hash recorded by a marker or by orbit-versions.json)
 *   edited   the installed bytes match no shipped release — a local edit, kept
 */
export function plan({ env = process.env, home = homedir(), shippedDir = SHIPPED_DIR, versionsFile = VERSIONS_FILE } = {}) {
  const target = shipped(shippedDir);
  const previous = previousHashes(versionsFile);
  const entries = [];
  for (const root of guidanceRoots(env, home)) {
    const dir = skillDirIn(root);
    if (!dir) {
      entries.push({ root, dir: null, state: 'absent' });
      continue;
    }
    const contentHash = safeHash(dir);
    const version = readSkillVersion(dir);
    const marker = readMarker(root);
    let state;
    if (contentHash && contentHash === target.contentHash) state = 'current';
    else if (contentHash && marker && marker.contentHash === contentHash) state = 'refresh';
    else if (contentHash && previous.includes(contentHash)) state = 'refresh';
    else state = 'edited';
    entries.push({
      root, dir, state, version, contentHash, marker,
      markerCurrent: marker ? marker.contentHash === contentHash : false,
    });
  }
  return { shipped: target, entries };
}

function replaceDir(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    if (statSync(src).isDirectory()) replaceDir(src, dest);
    else copyFileSync(src, dest);
  }
}

/** Read one line from the terminal without waiting for EOF. Default is No. */
function askYes(question) {
  process.stdout.write(`${question} [y/N] `);
  try {
    const buf = Buffer.alloc(1);
    let line = '';
    for (;;) {
      const n = readSync(0, buf, 0, 1, null);
      if (n <= 0) break;
      const ch = buf.toString('utf8');
      if (ch === '\n') break;
      line += ch;
    }
    const a = line.trim().toLowerCase();
    return a === 'y' || a === 'yes';
  } catch {
    return false;
  }
}

function fileList(dir) {
  const out = [];
  const walk = (d, base) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full, base);
      else out.push(full.slice(base.length + 1).split('\\').join('/'));
    }
  };
  if (existsSync(dir)) walk(dir, dir);
  return out;
}

const short = (h) => (typeof h === 'string' ? h.slice(7, 19) : 'unknown');
/** The installed version to report: what the marker recorded, else what the file says. */
const versionOf = (entry) => entry.marker?.version || entry.version || 'unversioned';

/** One line per installed copy: the status the upgrade path and humans read. */
export function describe(entry, shippedInfo) {
  const label = `${entry.root}${entry.dir ? '' : ' (no orbit skill)'}`;
  switch (entry.state) {
    case 'absent': return `${label}: nothing installed`;
    case 'current': return `${label}: current (v${shippedInfo.version}, ${short(shippedInfo.contentHash)})`;
    case 'refresh': return `${label}: v${versionOf(entry)} (${short(entry.contentHash)}) -> v${shippedInfo.version}; unmodified, refreshable`;
    default: return `${label}: local edits kept (v${versionOf(entry)}, ${short(entry.contentHash)}); v${shippedInfo.version} available`;
  }
}

/**
 * Refresh unmodified copies; keep edited ones. `yes` replaces an edited copy too (that is
 * the explicit `--guidance --yes` path), and `interactive` asks before doing so.
 */
export function apply(current, { yes = false, interactive = false, summary = false, confirm = null, shippedDir = SHIPPED_DIR } = {}) {
  const target = current.shipped;
  const results = [];
  for (const entry of current.entries) {
    if (entry.state === 'absent') {
      results.push({ ...entry, action: 'absent', message: describe(entry, target) });
      continue;
    }
    if (entry.state === 'current') {
      if (!entry.markerCurrent) writeMarker(entry.root, { version: target.version, contentHash: target.contentHash });
      results.push({ ...entry, action: 'none', message: describe(entry, target) });
      continue;
    }
    if (entry.state === 'refresh') {
      replaceDir(shippedDir, entry.dir);
      writeMarker(entry.root, { version: target.version, contentHash: target.contentHash });
      results.push({
        ...entry,
        action: 'refreshed',
        message: `guidance updated v${versionOf(entry)} -> v${target.version} at ${entry.root}`,
      });
      continue;
    }
    // edited: never replaced unless asked for explicitly
    let replace = yes;
    if (summary || interactive) {
      const oldFiles = new Set(fileList(entry.dir));
      const newFiles = new Set(fileList(shippedDir));
      const added = [...newFiles].filter((f) => !oldFiles.has(f));
      const missing = [...oldFiles].filter((f) => !newFiles.has(f));
      const changed = [...newFiles].filter((f) => oldFiles.has(f)
        && readFileSync(join(entry.dir, f)).compare(readFileSync(join(shippedDir, f))) !== 0);
      const diffLine = [
        `installed v${versionOf(entry)} (${short(entry.contentHash)}) is a local edit of the Orbit guidance;`,
        `shipped v${target.version} (${short(target.contentHash)}): ${changed.length} changed, ${added.length} added, ${missing.length} removed file(s).`,
      ];
      console.log(diffLine.join(' '));
      if (changed.length || added.length || missing.length) {
        console.log(`  changed: ${changed.join(', ') || 'none'}`);
        if (added.length) console.log(`  added:   ${added.join(', ')}`);
        if (missing.length) console.log(`  removed: ${missing.join(', ')}`);
      }
    }
    if (!replace && interactive) {
      const ask = confirm || askYes;
      replace = Boolean(ask('Replace your edited copy with the shipped version? (your edits are lost)'));
    }
    if (replace) {
      replaceDir(shippedDir, entry.dir);
      writeMarker(entry.root, { version: target.version, contentHash: target.contentHash });
      results.push({
        ...entry,
        action: 'replaced',
        message: `guidance replaced with v${target.version} at ${entry.root} (local edits discarded)`,
      });
    } else {
      results.push({
        ...entry,
        action: 'kept',
        message: `guidance kept (v${target.version} available: run ./upgrade.sh --guidance to review) at ${entry.root}`,
      });
    }
  }
  return results;
}

/** Instruction files that belong to the agent this install targets (only if they exist). */
export function instructionFiles(env = process.env, home = homedir()) {
  const hermesHome = env.HERMES_HOME
    || (env.ORBIT_HERMES_PROFILE
      ? join(home, '.hermes', 'profiles', env.ORBIT_HERMES_PROFILE)
      : join(home, '.hermes'));
  const openclawState = env.OPENCLAW_STATE_DIR || join(home, '.openclaw');
  const openclawWorkspace = env.OPENCLAW_WORKSPACE || join(openclawState, 'workspace');
  return [
    join(hermesHome, '.hermes.md'),
    join(hermesHome, 'AGENTS.md'),
    join(openclawWorkspace, 'AGENTS.md'),
  ];
}

/**
 * Add the one-pointer block to each existing instruction file. Never creates a file and
 * never touches SOUL.md: an instruction file the person has not written is not ours to
 * start. An existing block with the same markers is replaced, so re-running is idempotent.
 */
export function installPointer({ env = process.env, home = homedir() } = {}) {
  const out = [];
  for (const file of instructionFiles(env, home)) {
    if (!existsSync(file)) continue;
    const before = readFileSync(file, 'utf8');
    let after;
    const start = before.indexOf(POINTER_START);
    const end = before.indexOf(POINTER_END);
    if (start !== -1 && end > start) {
      after = before.slice(0, start) + POINTER_BLOCK + before.slice(end + POINTER_END.length);
    } else {
      after = `${before.replace(/\s*$/, '')}\n\n${POINTER_BLOCK}\n`;
    }
    if (after === before) {
      out.push({ file, action: 'unchanged' });
      continue;
    }
    writeFileSync(file, after);
    out.push({ file, action: start === -1 ? 'added' : 'updated' });
  }
  return out;
}

export function statusText({ env = process.env, home = homedir(), shippedDir = SHIPPED_DIR, versionsFile = VERSIONS_FILE } = {}) {
  const current = plan({ env, home, shippedDir, versionsFile });
  const installed = current.entries.filter((e) => e.dir);
  const lines = installed.map((e) => `  ${describe(e, current.shipped)}`);
  if (!installed.length) {
    lines.push(`  no installed orbit skill found (shipped v${current.shipped.version}, ${short(current.shipped.contentHash)})`);
  }
  return lines;
}

/** Record what is on disk right now (used after onboarding copies the skill). */
export function mark({ env = process.env, home = homedir(), shippedDir = SHIPPED_DIR } = {}) {
  const target = shipped(shippedDir);
  const out = [];
  for (const root of guidanceRoots(env, home)) {
    const dir = skillDirIn(root);
    if (!dir) continue;
    const contentHash = safeHash(dir);
    if (!contentHash) continue;
    const version = contentHash === target.contentHash ? target.version : readSkillVersion(dir);
    out.push({ root, dir, ...writeMarker(root, { version, contentHash }) });
  }
  return out;
}

function main(argv) {
  const cmd = argv[2] || 'status';
  const flags = new Set(argv.slice(3));
  if (flags.has('-h') || cmd === '--help' || cmd === '-h') {
    console.log('usage: node scripts/orbit-guidance.mjs status [--json] | refresh [--guidance] [--yes] | mark | pointer');
    return 0;
  }
  if (cmd === 'status') {
    const current = plan();
    if (flags.has('--json')) {
      console.log(JSON.stringify({
        shipped: { version: current.shipped.version, contentHash: current.shipped.contentHash },
        installed: current.entries.filter((e) => e.dir).map((e) => ({
          root: e.root, state: e.state, version: e.version, contentHash: e.contentHash,
        })),
      }, null, 2));
    } else {
      for (const line of statusText()) console.log(line);
    }
    return 0;
  }
  if (cmd === 'pointer') {
    const done = installPointer();
    for (const r of done) console.log(`orbit pointer: ${r.action} ${r.file}`);
    if (!done.length) console.log('orbit pointer: no instruction file found (the skill index is the pointer)');
    return 0;
  }
  if (cmd === 'mark') {
    const written = mark();
    for (const w of written) console.log(`guidance marker: ${w.root} (${w.skill} ${w.version || 'unversioned'})`);
    if (!written.length) console.log('guidance marker: no installed orbit skill found');
    return 0;
  }
  if (cmd === 'refresh') {
    const current = plan();
    const results = apply(current, {
      yes: flags.has('--yes'),
      summary: flags.has('--guidance'),
      interactive: flags.has('--guidance') && !flags.has('--yes') && process.stdin.isTTY === true,
    });
    for (const r of results) {
      if (r.action === 'absent') continue;
      console.log(r.message);
    }
    const pending = results.filter((r) => r.action === 'kept').length;
    if (pending && flags.has('--guidance') && process.stdin.isTTY !== true && !flags.has('--yes')) {
      console.log('non-interactive shell: edited copies were kept; re-run with --yes in a terminal to replace them');
    }
    return 0;
  }
  console.error(`unknown command: ${cmd} (status | refresh | mark | pointer)`);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv);
}
