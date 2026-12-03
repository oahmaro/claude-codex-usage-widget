import {
  chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from './file-lock.mjs';

const DEFAULT_WRITE_OPS = { writeFileSync, renameSync, rmSync };

function toPath(p) {
  return typeof p === 'string' ? p : fileURLToPath(p);
}

export function readCache(path) {
  try {
    return JSON.parse(readFileSync(toPath(path), 'utf8'));
  } catch {
    return null;
  }
}

export function writeCache(path, data, operations = DEFAULT_WRITE_OPS) {
  const p = toPath(path);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  chmodSync(dirname(p), 0o700);
  const temp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  try {
    operations.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flush: true });
    chmodSync(temp, 0o600);
    operations.renameSync(temp, p);
    chmodSync(p, 0o600);
  } finally {
    operations.rmSync(temp, { force: true });
  }
}

export function updateCache(path, updater, options = {}) {
  const p = toPath(path);
  const lockPath = options.lockPath ?? `${p}.lock`;
  return withFileLock(lockPath, () => {
    const current = readCache(p) || {};
    const next = updater(current);
    if (next !== undefined) writeCache(p, next, options.operations ?? DEFAULT_WRITE_OPS);
    return next;
  }, options);
}
