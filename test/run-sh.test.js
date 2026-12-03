import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../widget/run.sh', import.meta.url));

function fakeNode(path, name) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nprintf 'node:%s\\narg:%s\\npath:%s\\n' '${name}' "$1" "$PATH"\n`);
  chmodSync(path, 0o755);
}

function run(env) {
  return spawnSync('/bin/bash', [script], {
    encoding: 'utf8',
    env: { ...env, PATH: '/usr/bin:/bin' },
  });
}

test('run.sh uses a Node on the install path ahead of nvm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-run-path-'));
  try {
    fakeNode(join(dir, 'local', 'bin', 'node'), 'local');
    fakeNode(join(dir, 'nvm', 'v22.14.0', 'bin', 'node'), 'nvm');
    const result = run({
      HOME: dir,
      CCU_NODE_BIN_DIRS: join(dir, 'local', 'bin'),
      CCU_NVM_NODE_ROOT: join(dir, 'nvm'),
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^node:local\n/);
    assert.match(result.stdout, /fetch\.mjs\n/);
    assert.match(result.stdout, new RegExp(join(dir, 'local', 'bin')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run.sh uses the newest nvm Node when none is installed on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-run-nvm-'));
  try {
    fakeNode(join(dir, 'nvm', 'v22.9.0', 'bin', 'node'), 'v22.9.0');
    fakeNode(join(dir, 'nvm', 'v22.14.0', 'bin', 'node'), 'v22.14.0');
    fakeNode(join(dir, 'nvm', 'v20.11.0', 'bin', 'node'), 'v20.11.0');
    const result = run({
      HOME: dir,
      CCU_NODE_BIN_DIRS: join(dir, 'empty-bin'),
      CCU_NVM_NODE_ROOT: join(dir, 'nvm'),
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^node:v22\.14\.0\n/);
    assert.match(result.stdout, new RegExp(join(dir, 'nvm', 'v22.14.0', 'bin')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run.sh prints widget JSON when Node is not installed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-run-missing-'));
  try {
    const result = run({
      HOME: dir,
      CCU_NODE_BIN_DIRS: join(dir, 'empty-bin'),
      CCU_NVM_NODE_ROOT: join(dir, 'no-nvm'),
    });
    assert.equal(result.status, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(typeof payload.generated_at, 'number');
    assert.equal(payload.claude.error, 'node runtime missing');
    assert.equal(payload.codex.error, 'node runtime missing');
    assert.deepEqual(payload.claude.bars, []);
    assert.deepEqual(payload.codex.bars, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
