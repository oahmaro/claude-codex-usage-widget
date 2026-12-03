import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JsonlSnapshotChangedError, scanJsonlSnapshot,
} from '../widget/lib/jsonl-scan.mjs';

function record(id, tokens) {
  return JSON.stringify({ id, tokens, padding: 'x'.repeat(500) }) + '\n';
}

function checkpoint(scan) {
  return {
    dev: scan.fileStat.dev,
    ino: scan.fileStat.ino,
    size: scan.fileStat.size,
    mtime_ns: scan.fileStat.mtime_ns,
    ctime_ns: scan.fileStat.ctime_ns,
    offset: scan.offset,
    boundary: scan.boundary,
    prefix_sha256: scan.prefix_sha256,
  };
}

function withJsonl(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, 'events.jsonl');
  try { return fn(path); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test('cold scan never certifies bytes different from its parsed callbacks', () => withJsonl(
  'jsonl-cold-stream-',
  (path) => {
    const original = record('same', 100);
    const replacement = record('same', 200);
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original));
    writeFileSync(path, original);
    const before = statSync(path);
    const observed = [];
    let mutated = false;

    assert.throws(() => scanJsonlSnapshot(path, null, (line) => {
      observed.push(JSON.parse(line.toString('utf8')).tokens);
      if (mutated) return;
      mutated = true;
      writeFileSync(path, replacement);
      assert.equal(statSync(path).ino, before.ino);
      assert.equal(statSync(path).size, before.size);
    }), JsonlSnapshotChangedError);
    assert.deepEqual(observed, [100]);

    const current = [];
    scanJsonlSnapshot(path, null, (line) => {
      current.push(JSON.parse(line.toString('utf8')).tokens);
    });
    assert.deepEqual(current, [200]);
  },
));

test('incremental scan never certifies a mutated suffix after callback parsing', () => withJsonl(
  'jsonl-incremental-stream-',
  (path) => {
    const base = record('base', 50);
    const oldSuffix = record('suffix', 100);
    const newSuffix = record('suffix', 200);
    assert.equal(Buffer.byteLength(newSuffix), Buffer.byteLength(oldSuffix));
    writeFileSync(path, base);
    const initial = scanJsonlSnapshot(path, null, () => {});
    const known = checkpoint(initial);
    appendFileSync(path, oldSuffix);
    const before = statSync(path);
    const observed = [];
    let mutated = false;

    assert.throws(() => scanJsonlSnapshot(path, known, (line) => {
      const item = JSON.parse(line.toString('utf8'));
      observed.push(item.tokens);
      if (mutated || item.id !== 'suffix') return;
      mutated = true;
      writeFileSync(path, base + newSuffix);
      assert.equal(statSync(path).ino, before.ino);
      assert.equal(statSync(path).size, before.size);
    }), JsonlSnapshotChangedError);
    assert.deepEqual(observed, [100]);

    const current = [];
    scanJsonlSnapshot(path, null, (line) => {
      current.push(JSON.parse(line.toString('utf8')).tokens);
    });
    assert.deepEqual(current, [50, 200]);
  },
));

test('metadata-identical resume constructs no accumulator and parses no lines', () => withJsonl(
  'jsonl-unchanged-stream-',
  (path) => {
    writeFileSync(path, record('same', 100));
    const initial = scanJsonlSnapshot(path, null, () => {});
    let accumulatorStarts = 0;
    let parsedLines = 0;
    const unchanged = scanJsonlSnapshot(path, checkpoint(initial), () => {
      parsedLines += 1;
    }, {
      onStart() { accumulatorStarts += 1; },
    });

    assert.equal(unchanged.unchanged, true);
    assert.equal(accumulatorStarts, 0);
    assert.equal(parsedLines, 0);
  },
));
