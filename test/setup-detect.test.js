import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectSetUp } from '../widget/lib/setup-detect.mjs';

// A fresh home and an empty bin folder for PATH, removed afterwards.
function withHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'setup-detect-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  try { return fn({ root, home, bin }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test('Codex counts as set up when the codex command is on PATH', () => {
  withHome(({ home, bin }) => {
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\n');
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).codex, true);
  });
});

test('Codex counts as set up when only its home folder exists', () => {
  withHome(({ home, bin }) => {
    mkdirSync(join(home, '.codex'));
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).codex, true);
  });
});

test('CODEX_HOME is used instead of ~/.codex when set', () => {
  withHome(({ root, home, bin }) => {
    const codexHome = join(root, 'elsewhere');
    mkdirSync(codexHome);
    assert.equal(detectSetUp({ home, env: { PATH: bin, CODEX_HOME: codexHome } }).codex, true);
  });
});

test('Codex is not set up with neither the command nor a home folder', () => {
  withHome(({ home, bin }) => {
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).codex, false);
  });
});

test('Claude counts as set up with ~/.claude, ~/.claude.json, or a ~/.claude-* profile', () => {
  withHome(({ home, bin }) => {
    mkdirSync(join(home, '.claude'));
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).claude, true);
  });
  withHome(({ home, bin }) => {
    writeFileSync(join(home, '.claude.json'), '{}');
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).claude, true);
  });
  withHome(({ home, bin }) => {
    mkdirSync(join(home, '.claude-work', 'projects'), { recursive: true });
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).claude, true);
  });
});

test('Claude counts as set up when CLAUDE_CONFIG_DIR points at an existing folder', () => {
  withHome(({ root, home, bin }) => {
    const config = join(root, 'claude-config');
    mkdirSync(config);
    assert.equal(detectSetUp({ home, env: { PATH: bin, CLAUDE_CONFIG_DIR: config } }).claude, true);
  });
});

test('Claude is not set up on a fresh home', () => {
  withHome(({ home, bin }) => {
    assert.equal(detectSetUp({ home, env: { PATH: bin } }).claude, false);
  });
});
