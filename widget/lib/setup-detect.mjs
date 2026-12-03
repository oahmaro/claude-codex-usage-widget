import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeProfileDirs } from './claude-dirs.mjs';

function commandOnPath(name, pathText, exists) {
  return String(pathText || '')
    .split(':')
    .some((dir) => dir !== '' && exists(join(dir, name)));
}

// Which of Claude Code and Codex this Mac has ever had set up. The card drops a
// service that isn't, rather than showing an error about a tool nobody uses.
// Codex also counts when only its home folder exists, because run.sh may not put
// a codex installed under nvm on PATH.
export function detectSetUp(options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const codex = commandOnPath('codex', env.PATH, exists)
    || exists(env.CODEX_HOME || join(home, '.codex'));
  const claude = exists(join(home, '.claude'))
    || exists(join(home, '.claude.json'))
    || claudeProfileDirs({ home, env }).length > 0;
  return { claude, codex };
}
