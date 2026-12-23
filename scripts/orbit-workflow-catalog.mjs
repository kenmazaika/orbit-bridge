#!/usr/bin/env node
// Orbit workflow catalog — discover the skills on this machine that opt into Orbit
// workflows, so the workspace's workflow picker shows what the agent can actually do.
//
// Contract (SKILL.md front matter):
//
//   ---
//   name: research-brief
//   description: ...
//   version: 1.2.0            # optional; the package version
//   metadata:
//     orbit:
//       workflow: explore        # explore | artifact
//       result: other            # artifact only: review | revision | asset | publication | other
//       label: Research Brief    # optional; falls back to a title-cased name
//       version: 1.2.0           # fallback when `version:` is absent
//   ---
//
// Each entry also carries `contentHash`, the canonical CONTRACTS.md §6.4 hash of the package
// directory (the same value the installer verified). The distribution contract treats it as the
// authoritative identity of an installed workflow: without it Orbit can only ever answer
// "unknown" to "is the workflow on this machine current?".
//
// Skills without `metadata.orbit.workflow` are ignored; invalid values are reported as
// skipped, never silently promoted. The installed skill metadata is the source of truth:
// Orbit stores only a synchronized presentation copy.
//
// Usage:
//   node scripts/orbit-workflow-catalog.mjs                # human summary
//   node scripts/orbit-workflow-catalog.mjs --json         # catalog JSON
//   node scripts/orbit-workflow-catalog.mjs --dir <path>   # extra skill root

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, resolve } from 'node:path';
// The canonical CONTRACTS.md §6.4 package hash. The distribution contract (DISTRIBUTION.md
// §11) says a catalog entry must carry the hash it was synced at, and a null hash means
// *unknown*, never *current* — so this is imported rather than re-derived: a second
// implementation of "the canonical hash" would be a second thing to keep in sync.
import { skillContentHash } from '../lib/native-schedule.mjs';

export const WORKFLOW_TYPES = ['explore', 'artifact'];
export const RESULT_KINDS = ['review', 'revision', 'asset', 'publication', 'other'];
// The sync endpoint rejects the *whole* catalog on an unparseable version or hash, so the
// scan must only ever emit values that pass its validation: a malformed declaration is
// reported as unknown (null), not forwarded as a 400 that would blank the picker.
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Skill roots for the agent this bridge drives.
 *
 * Both agent families keep workspace skills in a per-agent directory, and a user may
 * relocate either one, so the roots follow the same environment the installer follows.
 * A Hermes user must never need an OpenClaw install to see their own workflows.
 */
export function defaultDirs(env = process.env, home = homedir()) {
  const openclawHome = env.OPENCLAW_STATE_DIR || join(home, '.openclaw');
  const openclawWorkspace = env.OPENCLAW_WORKSPACE || join(openclawHome, 'workspace');
  const hermesHome = env.HERMES_HOME || join(home, '.hermes');
  const dirs = [
    join(openclawWorkspace, 'skills'),
    // An agent's own exec shell is not the install: OpenClaw's exec tool exports
    // OPENCLAW_STATE_DIR pointing at a throwaway per-call directory, so a check run there
    // computed a skills root that never exists and reported an empty catalog for a machine
    // that has three skills installed. The default home stays in the list as a fallback;
    // for the installed service it is the same path and dedupes away, so precedence is
    // unchanged and skills found twice are deduped by name.
    join(home, '.openclaw', 'workspace', 'skills'),
    join(hermesHome, 'skills'),
  ];
  for (const extra of String(env.ORBIT_SKILL_DIRS || '').split(':')) {
    if (extra.trim()) dirs.push(resolve(extra.trim()));
  }
  return [...new Set(dirs)];
}

/** Parse the YAML subset used by SKILL.md front matter (maps, strings, lists). */
export function parseFrontMatter(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/);
  const root = {};
  const stack = [{ indent: -1, node: root }];

  const unquote = (v) => {
    let s = v.trim();
    if (!s) return '';
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      s = s.slice(1, -1);
      if (v.trim().startsWith('"')) s = s.replace(/\\"/g, '"');
    }
    return s;
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, key, rest] = kv;

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].node;

    if (rest.trim() === '') {
      const child = {};
      parent[key] = child;
      stack.push({ indent, node: child });
      continue;
    }
    if (rest.trim().startsWith('[') && rest.trim().endsWith(']')) {
      parent[key] = rest
        .trim()
        .slice(1, -1)
        .split(',')
        .map((s) => unquote(s))
        .filter(Boolean);
      continue;
    }
    parent[key] = unquote(rest);
  }
  return root;
}

/** Title-case a skill name for use as a display label. */
export function fallbackLabel(skill) {
  return String(skill)
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** The declared package version, or null when a skill declares nothing usable.
 *
 *  `version:` at the top level is the skill-package version a user reads; `metadata.orbit.version`
 *  is the workflow's own. They are normally identical, and the top-level one wins when they are
 *  both present. A value the sync endpoint would reject is dropped here rather than sent: one
 *  malformed SKILL.md must not turn the machine's whole catalog into a 400. */
export function readSkillVersion(fm) {
  const declared = String(fm?.version ?? fm?.metadata?.orbit?.version ?? '').trim();
  return SEMVER_RE.test(declared) ? declared : null;
}

/** The canonical §6.4 hash of the installed package, or null when it cannot be computed.
 *
 *  Null is the contract's word for *unknown* — the honest answer for an unreadable package — and
 *  it is still a valid catalog entry, so a permission error on one file never blanks the picker. */
export function readSkillContentHash(skillDir) {
  try {
    const hash = skillContentHash(skillDir);
    return CONTENT_HASH_RE.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/** Read one SKILL.md and return its Orbit workflow descriptor, or a skip reason. */
export function readSkillWorkflow(skillDir) {
  const file = join(skillDir, 'SKILL.md');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { ok: false, reason: 'no_skill_md', dir: skillDir };
  }
  const fm = parseFrontMatter(text);
  const name = String(fm.name || basename(skillDir)).trim();
  const description = String(fm.description || '').trim();
  const orbit = fm?.metadata?.orbit;
  if (!orbit || typeof orbit !== 'object') return { ok: false, reason: 'no_orbit_metadata', name, dir: skillDir };
  // A guidance skill (the canonical `orbit` skill) declares itself in metadata.orbit but is
  // not a workflow: it has no picker entry and must not be reported as a skipped workflow.
  if (String(orbit.guidance) === 'true') {
    return {
      ok: false,
      reason: 'guidance',
      name,
      dir: skillDir,
      version: readSkillVersion(fm),
      contentHash: readSkillContentHash(skillDir),
      path: file,
    };
  }

  const workflow = String(orbit.workflow || '').trim().toLowerCase();
  if (!workflow) return { ok: false, reason: 'no_workflow', name, dir: skillDir };
  if (!WORKFLOW_TYPES.includes(workflow)) {
    return { ok: false, reason: `invalid_workflow:${workflow}`, name, dir: skillDir };
  }
  const label = String(orbit.label || '').trim() || fallbackLabel(name);
  const result = String(orbit.result || '').trim().toLowerCase();
  if (result && !RESULT_KINDS.includes(result)) {
    return { ok: false, reason: `invalid_result:${result}`, name, dir: skillDir };
  }
  return {
    ok: true,
    skill: name,
    label: label.slice(0, 120),
    description: description.slice(0, 400),
    workflow,
    resultKind: result || 'other',
    // Identity of the bytes on this machine, not of the name: Orbit compares it against the
    // published package to say whether the installed workflow is current (WF-1 §6.4).
    version: readSkillVersion(fm),
    contentHash: readSkillContentHash(skillDir),
    path: file,
  };
}

/**
 * Scan one or more skill roots. De-duplicates by skill name (first root wins).
 *
 * `roots` reports which roots were actually readable: an empty catalog because no
 * root exists is different from an empty catalog because a root could not be read,
 * and only the first is safe to publish as "this workspace has no workflows".
 */
export function discoverWorkflows(dirs = defaultDirs()) {
  const seen = new Set();
  const workflows = [];
  const guidance = [];
  const skipped = [];
  const roots = [];

  for (const root of dirs) {
    let entries;
    try {
      entries = readdirSync(root);
      roots.push({ path: root, ok: true, entries: entries.length });
    } catch {
      roots.push({ path: root, ok: false, entries: 0 });
      continue;
    }
    for (const entry of entries.sort()) {
      const dir = join(root, entry);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const r = readSkillWorkflow(dir);
      if (!r.ok) {
        if (r.reason === 'guidance') {
          // Installed agent guidance, reported with its version and hash so a caller can
          // say whether this machine's copy matches what the checkout ships.
          guidance.push({
            skill: r.name || entry,
            version: r.version || null,
            contentHash: r.contentHash || null,
            path: r.path,
          });
        } else if (r.reason.startsWith('invalid_') || r.reason === 'no_workflow') {
          skipped.push({ dir: r.dir, skill: r.name || entry, reason: r.reason });
        }
        continue;
      }
      if (seen.has(r.skill)) continue;
      seen.add(r.skill);
      workflows.push({
        skill: r.skill,
        label: r.label,
        description: r.description,
        workflow: r.workflow,
        resultKind: r.resultKind,
        // Carried, not recomputed, so the synced copy is the same identity the installer verified.
        version: r.version,
        contentHash: r.contentHash,
        path: r.path,
      });
    }
  }

  workflows.sort((a, b) => a.label.localeCompare(b.label));
  guidance.sort((a, b) => a.skill.localeCompare(b.skill));
  return { workflows, guidance, skipped, roots };
}

function parseArgs(argv) {
  const out = { dirs: [], json: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--dir') out.dirs.push(argv[++i]);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv);
  const catalog = discoverWorkflows(args.dirs.length ? args.dirs : defaultDirs());
  if (args.json) {
    console.log(JSON.stringify(catalog, null, 2));
  } else {
    console.log(`Orbit workflows: ${catalog.workflows.length}`);
    for (const w of catalog.workflows) {
      console.log(`  ${w.workflow.padEnd(8)} ${String(w.resultKind).padEnd(11)} ${w.skill.padEnd(22)} ${w.label}`);
    }
    for (const g of catalog.guidance) {
      console.log(`Orbit guidance: ${g.skill} v${g.version || 'unversioned'} (${g.contentHash || 'unknown hash'})`);
    }
    const missing = catalog.roots.filter((r) => !r.ok).map((r) => r.path);
    if (missing.length) console.log(`Not found (fine if this agent has none): ${missing.join(', ')}`);
    if (catalog.skipped.length) {
      console.log(`Skipped (declared but invalid): ${catalog.skipped.length}`);
      for (const s of catalog.skipped) console.log(`  ${s.skill}: ${s.reason}`);
    }
  }
}
