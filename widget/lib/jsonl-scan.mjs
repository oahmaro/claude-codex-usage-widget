import {
  closeSync, fstatSync, openSync, readSync, readdirSync, statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const READ_CHUNK_BYTES = 256 * 1024;
const BOUNDARY_BYTES = 64;

export class JsonlSnapshotChangedError extends Error {
  constructor(path) {
    super(`JSONL file changed incompatibly while scanning: ${path}`);
    this.name = 'JsonlSnapshotChangedError';
    this.code = 'EJSONLSNAPSHOT';
  }
}

export function collectJsonlFiles(root, options = {}) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      options.onError?.(dir, error);
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(path);
      }
    }
  }
  return out;
}

function readBoundaryFd(fd, offset) {
  if (!offset) return '';
  const length = Math.min(BOUNDARY_BYTES, offset);
  const buffer = Buffer.allocUnsafe(length);
  const bytesRead = readSync(fd, buffer, 0, length, offset - length);
  return buffer.subarray(0, bytesRead).toString('base64');
}

export function readBoundary(path, offset) {
  const fd = openSync(path, 'r');
  try { return readBoundaryFd(fd, offset); }
  finally { closeSync(fd); }
}

function scanCompleteLinesFd(fd, start, size, onLine) {
  if (start === size) return start;
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = start;
  let committed = start;
  let pending = [];
  let pendingBytes = 0;
  while (position < size) {
    const requested = Math.min(chunk.length, size - position);
    const bytesRead = readSync(fd, chunk, 0, requested, position);
    if (!bytesRead) break;
    let cursor = 0;
    while (cursor < bytesRead) {
      const newline = chunk.indexOf(10, cursor);
      if (newline < 0 || newline >= bytesRead) {
        const tail = Buffer.from(chunk.subarray(cursor, bytesRead));
        pending.push(tail);
        pendingBytes += tail.length;
        break;
      }
      const piece = Buffer.from(chunk.subarray(cursor, newline));
      if (piece.length) {
        pending.push(piece);
        pendingBytes += piece.length;
      }
      const line = pendingBytes ? Buffer.concat(pending, pendingBytes) : Buffer.alloc(0);
      onLine(line);
      pending = [];
      pendingBytes = 0;
      committed = position + newline + 1;
      cursor = newline + 1;
    }
    position += bytesRead;
  }
  return committed;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function normalizedStat(raw) {
  return {
    dev: Number(raw.dev),
    ino: Number(raw.ino),
    size: Number(raw.size),
    mtimeMs: Number(raw.mtimeNs) / 1_000_000,
    mtime_ns: String(raw.mtimeNs),
    ctime_ns: String(raw.ctimeNs),
  };
}

function modificationMetadataMatches(left, right) {
  return left.mtime_ns === right.mtime_ns && left.ctime_ns === right.ctime_ns;
}

function hasIntegrityMetadata(known) {
  return Number.isSafeInteger(known?.size)
    && known.size >= 0
    && Number.isSafeInteger(known.offset)
    && known.offset >= 0
    && known.offset <= known.size
    && typeof known.mtime_ns === 'string'
    && typeof known.ctime_ns === 'string'
    && /^[a-f0-9]{64}$/.test(known.prefix_sha256);
}

function resumable(known, fileStat) {
  return known
    && hasIntegrityMetadata(known)
    && known.dev === fileStat.dev
    && known.ino === fileStat.ino
    && known.offset <= fileStat.size;
}

function statMetadataMatches(left, right) {
  return left.size === right.size && modificationMetadataMatches(left, right);
}

function digestPrefixFd(fd, path, committedOffset) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = 0;
  while (position < committedOffset) {
    const requested = Math.min(buffer.length, committedOffset - position);
    const bytesRead = readSync(fd, buffer, 0, requested, position);
    if (!bytesRead) throw new JsonlSnapshotChangedError(path);
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

function appendBoundary(boundary, bytes) {
  if (!bytes.length) return boundary;
  if (bytes.length >= BOUNDARY_BYTES) {
    return Buffer.from(bytes.subarray(bytes.length - BOUNDARY_BYTES));
  }
  const combined = Buffer.concat([boundary, bytes]);
  return combined.length <= BOUNDARY_BYTES
    ? combined
    : combined.subarray(combined.length - BOUNDARY_BYTES);
}

function scanAndDigestCompleteLinesFd(fd, path, resume, size, onLine, onStart) {
  const start = resume?.offset ?? 0;
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let boundary = Buffer.alloc(0);
  let position = 0;

  // Validate the old committed prefix from this descriptor before constructing or
  // mutating tentative accumulators. The same hash then continues through suffix bytes.
  while (position < start) {
    const requested = Math.min(chunk.length, start - position);
    const bytesRead = readSync(fd, chunk, 0, requested, position);
    if (!bytesRead) throw new JsonlSnapshotChangedError(path);
    const bytes = chunk.subarray(0, bytesRead);
    hash.update(bytes);
    boundary = appendBoundary(boundary, bytes);
    position += bytesRead;
  }
  if (resume && hash.copy().digest('hex') !== resume.prefix_sha256) {
    throw new JsonlSnapshotChangedError(path);
  }

  onStart?.(resume);
  let committed = start;
  let pending = [];
  let pendingBytes = 0;
  while (position < size) {
    const requested = Math.min(chunk.length, size - position);
    const bytesRead = readSync(fd, chunk, 0, requested, position);
    if (!bytesRead) break;
    let cursor = 0;
    while (cursor < bytesRead) {
      const newline = chunk.indexOf(10, cursor);
      if (newline < 0 || newline >= bytesRead) {
        const tail = Buffer.from(chunk.subarray(cursor, bytesRead));
        pending.push(tail);
        pendingBytes += tail.length;
        break;
      }
      const piece = Buffer.from(chunk.subarray(cursor, newline));
      if (piece.length) {
        pending.push(piece);
        pendingBytes += piece.length;
      }
      const line = pendingBytes ? Buffer.concat(pending, pendingBytes) : Buffer.alloc(0);

      // Hash and retain the exact in-memory bytes delivered to the callback. An
      // incomplete final line is deliberately left out of both the digest and offset.
      if (line.length) {
        hash.update(line);
        boundary = appendBoundary(boundary, line);
      }
      hash.update('\n');
      boundary = appendBoundary(boundary, Buffer.from('\n'));
      onLine(line);

      pending = [];
      pendingBytes = 0;
      committed = position + newline + 1;
      cursor = newline + 1;
    }
    position += bytesRead;
  }
  return {
    offset: committed,
    boundary: boundary.toString('base64'),
    prefix_sha256: hash.digest('hex'),
  };
}

// One descriptor supplies validation, bytes, and exact committed-prefix digests. A trusted
// unchanged EOF poll uses metadata only. When metadata changes, the complete old committed
// prefix must hash identically before tentative incremental accumulators can commit.
export function scanJsonlSnapshot(path, known, onLine, options = {}) {
  const fd = openSync(path, 'r');
  try {
    const initialStat = normalizedStat(fstatSync(fd, { bigint: true }));
    const resume = resumable(known, initialStat) ? known : null;
    if (options.shouldScan?.(initialStat, resume) === false) {
      return { skipped: true, fileStat: initialStat, resume, offset: 0, boundary: '' };
    }
    const unchanged = resume && statMetadataMatches(resume, initialStat);
    const scanned = unchanged
      ? {
          offset: resume.offset,
          boundary: resume.boundary,
          prefix_sha256: resume.prefix_sha256,
        }
      : scanAndDigestCompleteLinesFd(
          fd,
          path,
          resume,
          initialStat.size,
          onLine,
          (validatedResume) => options.onStart?.(validatedResume, initialStat),
        );

    options.beforeCommit?.(path);
    const descriptorAfter = normalizedStat(fstatSync(fd, { bigint: true }));
    const pathAfter = normalizedStat(statSync(path, { bigint: true }));
    const metadataStable = statMetadataMatches(initialStat, descriptorAfter)
      && statMetadataMatches(initialStat, pathAfter);
    const committedPrefixStable = metadataStable
      || digestPrefixFd(fd, path, scanned.offset) === scanned.prefix_sha256;
    const compatible = sameIdentity(initialStat, descriptorAfter)
      && sameIdentity(initialStat, pathAfter)
      && descriptorAfter.size >= initialStat.size
      && pathAfter.size === descriptorAfter.size
      && committedPrefixStable;
    if (!compatible) throw new JsonlSnapshotChangedError(path);
    return {
      skipped: false,
      fileStat: initialStat,
      resume,
      unchanged: Boolean(unchanged),
      offset: scanned.offset,
      boundary: scanned.boundary,
      prefix_sha256: scanned.prefix_sha256,
    };
  } finally {
    closeSync(fd);
  }
}

// Compatibility helper retained for focused callers; provider scanners use the
// snapshot API above so validation and commit share one descriptor.
export function scanCompleteLines(path, startOffset, onLine) {
  const fd = openSync(path, 'r');
  try {
    const size = Number(fstatSync(fd, { bigint: true }).size);
    return scanCompleteLinesFd(fd, startOffset <= size ? startOffset : 0, size, onLine);
  } finally {
    closeSync(fd);
  }
}
