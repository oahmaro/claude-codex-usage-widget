import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCodexMonthlyTokens } from '../widget/lib/codex-tokens.mjs';

const AUGUST_NOW = Math.floor(Date.parse('2026-08-02T12:00:00.000Z') / 1000);

function tokenCount(timestamp, totalTokens, turnTokens = null) {
  const info = { total_token_usage: { total_tokens: totalTokens } };
  if (turnTokens !== null) info.last_token_usage = { total_tokens: turnTokens };
  return { timestamp, type: 'event_msg', payload: { type: 'token_count', info } };
}

function withSessions(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'codex-monthly-'));
  try {
    for (const [relativePath, records] of Object.entries(files)) {
      const path = join(root, relativePath);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, `${records.map(JSON.stringify).join('\n')}\n`);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('counts a current-month rollout from its zero baseline', () => withSessions({
  '2026/08/02/rollout-a.jsonl': [
    tokenCount('2026-08-02T09:00:00.000Z', 7),
    tokenCount('2026-08-02T10:00:00.000Z', 22),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 22);
  assert.equal(reading.as_of, '2026-08-02');
  assert.equal(reading.partial, false);
}));

// Forking or resuming a Codex session opens a new rollout file that inherits the
// parent's running counter. Only the tokens that turn actually spent are new; the
// inherited balance was already counted against the parent rollout.
test('credits only the first turn of a forked rollout that inherits a counter', () => withSessions({
  '2026/08/02/rollout-parent.jsonl': [
    tokenCount('2026-08-02T09:00:00.000Z', 500, 500),
    tokenCount('2026-08-02T09:30:00.000Z', 900, 400),
  ],
  '2026/08/02/rollout-fork.jsonl': [
    tokenCount('2026-08-02T10:00:00.000Z', 560, 60),
    tokenCount('2026-08-02T10:30:00.000Z', 610, 50),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 1010);
}));

test('never credits an opening record more than its own running total', () => withSessions({
  '2026/08/02/rollout-a.jsonl': [
    tokenCount('2026-08-02T09:00:00.000Z', 40, 900),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 40);
}));

// Version 2 checkpoints hold totals accumulated while forked rollouts were counted
// from their inherited balance. Resuming from one would carry that arithmetic to
// the end of the month, so it has to be rejected and the month recounted.
test('rejects a version 2 checkpoint that counted forks from their inherited balance', () => withSessions({
  '2026/08/02/rollout-a.jsonl': [
    tokenCount('2026-08-02T09:00:00.000Z', 560, 60),
  ],
}, (sessionsDir) => {
  const current = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  const buggy = { ...current.state, version: 2, tokens: 560, day_tokens: 560 };
  const reading = readCodexMonthlyTokens(buggy, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 60);
}));

test('keeps a separate total for the current local day', () => withSessions({
  '2026/08/01/rollout-a.jsonl': [
    tokenCount('2026-08-01T09:00:00.000Z', 100),
    tokenCount('2026-08-02T09:00:00.000Z', 112),
    tokenCount('2026-08-02T10:00:00.000Z', 127),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 127);
  assert.equal(reading.day_tokens, 27);
}));

test('counts a cross-month rollout from its pre-month counter', () => withSessions({
  '2026/07/31/rollout-a.jsonl': [
    tokenCount('2026-07-31T18:00:00.000Z', 40),
    tokenCount('2026-08-01T00:01:00.000Z', 49),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 9);
  assert.equal(reading.as_of, '2026-08-01');
}));

test('does not subtract a decreasing Codex counter', () => withSessions({
  '2026/08/01/rollout-a.jsonl': [
    tokenCount('2026-08-01T09:00:00.000Z', 22),
    tokenCount('2026-08-01T10:00:00.000Z', 5),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 22);
}));

test('ignores malformed Codex token counters', () => withSessions({
  '2026/08/01/rollout-a.jsonl': [
    tokenCount('2026-08-01T09:00:00.000Z', 5),
    tokenCount('2026-08-01T10:00:00.000Z', 'invalid'),
    tokenCount('2026-08-01T11:00:00.000Z', 15),
  ],
}, (sessionsDir) => {
  const reading = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  assert.equal(reading.tokens, 15);
  assert.equal(reading.as_of, '2026-08-01');
}));

test('resumes at the saved JSONL offset and adds only an appended delta', () => withSessions({
  '2026/08/02/rollout-a.jsonl': [
    tokenCount('2026-08-02T09:00:00.000Z', 7),
    tokenCount('2026-08-02T10:00:00.000Z', 22),
  ],
}, (sessionsDir) => {
  const path = join(sessionsDir, '2026/08/02/rollout-a.jsonl');
  const first = readCodexMonthlyTokens(null, AUGUST_NOW, { sessionsDir });
  appendFileSync(path, `${JSON.stringify(tokenCount('2026-08-02T11:00:00.000Z', 31))}\n`);
  const second = readCodexMonthlyTokens(first.state, AUGUST_NOW, { sessionsDir });
  assert.equal(second.tokens, 31);
  assert.equal(second.as_of, '2026-08-02');
}));
