import {
  chmodSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function toPath(path) {
  return typeof path === 'string' ? path : fileURLToPath(path);
}

function makePrivateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function readOwner(path) {
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    return typeof owner?.token === 'string'
      && Number.isInteger(owner.pid)
      && owner.pid > 0
      ? owner
      : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function sameFile(left, right) {
  try {
    const leftStat = statSync(left);
    const rightStat = statSync(right);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

// A hard link with a destination derived from the dead owner's token makes stale
// recovery conditional: all reapers converge on one tombstone, and a delayed
// reaper can never unlink a replacement with a different inode.
function recoverDeadOwner(path, owner) {
  const tombstone = `${path}.stale.${owner.token}`;
  try {
    linkSync(path, tombstone);
    chmodSync(tombstone, 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST' && error?.code !== 'ENOENT') throw error;
  }
  if (!sameFile(path, tombstone)) return false;
  try { unlinkSync(path); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  return true;
}

export function tryAcquireFileLock(path, metadata = {}) {
  const target = toPath(path);
  makePrivateDirectory(dirname(target));
  const token = randomUUID();
  const ownerPath = `${target}.${process.pid}.${token}.owner`;
  const owner = { token, pid: process.pid, ...metadata };
  writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600 });
  chmodSync(ownerPath, 0o600);
  try {
    try {
      linkSync(ownerPath, target);
      chmodSync(target, 0o600);
      return { path: target, token };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    const current = readOwner(target);
    if (!current || processIsAlive(current.pid)) return null;
    if (typeof metadata.observed_at === 'number'
        && typeof current.acquired_at === 'number'
        && typeof metadata.recover_after_sec === 'number'
        && metadata.observed_at - current.acquired_at <= metadata.recover_after_sec) {
      return null;
    }
    if (!recoverDeadOwner(target, current)) return null;

    try {
      linkSync(ownerPath, target);
      chmodSync(target, 0o600);
      return { path: target, token };
    } catch (error) {
      if (error?.code === 'EEXIST') return null;
      throw error;
    }
  } finally {
    rmSync(ownerPath, { force: true });
  }
}

export function releaseFileLock(handle) {
  if (!handle) return;
  const owner = readOwner(handle.path);
  if (owner?.token !== handle.token) return;
  try { unlinkSync(handle.path); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

export function acquireFileLock(path, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 10;
  const deadline = Date.now() + timeoutMs;
  do {
    const handle = tryAcquireFileLock(path, options.metadata);
    if (handle) return handle;
    if (Date.now() >= deadline) break;
    Atomics.wait(sleeper, 0, 0, Math.min(pollMs, Math.max(1, deadline - Date.now())));
  } while (Date.now() <= deadline);
  const error = new Error(`timed out acquiring cache lock: ${toPath(path)}`);
  error.code = 'ELOCKTIMEOUT';
  throw error;
}

export function withFileLock(path, callback, options = {}) {
  const handle = acquireFileLock(path, options);
  try { return callback(handle); }
  finally { releaseFileLock(handle); }
}
