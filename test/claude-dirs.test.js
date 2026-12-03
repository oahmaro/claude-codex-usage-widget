import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeProfileDirs, claudeProjectDirs, resolveClaudeProjectDirs,
} from '../widget/lib/claude-dirs.mjs';

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'claude-dirs-'));
  try { return fn(home); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test('the default transcript root is always returned, present or not', () => {
  withHome((home) => {
    assert.deepEqual(claudeProjectDirs({ home, env: {} }), [join(home, '.claude', 'projects')]);
  });
});

test('per-profile config dirs contribute their own transcript roots', () => {
  withHome((home) => {
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude-multi-direnv', 'personal', 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude-multi-direnv', 'mavens', 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude-work', 'projects'), { recursive: true });
    // A .claude-* dir without transcripts (the widget's own cache) is skipped.
    mkdirSync(join(home, '.claude-codex-usage'), { recursive: true });

    const dirs = claudeProjectDirs({ home, env: {} });
    assert.equal(dirs[0], join(home, '.claude', 'projects'));
    assert.deepEqual(new Set(dirs), new Set([
      join(home, '.claude', 'projects'),
      join(home, '.claude-multi-direnv', 'personal', 'projects'),
      join(home, '.claude-multi-direnv', 'mavens', 'projects'),
      join(home, '.claude-work', 'projects'),
    ]));
  });
});

test('CLAUDE_CONFIG_DIR entries are honoured and never duplicated', () => {
  withHome((home) => {
    const configDir = join(home, 'elsewhere');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });

    const env = { CLAUDE_CONFIG_DIR: `${configDir},${join(home, '.claude')}: ` };
    assert.deepEqual(claudeProjectDirs({ home, env }), [
      join(home, '.claude', 'projects'),
      join(configDir, 'projects'),
    ]);
  });
});

test('symlinked config dirs are skipped rather than followed', () => {
  withHome((home) => {
    const outside = mkdtempSync(join(tmpdir(), 'claude-dirs-outside-'));
    try {
      mkdirSync(join(outside, 'projects'), { recursive: true });
      symlinkSync(outside, join(home, '.claude-linked'));
      assert.deepEqual(claudeProjectDirs({ home, env: {} }), [join(home, '.claude', 'projects')]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('an unreadable home directory still yields the default root', () => {
  withHome((home) => {
    const dirs = claudeProjectDirs({
      home,
      env: {},
      readdirSyncImpl: () => { throw new Error('EACCES'); },
    });
    assert.deepEqual(dirs, [join(home, '.claude', 'projects')]);
  });
});

test('explicit directory options win over discovery', () => {
  assert.deepEqual(resolveClaudeProjectDirs({ projectsDir: '/tmp/one' }), ['/tmp/one']);
  assert.deepEqual(
    resolveClaudeProjectDirs({ projectsDirs: ['/tmp/one', '/tmp/two'], projectsDir: '/tmp/three' }),
    ['/tmp/one', '/tmp/two'],
  );
  withHome((home) => {
    assert.deepEqual(resolveClaudeProjectDirs({ home, env: {}, projectsDirs: [] }), [
      join(home, '.claude', 'projects'),
    ]);
  });
});

test('profile folders are every Claude Code config folder except the default one', () => {
  withHome((home) => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, '.claude-multi-direnv', 'personal'), { recursive: true });
    mkdirSync(join(home, '.claude-work'), { recursive: true });
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere);

    const dirs = claudeProfileDirs({
      home, env: { CLAUDE_CONFIG_DIR: `${elsewhere}/,${join(home, '.claude')}` },
    });
    assert.equal(dirs[0], elsewhere);
    assert.deepEqual(new Set(dirs), new Set([
      elsewhere,
      join(home, '.claude-multi-direnv'),
      join(home, '.claude-multi-direnv', 'personal'),
      join(home, '.claude-work'),
    ]));
  });
});
