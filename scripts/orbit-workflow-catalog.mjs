#!/usr/bin/env node
// Orbit workflow catalog — discover the skills on this machine that opt into Orbit
// workflows, so the workspace's workflow picker shows what the agent can actually do.
//
// Contract (SKILL.md front matter):
//
//   ---
//   name: research-brief
//   description: ...
//   metadata:
//     orbit:
//       workflow: explore        # explore | artifact
//       result: other            # artifact only: review | revision | asset | publication | other
//       label: Research Brief    # optional; falls back to a title-cased name
//   ---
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

export const WORKFLOW_TYPES = ['explore', 'artifact'];
export const RESULT_KINDS = ['review', 'revision', 'asset', 'publication', 'other'];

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
        if (r.reason.startsWith('invalid_') || r.reason === 'no_workflow') {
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
        path: r.path,
      });
    }
  }

  workflows.sort((a, b) => a.label.localeCompare(b.label));
  return { workflows, skipped, roots };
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
    const missing = catalog.roots.filter((r) => !r.ok).map((r) => r.path);
    if (missing.length) console.log(`Not found (fine if this agent has none): ${missing.join(', ')}`);
    if (catalog.skipped.length) {
      console.log(`Skipped (declared but invalid): ${catalog.skipped.length}`);
      for (const s of catalog.skipped) console.log(`  ${s.skill}: ${s.reason}`);
    }
  }
}
