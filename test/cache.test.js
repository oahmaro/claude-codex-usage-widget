import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { readCache, writeCache } from '../widget/lib/cache.mjs';

const cacheModuleUrl = new URL('../widget/lib/cache.mjs', import.meta.url).href;

const transactionScript = String.raw`
import fs from 'node:fs';
const [moduleUrl, cachePath, lockPath, coordinationDir, role] = process.argv.slice(1);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
function wait(path) {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path);
    Atomics.wait(sleeper, 0, 0, 10);
  }
}
const { updateCache } = await import(moduleUrl);
fs.writeFileSync(coordinationDir + '/started-' + role, '');
if (role === 'old') {
  updateCache(cachePath, (cache) => {
    fs.writeFileSync(coordinationDir + '/old-read', '');
    wait(coordinationDir + '/release-old');
    return { ...cache, live_sessions: { generated_at: 900 } };
  }, { lockPath });
} else {
  updateCache(cachePath, (cache) => ({
    ...cache,
    remote_refresh: { attempted_at: Math.max(cache.remote_refresh?.attempted_at ?? 0, 1000) },
  }), { lockPath });
}
`;

async function waitForFile(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!statExists(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function statExists(path) {
  try { statSync(path); return true; } catch { return false; }
}

function runTransactionChild(args) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', transactionScript, ...args]);
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`transaction child exited ${code}: ${stderr}`));
    });
  });
}

test('write then read round-trips', () => {
  const p = join(tmpdir(), 'usage-widget-test', 'state.json');
  writeCache(p, { hello: 'world' });
  assert.deepEqual(readCache(p), { hello: 'world' });
  rmSync(join(tmpdir(), 'usage-widget-test'), { recursive: true, force: true });
});

test('missing file → null', () => {
  assert.equal(readCache(join(tmpdir(), 'usage-widget-nope', 'x.json')), null);
});

test('corrupt file → null', () => {
  const p = join(tmpdir(), 'usage-widget-bad.json');
  writeFileSync(p, 'not json{');
  assert.equal(readCache(p), null);
  rmSync(p, { force: true });
});

test('writeCache atomically replaces data without leaving a temporary file', () => {
  const dir = join(tmpdir(), 'usage-widget-atomic');
  const path = join(dir, 'state.json');
  mkdirSync(dir, { recursive: true });
  try {
    const operations = [];
    writeCache(path, { version: 2, payload: 'x'.repeat(10_000) }, {
      writeFileSync(target, data, options) {
        operations.push(['write', target, options]);
        writeFileSync(target, data, options);
      },
      renameSync(from, to) {
        operations.push(['rename', from, to]);
        renameSync(from, to);
      },
      rmSync(target, options) { rmSync(target, options); },
    });
    assert.equal(readCache(path).version, 2);
    assert.deepEqual(readdirSync(dir), ['state.json']);
    assert.deepEqual(operations.map(([operation]) => operation), ['write', 'rename']);
    assert.notEqual(operations[0][1], path);
    assert.deepEqual(operations[0][2], { mode: 0o600, flush: true });
    assert.equal(operations[1][2], path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cache transactions serialize a stale writer behind an acknowledged remote attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-widget-cache-transaction-'));
  const path = join(dir, 'state.json');
  const lockPath = join(dir, 'state.lock');
  const coordinationDir = join(dir, 'coord');
  mkdirSync(coordinationDir);
  writeCache(path, { remote_refresh: { attempted_at: 900 } });
  try {
    const old = runTransactionChild([
      cacheModuleUrl, path, lockPath, coordinationDir, 'old',
    ]);
    await waitForFile(join(coordinationDir, 'old-read'));
    const acknowledged = runTransactionChild([
      cacheModuleUrl, path, lockPath, coordinationDir, 'new',
    ]);
    await waitForFile(join(coordinationDir, 'started-new'));
    writeFileSync(join(coordinationDir, 'release-old'), '');
    await Promise.all([old, acknowledged]);
    assert.equal(readCache(path).remote_refresh.attempted_at, 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cache writes enforce user-only directory and file modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-widget-private-cache-'));
  const dir = join(root, 'cache');
  const path = join(dir, 'state.json');
  mkdirSync(dir, { mode: 0o777 });
  try {
    writeCache(path, { private: true });
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    writeCache(path, { private: 'still' });
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
