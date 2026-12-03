import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Claude Code keeps one transcript tree per config dir. One signed-in account in
// ~/.claude is the common case, but a per-directory config dir (a direnv profile,
// or CLAUDE_CONFIG_DIR) gets its own tree — and tokens written there would be
// invisible to a scan that only ever looks at ~/.claude/projects.
const CONFIG_DIR_PREFIX = '.claude-';
const MAX_EXTRA_ROOTS = 32;

function isDirectory(path, statSyncImpl) {
  try { return statSyncImpl(path).isDirectory(); } catch { return false; }
}

function envConfigDirs(env) {
  const raw = env?.CLAUDE_CONFIG_DIR;
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw.split(/[:,]/).map((part) => part.trim()).filter(Boolean);
}

// Both `~/.claude-<profile>` and `~/.claude-<tool>/<profile>` layouts are in use,
// so look one level down as well. Symlinked entries are skipped rather than
// followed, which keeps discovery inside the home directory.
function siblingConfigRoots(home, readdirSyncImpl) {
  let entries;
  try { entries = readdirSyncImpl(home, { withFileTypes: true }); }
  catch { return []; }
  const roots = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(CONFIG_DIR_PREFIX)) continue;
    const root = join(home, entry.name);
    roots.push(root);
    let children;
    try { children = readdirSyncImpl(root, { withFileTypes: true }); }
    catch { continue; }
    for (const child of children) {
      if (child.isDirectory()) roots.push(join(root, child.name));
    }
    if (roots.length >= MAX_EXTRA_ROOTS) break;
  }
  return roots.slice(0, MAX_EXTRA_ROOTS);
}

// Every Claude Code profile folder on this Mac other than the default ~/.claude:
// CLAUDE_CONFIG_DIR entries first, then ~/.claude-* and the folders one level
// inside those. Only folders that exist are returned, each once.
export function claudeProfileDirs(options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const readdirSyncImpl = options.readdirSyncImpl ?? readdirSync;
  const statSyncImpl = options.statSyncImpl ?? statSync;
  const seen = new Set([join(home, '.claude')]);
  const dirs = [];
  const addIfPresent = (dir) => {
    if (seen.has(dir) || !isDirectory(dir, statSyncImpl)) return;
    seen.add(dir);
    dirs.push(dir);
  };
  for (const configDir of envConfigDirs(env)) addIfPresent(resolve(configDir));
  for (const root of siblingConfigRoots(home, readdirSyncImpl)) addIfPresent(root);
  return dirs;
}

// ~/.claude/projects is always returned, present or not, so callers keep the
// existing "the transcript root could not be read" signal. Every other root is
// included only when it exists, so absent profiles cost nothing.
export function claudeProjectDirs(options = {}) {
  const home = options.home ?? homedir();
  const statSyncImpl = options.statSyncImpl ?? statSync;
  const dirs = [join(home, '.claude', 'projects')];
  for (const profile of claudeProfileDirs(options)) {
    const projects = join(profile, 'projects');
    if (isDirectory(projects, statSyncImpl)) dirs.push(projects);
  }
  return dirs;
}

export function resolveClaudeProjectDirs(options = {}) {
  if (Array.isArray(options.projectsDirs) && options.projectsDirs.length) {
    return options.projectsDirs;
  }
  if (typeof options.projectsDir === 'string') return [options.projectsDir];
  return claudeProjectDirs(options);
}
