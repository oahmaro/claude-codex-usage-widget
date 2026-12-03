import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCodexFromDisk, isCaptureStale, STALE_AFTER_SEC } from '../widget/lib/codex-disk.mjs';

const NOW = 1783634629; // fixed reference epoch seconds

function capture(tsIso, primaryPct, primaryReset, weeklyPct, weeklyReset) {
  return JSON.stringify({
    timestamp: tsIso,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: primaryPct, window_minutes: 300, resets_at: primaryReset },
        secondary: { used_percent: weeklyPct, window_minutes: 10080, resets_at: weeklyReset },
      },
    },
  });
}

function withSessions(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-sessions-'));
  try {
    for (const [rel, lines] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, lines.join('\n') + '\n');
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('readCodexFromDisk maps the freshest capture; passed windows read 0% with no countdown', () => {
  const future = NOW + 4 * 86400; // weekly still active
  const past = NOW - 1800;        // 5h window already reset
  withSessions({
    '2026/07/09/rollout-2026-07-09T17-00-00-a.jsonl': [
      'not json', capture('2026-07-09T17:00:00.000Z', 3, past, 20, future),
    ],
    '2026/07/09/rollout-2026-07-09T19-45-00-b.jsonl': [
      capture('2026-07-09T19:00:00.000Z', 9, past, 24, future),
      capture('2026-07-09T19:45:12.875Z', 11, past, 25, future), // freshest
    ],
  }, (root) => {
    const { bars, asOfSec } = readCodexFromDisk(NOW, root);
    assert.deepEqual(bars, [
      { key: '5h', label: '5-hour', percent: 0, resets_at: null },      // past → reset
      { key: 'weekly', label: 'Weekly', percent: 25, resets_at: future }, // active → kept
    ]);
    assert.equal(asOfSec, Math.floor(Date.parse('2026-07-09T19:45:12.875Z') / 1000)); // freshest capture time
  });
});

test('readCodexFromDisk keeps an active 5h window as-is', () => {
  const future5h = NOW + 2 * 3600;
  const futureWk = NOW + 3 * 86400;
  withSessions({
    '2026/07/10/rollout-2026-07-10T08-00-00-a.jsonl': [
      capture('2026-07-10T08:00:00.000Z', 42, future5h, 7, futureWk),
    ],
  }, (root) => {
    const { bars } = readCodexFromDisk(NOW, root);
    assert.deepEqual(bars, [
      { key: '5h', label: '5-hour', percent: 42, resets_at: future5h },
      { key: 'weekly', label: 'Weekly', percent: 7, resets_at: futureWk },
    ]);
  });
});

test('readCodexFromDisk accepts a weekly-only capture', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-sessions-'));
  try {
    const full = join(root, '2026/07/10/rollout.jsonl');
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, JSON.stringify({
      timestamp: '2026-07-10T08:00:00.000Z',
      payload: {
        rate_limits: {
          primary: { used_percent: 17, window_minutes: 10080, resets_at: NOW + 3 * 86400 },
          secondary: null,
        },
      },
    }) + '\n');
    assert.deepEqual(readCodexFromDisk(NOW, root).bars, [
      { key: 'weekly', label: 'Weekly', percent: 17, resets_at: NOW + 3 * 86400 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isCaptureStale flags old / missing captures, not recent ones', () => {
  assert.equal(isCaptureStale(NOW - 60, NOW), false);                  // 1 min old → fresh
  assert.equal(isCaptureStale(NOW - STALE_AFTER_SEC + 60, NOW), false); // just under threshold
  assert.equal(isCaptureStale(NOW - STALE_AFTER_SEC - 60, NOW), true);  // just over → stale
  assert.equal(isCaptureStale(null, NOW), true);                        // unknown age → stale
});

test('readCodexFromDisk throws when there is no capture on disk', () => {
  withSessions({ '2026/07/10/empty.jsonl': ['{"type":"other"}'] }, (root) => {
    assert.throws(() => readCodexFromDisk(NOW, root), /no rate-limit capture/);
  });
  assert.throws(() => readCodexFromDisk(NOW, join(tmpdir(), 'does-not-exist-xyz')), /no rate-limit capture/);
});
