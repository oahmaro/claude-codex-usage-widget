import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACTIVE_WINDOW_SEC,
  claudeLiveUsageFromRecord,
  codexLiveUsageFromRecord,
  readLiveSessions,
} from '../widget/lib/live-sessions.mjs';

const NOW = Math.floor(Date.parse('2026-07-17T10:15:00.000Z') / 1000);
const iso = (seconds) => new Date(seconds * 1000).toISOString();

function claudeRecord(id, sessionId, seconds, tokens) {
  return {
    timestamp: iso(seconds), sessionId,
    message: { id, role: 'assistant', usage: { input_tokens: tokens } },
  };
}

function codexMeta(id, seconds) {
  return { timestamp: iso(seconds), payload: { type: 'session_meta', id } };
}

function codexCount(seconds, tokens, usage = {}) {
  return {
    timestamp: iso(seconds),
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: tokens, ...usage } } },
  };
}

function withLogs(fn) {
  const root = mkdtempSync(join(tmpdir(), 'live-sessions-'));
  const claudeDir = join(root, 'claude');
  const codexDir = join(root, 'codex');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  try { return fn({ claudeDir, codexDir }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test('Claude parser uses provider input, output, and cache counts', () => {
  assert.deepEqual(claudeLiveUsageFromRecord({
    timestamp: '2026-07-17T10:00:00.000Z',
    sessionId: 'claude-1',
    message: {
      id: 'msg-1', role: 'assistant',
      usage: {
        input_tokens: 2, output_tokens: 3,
        cache_read_input_tokens: 5, cache_creation_input_tokens: 7,
      },
    },
  }), {
    id: 'msg-1', session_id: 'claude-1',
    timestamp_ms: Date.parse('2026-07-17T10:00:00.000Z'), tokens: 17, new_tokens: 12,
  });
});

test('Codex parser keeps cached input out of its cumulative new total', () => {
  assert.deepEqual(codexLiveUsageFromRecord({
    timestamp: '2026-07-17T10:00:01.000Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          total_tokens: 1234, input_tokens: 900, cached_input_tokens: 800, output_tokens: 334,
        },
        last_token_usage: {
          total_tokens: 1234, input_tokens: 900, cached_input_tokens: 800, output_tokens: 334,
        },
      },
    },
  }), {
    timestamp_ms: Date.parse('2026-07-17T10:00:01.000Z'),
    tokens: 1234,
    new_tokens: 434,
    turn_tokens: 1234,
    turn_new_tokens: 434,
  });
});

test('live parsers reject incomplete and non-usage records', () => {
  assert.equal(claudeLiveUsageFromRecord({ message: { role: 'user' } }), null);
  assert.equal(codexLiveUsageFromRecord({ payload: { type: 'token_count' } }), null);
});

test('aggregates active sessions and excludes events older than fifteen minutes', () => withLogs(({ claudeDir, codexDir }) => {
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(claudeRecord('a', 'ca', NOW - 20, 100)) + '\n');
  writeFileSync(join(claudeDir, 'old.jsonl'), JSON.stringify(claudeRecord('old', 'cold', NOW - ACTIVE_WINDOW_SEC - 1, 999)) + '\n');
  writeFileSync(join(codexDir, 'c.jsonl'), [
    codexMeta('cx', NOW - 30),
    codexCount(NOW - 10, 250, { input_tokens: 200, cached_input_tokens: 150, output_tokens: 50 }),
  ].map(JSON.stringify).join('\n') + '\n');

  const result = readLiveSessions(null, NOW, { claudeDir, codexDir });
  assert.equal(result.snapshot.window_tokens, 350);
  assert.equal(result.snapshot.window_new_tokens, 200);
  assert.equal(result.snapshot.active_sessions, 2);
  assert.deepEqual(result.snapshot.claude, {
    ok: true, stale: false, error: null, window_tokens: 100,
    window_new_tokens: 100,
    delta_tokens: 0, active_sessions: 1, as_of: NOW - 20,
  });
  assert.equal(result.snapshot.codex.window_tokens, 250);
  assert.equal(result.snapshot.codex.window_new_tokens, 100);
  assert.equal(result.snapshot.codex.delta_tokens, 0);
}));

test('reports only newly observed increases and does not subtract expired sessions', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'a.jsonl');
  writeFileSync(transcript, JSON.stringify(claudeRecord('a', 'ca', NOW - 20, 100)) + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  appendFileSync(transcript, JSON.stringify(claudeRecord('b', 'ca', NOW + 1, 25)) + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 125);
  assert.equal(second.snapshot.claude.delta_tokens, 25);
  const expired = readLiveSessions(second.state, NOW + ACTIVE_WINDOW_SEC + 2, { claudeDir, codexDir });
  assert.equal(expired.snapshot.claude.window_tokens, 0);
  assert.equal(expired.snapshot.claude.delta_tokens, 0);
}));

test('deduplicates shared Claude messages across active forks', () => withLogs(({ claudeDir, codexDir }) => {
  const shared = claudeRecord('shared', 'fork-a', NOW - 10, 100);
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(shared) + '\n');
  writeFileSync(join(claudeDir, 'b.jsonl'), [shared, claudeRecord('unique', 'fork-b', NOW - 5, 20)].map(JSON.stringify).join('\n') + '\n');
  const result = readLiveSessions(null, NOW, { claudeDir, codexDir });
  assert.equal(result.snapshot.claude.window_tokens, 120);
  assert.equal(result.snapshot.claude.active_sessions, 2);
}));

test('file identity keeps duplicate provider metadata as distinct live sessions', () => withLogs(({ claudeDir, codexDir }) => {
  writeFileSync(
    join(claudeDir, 'a.jsonl'),
    JSON.stringify(claudeRecord('claude-a', 'duplicate-metadata', NOW - 10, 10)) + '\n',
  );
  writeFileSync(
    join(claudeDir, 'b.jsonl'),
    JSON.stringify(claudeRecord('claude-b', 'duplicate-metadata', NOW - 5, 20)) + '\n',
  );
  writeFileSync(
    join(codexDir, 'a.jsonl'),
    [codexMeta('duplicate-metadata', NOW - 10), codexCount(NOW - 5, 100)]
      .map(JSON.stringify).join('\n') + '\n',
  );
  writeFileSync(
    join(codexDir, 'b.jsonl'),
    [codexMeta('duplicate-metadata', NOW - 10), codexCount(NOW - 4, 200)]
      .map(JSON.stringify).join('\n') + '\n',
  );

  const result = readLiveSessions(null, NOW, { claudeDir, codexDir });
  assert.equal(result.snapshot.claude.active_sessions, 2);
  assert.equal(result.snapshot.claude.window_tokens, 30);
  assert.equal(result.snapshot.codex.active_sessions, 2);
  assert.equal(result.snapshot.codex.window_tokens, 300);
}));

test('waits for complete lines and resumes from the committed byte offset', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'a.jsonl');
  const line = JSON.stringify(claudeRecord('a', 'ca', NOW, 10));
  writeFileSync(transcript, line);
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  assert.equal(first.snapshot.claude.window_tokens, 0);
  appendFileSync(transcript, '\n');
  const second = readLiveSessions(first.state, NOW, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 10);
  assert.ok(second.state.claude.files[transcript].offset > 0);
}));

test('keeps known session state and marks stale when a file disappears during scanning', () => withLogs(({ claudeDir, codexDir }) => {
  const good = join(claudeDir, 'good.jsonl');
  const disappearing = join(claudeDir, 'disappearing.jsonl');
  writeFileSync(good, JSON.stringify(claudeRecord('good-1', 'good-session', NOW - 20, 10)) + '\n');
  writeFileSync(disappearing, JSON.stringify(claudeRecord('other', 'other-session', NOW - 20, 20)) + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  appendFileSync(good, JSON.stringify(claudeRecord('good-2', 'good-session', NOW + 1, 5)) + '\n');
  const second = readLiveSessions(first.state, NOW + 1, {
    claudeDir, codexDir,
    beforeFile(path) { if (path === disappearing) unlinkSync(path); },
  });
  assert.equal(second.snapshot.claude.window_tokens, 35);
  assert.equal(second.snapshot.claude.delta_tokens, 5);
  assert.equal(second.snapshot.claude.stale, true);
  assert.equal(second.partial, true);
}));

test('rebuilds replaced files without double-counting previously observed deltas', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'replace.jsonl');
  writeFileSync(transcript, JSON.stringify(claudeRecord('shared', 'session-a', NOW - 20, 100)) + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  unlinkSync(transcript);
  const replacement = claudeRecord('unique', 'session-b', NOW + 1, 7);
  replacement.padding = 'x'.repeat(500);
  writeFileSync(transcript, [
    claudeRecord('shared', 'session-b', NOW - 20, 100), replacement,
  ].map(JSON.stringify).join('\n') + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 107);
  assert.equal(second.snapshot.claude.delta_tokens, 7);
}));

test('live scanners reject same-inode same-size interior rewrites before committing', () => withLogs(({ claudeDir, codexDir }) => {
  const claudePath = join(claudeDir, 'rewrite.jsonl');
  const codexPath = join(codexDir, 'rewrite.jsonl');
  const originalClaude = claudeRecord('same-claude', 'same-metadata', NOW - 10, 100);
  const replacementClaude = claudeRecord('same-claude', 'same-metadata', NOW - 10, 200);
  originalClaude.padding = 'x'.repeat(500);
  replacementClaude.padding = 'x'.repeat(500);
  const originalCodexCount = codexCount(NOW - 5, 200);
  const replacementCodexCount = codexCount(NOW - 5, 300);
  originalCodexCount.padding = 'x'.repeat(500);
  replacementCodexCount.padding = 'x'.repeat(500);
  const originalClaudeText = JSON.stringify(originalClaude) + '\n';
  const replacementClaudeText = JSON.stringify(replacementClaude) + '\n';
  const originalCodexText = [codexMeta('same-metadata', NOW - 10), originalCodexCount]
    .map(JSON.stringify).join('\n') + '\n';
  const replacementCodexText = [codexMeta('same-metadata', NOW - 10), replacementCodexCount]
    .map(JSON.stringify).join('\n') + '\n';
  assert.equal(Buffer.byteLength(replacementClaudeText), Buffer.byteLength(originalClaudeText));
  assert.equal(Buffer.byteLength(replacementCodexText), Buffer.byteLength(originalCodexText));
  assert.deepEqual(Buffer.from(replacementClaudeText).subarray(-64), Buffer.from(originalClaudeText).subarray(-64));
  assert.deepEqual(Buffer.from(replacementCodexText).subarray(-64), Buffer.from(originalCodexText).subarray(-64));
  writeFileSync(claudePath, originalClaudeText);
  writeFileSync(codexPath, originalCodexText);
  const rewritten = new Set();

  const result = readLiveSessions(null, NOW, {
    claudeDir,
    codexDir,
    beforeCommit(path) {
      if (rewritten.has(path)) return;
      rewritten.add(path);
      const originalStat = statSync(path);
      if (path === claudePath) {
        writeFileSync(path, replacementClaudeText);
      } else if (path === codexPath) {
        writeFileSync(path, replacementCodexText);
      }
      assert.equal(statSync(path).ino, originalStat.ino);
      assert.equal(statSync(path).size, originalStat.size);
    },
  });

  assert.equal(result.snapshot.claude.window_tokens, 200);
  assert.equal(result.snapshot.codex.window_tokens, 300);
  assert.equal(result.state.claude.files[claudePath].offset, statSync(claudePath).size);
  assert.equal(result.state.codex.files[codexPath].offset, statSync(codexPath).size);
  const following = readLiveSessions(result.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(following.snapshot.claude.window_tokens, 200);
  assert.equal(following.snapshot.codex.window_tokens, 300);
}));

test('live scanner notices a same-size interior rewrite between polls at EOF', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'between-polls.jsonl');
  const original = claudeRecord('same-message', 'same-session', NOW - 10, 100);
  const replacement = claudeRecord('same-message', 'same-session', NOW - 10, 200);
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));
  assert.deepEqual(Buffer.from(replacementText).subarray(-64), Buffer.from(originalText).subarray(-64));
  writeFileSync(transcript, originalText);
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  const firstStat = statSync(transcript);
  writeFileSync(transcript, replacementText);
  const forcedTime = new Date(Date.now() + 2_000);
  utimesSync(transcript, forcedTime, forcedTime);
  assert.equal(statSync(transcript).ino, firstStat.ino);
  assert.equal(statSync(transcript).size, firstStat.size);

  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 200);
  assert.equal(second.snapshot.claude.delta_tokens, 100);
}));

test('live scanner rebuilds a legacy integrity checkpoint once before resuming', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'legacy-integrity.jsonl');
  const original = claudeRecord('same-message', 'same-session', NOW - 10, 100);
  const replacement = claudeRecord('same-message', 'same-session', NOW - 10, 200);
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));
  writeFileSync(transcript, originalText);
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  const legacy = structuredClone(first.state);
  for (const field of ['size', 'mtime_ns', 'ctime_ns', 'prefix_sha256']) {
    delete legacy.claude.files[transcript][field];
  }

  const migrated = readLiveSessions(legacy, NOW + 1, { claudeDir, codexDir });
  assert.equal(migrated.changed, true);
  assert.match(migrated.state.claude.files[transcript].prefix_sha256, /^[a-f0-9]{64}$/);
  const idle = readLiveSessions(migrated.state, NOW + 2, { claudeDir, codexDir });
  assert.equal(idle.changed, false);

  const before = statSync(transcript);
  writeFileSync(transcript, replacementText);
  const forcedTime = new Date(Date.now() + 2_000);
  utimesSync(transcript, forcedTime, forcedTime);
  assert.equal(statSync(transcript).ino, before.ino);
  assert.equal(statSync(transcript).size, before.size);
  const rewritten = readLiveSessions(idle.state, NOW + 3, { claudeDir, codexDir });
  assert.equal(rewritten.snapshot.claude.window_tokens, 200);
}));

test('live scanner rejects a rewritten committed prefix before incremental append', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'rewrite-append.jsonl');
  const original = claudeRecord('same-message', 'same-session', NOW - 10, 100);
  const replacement = claudeRecord('same-message', 'same-session', NOW - 10, 200);
  original.padding = 'x'.repeat(500);
  replacement.padding = 'x'.repeat(500);
  const originalText = JSON.stringify(original) + '\n';
  const replacementText = JSON.stringify(replacement) + '\n';
  assert.equal(Buffer.byteLength(replacementText), Buffer.byteLength(originalText));
  assert.deepEqual(Buffer.from(replacementText).subarray(-64), Buffer.from(originalText).subarray(-64));
  writeFileSync(transcript, originalText);
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  const before = statSync(transcript);

  writeFileSync(transcript, replacementText);
  appendFileSync(transcript, JSON.stringify(claudeRecord(
    'appended-message', 'same-session', NOW + 1, 5,
  )) + '\n');
  assert.equal(statSync(transcript).ino, before.ino);
  assert.ok(statSync(transcript).size > before.size);
  const currentPrefix = readFileSync(transcript).subarray(0, before.size);
  assert.deepEqual(currentPrefix.subarray(-64), Buffer.from(originalText).subarray(-64));

  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 205);
  assert.equal(second.snapshot.claude.delta_tokens, 105);
  const following = readLiveSessions(second.state, NOW + 2, { claudeDir, codexDir });
  assert.equal(following.snapshot.claude.window_tokens, 205);
  assert.equal(following.snapshot.claude.delta_tokens, 0);
}));

test('counts unidentified Claude transcripts as distinct active sessions', () => withLogs(({ claudeDir, codexDir }) => {
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(claudeRecord('a', null, NOW - 10, 10)) + '\n');
  writeFileSync(join(claudeDir, 'b.jsonl'), JSON.stringify(claudeRecord('b', null, NOW - 5, 20)) + '\n');
  const result = readLiveSessions(null, NOW, { claudeDir, codexDir });
  assert.equal(result.snapshot.claude.active_sessions, 2);
}));

test('keeps an unreadable provider unavailable until it has prior state', () => withLogs(({ claudeDir, codexDir }) => {
  const missingClaudeDir = join(claudeDir, 'missing');
  const first = readLiveSessions(null, NOW, { claudeDir: missingClaudeDir, codexDir });
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir: missingClaudeDir, codexDir });
  assert.equal(first.snapshot.claude.ok, false);
  assert.equal(second.snapshot.claude.ok, false);
  assert.equal(second.snapshot.claude.window_tokens, null);
}));

test('keeps the earlier Codex window usage when a later cumulative total decreases', () => withLogs(({ claudeDir, codexDir }) => {
  const rollout = join(codexDir, 'c.jsonl');
  writeFileSync(rollout, [codexMeta('cx', NOW - 10), codexCount(NOW - 5, 100)].map(JSON.stringify).join('\n') + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  appendFileSync(rollout, JSON.stringify(codexCount(NOW + 1, 80)) + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.codex.window_tokens, 100);
  assert.equal(second.snapshot.codex.delta_tokens, 0);
}));

test('reports only the increase when an existing Claude message grows', () => withLogs(({ claudeDir, codexDir }) => {
  const transcript = join(claudeDir, 'a.jsonl');
  writeFileSync(transcript, JSON.stringify(claudeRecord('shared', 'claude-a', NOW - 10, 100)) + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  appendFileSync(transcript, JSON.stringify(claudeRecord('shared', 'claude-a', NOW + 1, 120)) + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 120);
  assert.equal(second.snapshot.claude.delta_tokens, 20);
}));

test('a newly active Claude fork contributes no delta for a shared replay', () => withLogs(({ claudeDir, codexDir }) => {
  const shared = claudeRecord('shared', 'fork-a', NOW - 10, 100);
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(shared) + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  writeFileSync(join(claudeDir, 'b.jsonl'), [
    claudeRecord('shared', 'fork-b', NOW + 1, 100),
    claudeRecord('unique', 'fork-b', NOW + 1, 20),
  ].map(JSON.stringify).join('\n') + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.claude.window_tokens, 120);
  assert.equal(second.snapshot.claude.delta_tokens, 20);
}));

test('reports only the increase when an existing Codex rollout grows', () => withLogs(({ claudeDir, codexDir }) => {
  const rollout = join(codexDir, 'c.jsonl');
  writeFileSync(rollout, [codexMeta('cx', NOW - 10), codexCount(NOW - 5, 100)].map(JSON.stringify).join('\n') + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  appendFileSync(rollout, JSON.stringify(codexCount(NOW + 1, 150)) + '\n');
  const second = readLiveSessions(first.state, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.codex.window_tokens, 150);
  assert.equal(second.snapshot.codex.delta_tokens, 50);
}));

test('migrates a metadata-keyed Codex checkpoint without replaying its cumulative total', () => withLogs(({ claudeDir, codexDir }) => {
  const rollout = join(codexDir, 'c.jsonl');
  writeFileSync(rollout, [
    codexMeta('legacy-metadata', NOW - 10), codexCount(NOW - 5, 100),
  ].map(JSON.stringify).join('\n') + '\n');
  const first = readLiveSessions(null, NOW, { claudeDir, codexDir });
  const legacyState = structuredClone(first.state);
  legacyState.codex.files[rollout].session_id = 'legacy-metadata';
  legacyState.codex.seen = [['legacy-metadata', 100]];

  appendFileSync(rollout, JSON.stringify(codexCount(NOW + 1, 150)) + '\n');
  const second = readLiveSessions(legacyState, NOW + 1, { claudeDir, codexDir });
  assert.equal(second.snapshot.codex.window_tokens, 150);
  assert.equal(second.snapshot.codex.delta_tokens, 50);
  assert.equal(second.state.codex.files[rollout].session_id, rollout);
}));

test('live Claude sessions are counted across every configured transcript root', () => withLogs(({ claudeDir, codexDir }) => {
  const otherRoot = join(claudeDir, '..', 'claude-work');
  mkdirSync(otherRoot, { recursive: true });
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(claudeRecord('personal', 'cp', NOW - 10, 100)) + '\n');
  writeFileSync(join(otherRoot, 'b.jsonl'), JSON.stringify(claudeRecord('work', 'cw', NOW - 5, 25)) + '\n');

  const claudeDirs = [claudeDir, otherRoot];
  const result = readLiveSessions(null, NOW, { claudeDirs, codexDir });
  assert.equal(result.snapshot.claude.window_tokens, 125);
  assert.equal(result.snapshot.claude.active_sessions, 2);

  // The same transcript reachable through two roots is still one session.
  const duplicated = readLiveSessions(null, NOW, {
    claudeDirs: [claudeDir, claudeDir], codexDir,
  });
  assert.equal(duplicated.snapshot.claude.window_tokens, 100);
  assert.equal(duplicated.snapshot.claude.active_sessions, 1);
}));

test('one unreadable Claude root does not make the whole reading unavailable', () => withLogs(({ claudeDir, codexDir }) => {
  writeFileSync(join(claudeDir, 'a.jsonl'), JSON.stringify(claudeRecord('personal', 'cp', NOW - 10, 42)) + '\n');
  const missingRoot = join(claudeDir, '..', 'never-created');

  const partial = readLiveSessions(null, NOW, {
    claudeDirs: [claudeDir, missingRoot], codexDir,
  });
  assert.equal(partial.snapshot.claude.ok, true);
  assert.equal(partial.snapshot.claude.window_tokens, 42);
  assert.equal(partial.snapshot.claude.stale, true);
  assert.equal(partial.partial, true);

  const none = readLiveSessions(null, NOW, {
    claudeDirs: [missingRoot, join(claudeDir, '..', 'also-missing')], codexDir,
  });
  assert.equal(none.snapshot.claude.ok, false);
  assert.equal(none.snapshot.claude.window_tokens, null);
}));
