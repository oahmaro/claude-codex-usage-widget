import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readClaudeMonthlyTokens } from '../widget/lib/claude-tokens.mjs';
import { readCodexMonthlyTokens } from '../widget/lib/codex-tokens.mjs';
import {
  claudeUsageFromRecord,
  codexNewTokens,
  normalizeCodexMonthlyActivity,
} from '../widget/lib/token-activity.mjs';

function claudeRecord({ id, timestamp, input = 0, output = 0, cacheRead = 0, cacheCreate = 0 }) {
  return {
    timestamp,
    requestId: `req-${id}`,
    message: {
      id,
      role: 'assistant',
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate,
      },
    },
  };
}

function localDateKey(timestamp) {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

test('claudeUsageFromRecord keeps uncached usage separate from cache re-reads', () => {
  assert.deepEqual(claudeUsageFromRecord(claudeRecord({
    id: 'msg-1', timestamp: '2026-07-17T08:00:00.000Z',
    input: 2, output: 3, cacheRead: 5, cacheCreate: 7,
  })), {
    id: 'msg-1',
    timestamp_ms: Date.parse('2026-07-17T08:00:00.000Z'),
    tokens: 17,
    new_tokens: 12,
  });
  assert.equal(claudeUsageFromRecord({ type: 'user', message: { role: 'user' } }), null);
});

test('codexNewTokens excludes the cached portion of input but keeps model output', () => {
  assert.equal(codexNewTokens({
    input_tokens: 80,
    cached_input_tokens: 60,
    output_tokens: 15,
  }), 35);
});

test('normalizeCodexMonthlyActivity sums daily account buckets', () => {
  assert.deepEqual(normalizeCodexMonthlyActivity({
    summary: { lifetimeTokens: 9_999 },
    dailyUsageBuckets: [
      { startDate: '2026-06-30', tokens: 1_000 },
      { startDate: '2026-07-01', tokens: 100 },
      { startDate: '2026-07-16', tokens: 250 },
      { startDate: '2026-08-01', tokens: 2_000 },
    ],
  }, '2026-07', '2026-07-16'), { tokens: 350, day_tokens: 250, as_of: '2026-07-16' });
  assert.throws(() => normalizeCodexMonthlyActivity({ summary: {}, dailyUsageBuckets: null }, '2026-07'), /daily buckets unavailable/);
});

test('normalizeCodexMonthlyActivity requires a reported month but accepts a genuine zero', () => {
  assert.deepEqual(normalizeCodexMonthlyActivity({
    dailyUsageBuckets: [{ startDate: '2026-08-01', tokens: 0 }],
  }, '2026-08'), { tokens: 0, as_of: '2026-08-01' });

  assert.throws(() => normalizeCodexMonthlyActivity({
    dailyUsageBuckets: [{ startDate: '2026-07-31', tokens: 8_000 }],
  }, '2026-08'), /no daily bucket for 2026-08/);
});

test('Claude monthly reader keeps its prior checkpoint when an upgrade scan is partial', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-upgrade-failure-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  writeFileSync(transcript, JSON.stringify(claudeRecord({
    id: 'unreadable', timestamp: '2026-07-17T08:00:00.000Z', input: 5,
  })) + '\n');

  const previous = {
    version: 8,
    month: '2026-07',
    transcript_tokens: 160,
    transcript_as_of: '2026-07-16',
    items: [['old', 160]],
    day: '2026-07-17',
    today_transcript_tokens: 15,
    today_items: [['today', 15]],
    files: {},
  };
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const result = readClaudeMonthlyTokens(previous, nowSec, {
      projectsDir,
      beforeFile() { throw new Error('transcript unavailable during upgrade'); },
    });
    assert.equal(result.tokens, 160);
    assert.equal(result.new_tokens, null);
    assert.equal(result.day_tokens, 15);
    assert.equal(result.day_new_tokens, null);
    assert.equal(result.state, previous);
    assert.equal(result.changed, false);
    assert.equal(result.partial, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex monthly reader keeps its prior checkpoint when an upgrade scan is partial', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-token-upgrade-failure-'));
  const sessionsDir = join(root, 'sessions');
  const transcript = join(sessionsDir, 'session.jsonl');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(transcript, JSON.stringify({ type: 'event_msg', timestamp: '2026-07-17T08:00:00.000Z' }) + '\n');

  const previous = {
    version: 3,
    month: '2026-07',
    tokens: 230,
    as_of: '2026-07-16',
    day: '2026-07-17',
    day_tokens: 23,
    files: {},
  };
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const result = readCodexMonthlyTokens(previous, nowSec, {
      sessionsDir,
      beforeFile() { throw new Error('transcript unavailable during upgrade'); },
    });
    assert.equal(result.tokens, 230);
    assert.equal(result.new_tokens, null);
    assert.equal(result.day_tokens, 23);
    assert.equal(result.day_new_tokens, null);
    assert.equal(result.state, previous);
    assert.equal(result.changed, false);
    assert.equal(result.partial, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader keeps its prior checkpoint when an upgrade root cannot be listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-upgrade-root-failure-'));
  const previous = {
    version: 8,
    month: '2026-07',
    transcript_tokens: 160,
    transcript_as_of: '2026-07-16',
    items: [['old', 160]],
    day: '2026-07-17',
    today_transcript_tokens: 15,
    today_items: [['today', 15]],
    files: {},
  };
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const result = readClaudeMonthlyTokens(previous, nowSec, {
      projectsDir: join(root, 'missing-projects'),
    });
    assert.equal(result.tokens, 160);
    assert.equal(result.new_tokens, null);
    assert.equal(result.state, previous);
    assert.equal(result.changed, false);
    assert.equal(result.partial, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex monthly reader keeps its prior checkpoint when an upgrade root cannot be listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-token-upgrade-root-failure-'));
  const previous = {
    version: 3,
    month: '2026-07',
    tokens: 230,
    as_of: '2026-07-16',
    day: '2026-07-17',
    day_tokens: 23,
    files: {},
  };
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const result = readCodexMonthlyTokens(previous, nowSec, {
      sessionsDir: join(root, 'missing-sessions'),
    });
    assert.equal(result.tokens, 230);
    assert.equal(result.new_tokens, null);
    assert.equal(result.state, previous);
    assert.equal(result.changed, false);
    assert.equal(result.partial, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader filters the month, keeps finalized usage, and resumes by byte offset', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-activity-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });

  try {
    const old = claudeRecord({ id: 'old', timestamp: '2026-06-15T12:00:00.000Z', input: 999 });
    const fresh = claudeRecord({ id: 'fresh', timestamp: '2026-07-03T12:00:00.000Z', input: 10, output: 5, cacheRead: 20 });
    const freshFinal = claudeRecord({ id: 'fresh', timestamp: '2026-07-03T12:00:01.000Z', input: 10, output: 7, cacheRead: 20 });
    writeFileSync(transcript, [old, fresh, fresh, freshFinal].map(JSON.stringify).join('\n') + '\n');

    const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    assert.equal(first.tokens, 37);
    assert.equal(first.as_of, localDateKey(freshFinal.timestamp));
    assert.equal(first.changed, true);

    const later = claudeRecord({ id: 'later', timestamp: '2026-07-17T08:00:00.000Z', output: 15 });
    appendFileSync(transcript, JSON.stringify(later) + '\n');
    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDir });
    assert.equal(second.tokens, 52);
    assert.equal(second.day_tokens, 15);
    assert.equal(second.as_of, '2026-07-17');
    assert.ok(second.state.files[transcript].offset > first.state.files[transcript].offset);
    assert.equal(second.state.seen, undefined);
    assert.deepEqual(second.state.items.map(([id]) => id), ['fresh', 'later']);

    const laterFinal = claudeRecord({ id: 'later', timestamp: '2026-07-17T08:00:01.000Z', output: 20 });
    appendFileSync(transcript, JSON.stringify(laterFinal) + '\n');
    const third = readClaudeMonthlyTokens(second.state, nowSec, { projectsDir });
    assert.equal(third.tokens, 57); // Adds only the 5-token finalized delta.

    appendFileSync(transcript, JSON.stringify(freshFinal) + '\n');
    const replayed = readClaudeMonthlyTokens(third.state, nowSec, { projectsDir });
    assert.equal(replayed.tokens, 57); // An older id replayed after a newer one is still deduplicated.

    const fourth = readClaudeMonthlyTokens(replayed.state, nowSec, { projectsDir });
    assert.equal(fourth.tokens, 57);
    assert.equal(fourth.state.files[transcript].offset, replayed.state.files[transcript].offset);
    assert.equal(fourth.changed, false);

    const august = Math.floor(new Date('2026-08-02T12:00:00.000Z').getTime() / 1000);
    const rolled = readClaudeMonthlyTokens(fourth.state, august, { projectsDir });
    assert.equal(rolled.tokens, 0);
    assert.equal(rolled.state.month, '2026-08');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader deduplicates message ids across transcript files and polls', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-cross-file-'));
  const projectsDir = join(root, 'projects');
  const firstTranscript = join(projectsDir, 'project', 'session.jsonl');
  const forkTranscript = join(projectsDir, 'project', 'fork.jsonl');
  mkdirSync(join(firstTranscript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const shared = claudeRecord({ id: 'shared', timestamp: '2026-07-16T08:00:00.000Z', input: 100 });
    const unique = claudeRecord({ id: 'unique', timestamp: '2026-07-16T09:00:00.000Z', output: 7 });
    writeFileSync(firstTranscript, JSON.stringify(shared) + '\n');
    writeFileSync(forkTranscript, JSON.stringify(unique) + '\n');
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    assert.equal(first.tokens, 107);

    appendFileSync(forkTranscript, JSON.stringify(shared) + '\n');
    const replayed = readClaudeMonthlyTokens(first.state, nowSec, { projectsDir });
    assert.equal(replayed.tokens, 107);

    const sharedFinal = claudeRecord({ id: 'shared', timestamp: '2026-07-16T08:00:01.000Z', input: 120 });
    appendFileSync(forkTranscript, JSON.stringify(sharedFinal) + '\n');
    const finalized = readClaudeMonthlyTokens(replayed.state, nowSec, { projectsDir });
    assert.equal(finalized.tokens, 127);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader rebuilds a replaced file without losing prior consumption', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-replaced-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    const original = claudeRecord({ id: 'original', timestamp: '2026-07-16T08:00:00.000Z', input: 100 });
    writeFileSync(transcript, JSON.stringify(original) + '\n');
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    assert.equal(first.tokens, 100);

    const replacement = claudeRecord({ id: 'replacement', timestamp: '2026-07-17T08:00:00.000Z', input: 7 });
    replacement.padding = 'x'.repeat(500);
    writeFileSync(transcript, JSON.stringify(replacement) + '\n');
    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDir });
    assert.equal(second.tokens, 107);
    assert.deepEqual(second.state.items, [['original', [100, 100]], ['replacement', [7, 7]]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader rejects a same-inode same-size interior rewrite before commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-same-inode-rewrite-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);
  const original = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 100,
  });
  const replacement = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 200,
  });
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));
  assert.deepEqual(Buffer.from(replacementText).subarray(-64), Buffer.from(originalText).subarray(-64));
  writeFileSync(transcript, originalText);
  let rewritten = false;

  try {
    const result = readClaudeMonthlyTokens(null, nowSec, {
      projectsDir,
      beforeCommit(path) {
        if (path !== transcript || rewritten) return;
        rewritten = true;
        const originalStat = statSync(path);
        writeFileSync(path, replacementText);
        assert.equal(statSync(path).ino, originalStat.ino);
        assert.equal(statSync(path).size, originalStat.size);
      },
    });
    assert.equal(result.tokens, 200);
    assert.deepEqual(result.state.items, [['same', [200, 200]]]);
    assert.equal(result.state.files[transcript].offset, statSync(transcript).size);
    const following = readClaudeMonthlyTokens(result.state, nowSec, { projectsDir });
    assert.equal(following.tokens, 200);
    assert.deepEqual(following.state.items, [['same', [200, 200]]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader rebuilds a legacy integrity checkpoint once before resuming', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-legacy-integrity-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);
  const original = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 100,
  });
  const replacement = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 200,
  });
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));

  try {
    writeFileSync(transcript, originalText);
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    const legacy = structuredClone(first.state);
    for (const field of ['size', 'mtime_ns', 'ctime_ns', 'prefix_sha256']) {
      delete legacy.files[transcript][field];
    }
    const migrated = readClaudeMonthlyTokens(legacy, nowSec, { projectsDir });
    assert.equal(migrated.changed, true);
    assert.match(migrated.state.files[transcript].prefix_sha256, /^[a-f0-9]{64}$/);
    const idle = readClaudeMonthlyTokens(migrated.state, nowSec, { projectsDir });
    assert.equal(idle.changed, false);

    const before = statSync(transcript);
    writeFileSync(transcript, replacementText);
    assert.equal(statSync(transcript).ino, before.ino);
    assert.equal(statSync(transcript).size, before.size);
    const rewritten = readClaudeMonthlyTokens(idle.state, nowSec, { projectsDir });
    assert.equal(rewritten.tokens, 200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader rejects a rewritten committed prefix before incremental append', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-rewrite-append-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);
  const original = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 100,
  });
  const replacement = claudeRecord({
    id: 'same', timestamp: '2026-07-17T08:00:00.000Z', input: 200,
  });
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));
  assert.deepEqual(Buffer.from(replacementText).subarray(-64), Buffer.from(originalText).subarray(-64));

  try {
    writeFileSync(transcript, originalText);
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    const before = statSync(transcript);
    writeFileSync(transcript, replacementText);
    appendFileSync(transcript, JSON.stringify(claudeRecord({
      id: 'appended', timestamp: '2026-07-17T08:01:00.000Z', input: 5,
    })) + '\n');
    assert.equal(statSync(transcript).ino, before.ino);
    assert.ok(statSync(transcript).size > before.size);
    const currentPrefix = readFileSync(transcript).subarray(0, before.size);
    assert.deepEqual(currentPrefix.subarray(-64), Buffer.from(originalText).subarray(-64));

    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDir });
    assert.equal(second.tokens, 205);
    const following = readClaudeMonthlyTokens(second.state, nowSec, { projectsDir });
    assert.equal(following.tokens, 205);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader waits for a complete JSONL line', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-partial-'));
  const projectsDir = join(root, 'projects');
  const transcript = join(projectsDir, 'project', 'session.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true });
  const record = JSON.stringify(claudeRecord({
    id: 'partial', timestamp: '2026-07-17T08:00:00.000Z', input: 12,
  }));

  try {
    writeFileSync(transcript, record);
    const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    assert.equal(first.tokens, 0);
    assert.equal(first.state.files[transcript].offset, 0);

    appendFileSync(transcript, '\n');
    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDir });
    assert.equal(second.tokens, 12);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader isolates a file that disappears during scanning', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-race-'));
  const projectsDir = join(root, 'projects');
  const goodTranscript = join(projectsDir, 'project', 'good.jsonl');
  const disappearingTranscript = join(projectsDir, 'project', 'disappearing.jsonl');
  mkdirSync(join(goodTranscript, '..'), { recursive: true });
  const nowSec = Math.floor(new Date('2026-07-17T12:00:00.000Z').getTime() / 1000);

  try {
    writeFileSync(goodTranscript, JSON.stringify(claudeRecord({
      id: 'good-1', timestamp: '2026-07-17T08:00:00.000Z', input: 10,
    })) + '\n');
    writeFileSync(disappearingTranscript, JSON.stringify(claudeRecord({
      id: 'observed-before-race', timestamp: '2026-07-17T08:01:00.000Z', input: 20,
    })) + '\n');
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDir });
    assert.equal(first.tokens, 30);

    appendFileSync(goodTranscript, JSON.stringify(claudeRecord({
      id: 'good-2', timestamp: '2026-07-17T08:02:00.000Z', output: 5,
    })) + '\n');
    const second = readClaudeMonthlyTokens(first.state, nowSec, {
      projectsDir,
      beforeFile(path) {
        if (path === disappearingTranscript) unlinkSync(path);
      },
    });
    assert.equal(second.tokens, 35);
    assert.equal(second.partial, true);
    assert.equal(second.errors.length, 1);
    assert.deepEqual(second.state.files[disappearingTranscript], first.state.files[disappearingTranscript]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader totals every configured transcript root', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-activity-multi-root-'));
  const personalDir = join(root, 'personal', 'projects');
  const workDir = join(root, 'work', 'projects');
  const personal = join(personalDir, 'project', 'session.jsonl');
  const work = join(workDir, 'project', 'session.jsonl');
  mkdirSync(join(personal, '..'), { recursive: true });
  mkdirSync(join(work, '..'), { recursive: true });

  try {
    writeFileSync(personal, JSON.stringify(claudeRecord({
      id: 'personal-1', timestamp: '2026-07-03T12:00:00.000Z', input: 10, output: 5,
    })) + '\n');
    writeFileSync(work, JSON.stringify(claudeRecord({
      id: 'work-1', timestamp: '2026-07-04T12:00:00.000Z', input: 20, output: 2,
    })) + '\n');

    const nowSec = Math.floor(Date.parse('2026-07-17T12:00:00.000Z') / 1000);
    const projectsDirs = [personalDir, workDir];
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDirs });
    assert.equal(first.tokens, 37);
    assert.deepEqual(first.state.items.map(([id]) => id).sort(), ['personal-1', 'work-1']);

    // Work done after an account switch lands in the other root and still adds up.
    appendFileSync(work, JSON.stringify(claudeRecord({
      id: 'work-2', timestamp: '2026-07-17T09:00:00.000Z', output: 8,
    })) + '\n');
    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDirs });
    assert.equal(second.tokens, 45);
    assert.equal(second.as_of, '2026-07-17');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monthly reader keeps a vanished root tokens for the rest of the month', () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-token-activity-lost-root-'));
  const keptDir = join(root, 'kept', 'projects');
  const lostDir = join(root, 'lost', 'projects');
  const kept = join(keptDir, 'project', 'session.jsonl');
  const lost = join(lostDir, 'project', 'session.jsonl');
  mkdirSync(join(kept, '..'), { recursive: true });
  mkdirSync(join(lost, '..'), { recursive: true });

  try {
    writeFileSync(kept, JSON.stringify(claudeRecord({
      id: 'kept-1', timestamp: '2026-07-03T12:00:00.000Z', input: 10,
    })) + '\n');
    writeFileSync(lost, JSON.stringify(claudeRecord({
      id: 'lost-1', timestamp: '2026-07-03T12:00:00.000Z', input: 25,
    })) + '\n');

    const nowSec = Math.floor(Date.parse('2026-07-17T12:00:00.000Z') / 1000);
    const projectsDirs = [keptDir, lostDir];
    const first = readClaudeMonthlyTokens(null, nowSec, { projectsDirs });
    assert.equal(first.tokens, 35);

    rmSync(join(root, 'lost'), { recursive: true, force: true });
    const second = readClaudeMonthlyTokens(first.state, nowSec, { projectsDirs });
    assert.equal(second.tokens, 35);
    assert.equal(second.state.files[lost], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
