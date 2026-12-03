import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSpendPayload, readSpendHistory } from '../widget/lib/spend.mjs';
import { runFetch, spendScanDue, SPEND_SCAN_INTERVAL_SEC } from '../widget/fetch.mjs';

function stamp(nowMs, daysAgo) {
  return new Date(nowMs - daysAgo * 86_400_000).toISOString();
}

function writeJsonl(path, records) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function claude(timestamp, { id, requestId, model = 'claude-opus-4-6', cwd, input = 0, output = 0, cached = 0 }) {
  return {
    type: 'assistant',
    timestamp,
    cwd,
    requestId,
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cached,
      },
    },
  };
}

function roots() {
  const dir = mkdtempSync(join(tmpdir(), 'usage-spend-'));
  const projects = join(dir, 'projects');
  const sessions = join(dir, 'sessions');
  mkdirSync(projects);
  mkdirSync(sessions);
  return {
    dir,
    projects,
    sessions,
    options: { projectsDirs: [projects], sessionsDir: sessions },
  };
}

function tokensOf(payload, agent) {
  return payload.days.reduce((sum, day) => sum + day[agent].tokens, 0);
}

test('Claude spend keeps the last snapshot of a message and prices it once', () => {
  const nowMs = Date.now();
  const { dir, projects, options } = roots();
  try {
    writeJsonl(join(projects, 'a.jsonl'), [
      claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 10, cwd: '/work/trees/worktrees/box/usage-widget' }),
      claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 100, input: 1_000_000, cwd: '/work/trees/worktrees/box/usage-widget' }),
      claude(stamp(nowMs, 1), { output: 7 }),
      claude(stamp(nowMs, 1), { output: 8 }),
    ]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    assert.equal(reading.payload.ok, true);
    assert.equal(reading.payload.approximate, false);
    const day = reading.payload.days.find((row) => row.claude.tokens > 0);
    assert.equal(day.claude.output, 115);
    assert.equal(day.claude.uncached, 1_000_000);
    assert.equal(day.claude.usd, 5 + (115 / 1e6) * 25);
    assert.deepEqual(day.projects.map((project) => project.name).sort(), ['unknown', 'usage-widget']);
    assert.equal(day.models[0].model, 'Opus 4.6');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the same Claude message across files keeps the later timestamp', () => {
  const nowMs = Date.now();
  const { dir, projects, options } = roots();
  try {
    writeJsonl(join(projects, 'a.jsonl'), [
      claude(stamp(nowMs, 2), { id: 'm1', requestId: 'r1', output: 50 }),
    ]);
    writeJsonl(join(projects, 'b.jsonl'), [
      claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 80 }),
    ]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    assert.equal(tokensOf(reading.payload, 'claude'), 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an appended transcript is counted once', () => {
  const nowMs = Date.now();
  const { dir, projects, options } = roots();
  const path = join(projects, 'a.jsonl');
  try {
    writeJsonl(path, [claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 1000 })]);
    const first = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    appendFileSync(path, `${JSON.stringify(claude(stamp(nowMs, 0), { id: 'm2', requestId: 'r2', output: 1000 }))}\n`);
    const second = readSpendHistory(first.state, Math.floor(nowMs / 1000), options);
    assert.equal(tokensOf(second.payload, 'claude'), 2000);
    assert.equal(second.state.files[path].messages.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a deleted Claude transcript stays counted at its price, model, and project', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, projects, options } = roots();
  const path = join(projects, 'a.jsonl');
  try {
    writeJsonl(path, [
      claude(stamp(nowMs, 3), { id: 'm1', requestId: 'r1', input: 1_000_000, output: 100, cwd: '/work/usage-widget' }),
      claude(stamp(nowMs, 3), { id: 'm2', requestId: 'r2', output: 900, cwd: '/work/usage-widget' }),
      claude(stamp(nowMs, 1), { id: 'm3', requestId: 'r3', output: 50, model: 'claude-opus-5', cwd: '/work/notes' }),
    ]);
    const first = readSpendHistory(null, nowSec, options);
    rmSync(path);
    const second = readSpendHistory(first.state, nowSec, options);
    assert.equal(second.changed, true);
    assert.deepEqual(second.state.files, {});
    assert.deepEqual(second.payload.days, first.payload.days);
    const third = readSpendHistory(second.state, nowSec, options);
    assert.deepEqual(third.payload.days, first.payload.days);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a deleted Claude message that another file still holds is counted once', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, projects, options } = roots();
  try {
    writeJsonl(join(projects, 'a.jsonl'), [
      claude(stamp(nowMs, 2), { id: 'm1', requestId: 'r1', output: 50 }),
    ]);
    writeJsonl(join(projects, 'b.jsonl'), [
      claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 80 }),
    ]);
    writeJsonl(join(projects, 'c.jsonl'), [
      claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 80 }),
    ]);
    const first = readSpendHistory(null, nowSec, options);
    rmSync(join(projects, 'a.jsonl'));
    const second = readSpendHistory(first.state, nowSec, options);
    assert.equal(tokensOf(second.payload, 'claude'), 80);
    rmSync(join(projects, 'b.jsonl'));
    rmSync(join(projects, 'c.jsonl'));
    const third = readSpendHistory(second.state, nowSec, options);
    assert.equal(tokensOf(third.payload, 'claude'), 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a transcript in a folder that cannot be listed is kept, not folded, and not counted twice', {
  skip: process.getuid?.() === 0 ? 'root can list a mode-000 folder' : false,
}, () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, projects, options } = roots();
  const folder = join(projects, 'box');
  const path = join(folder, 'a.jsonl');
  try {
    writeJsonl(path, [claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 70 })]);
    const first = readSpendHistory(null, nowSec, options);
    chmodSync(folder, 0o000);
    const second = readSpendHistory(first.state, nowSec, options);
    chmodSync(folder, 0o755);
    assert.equal(tokensOf(second.payload, 'claude'), 70);
    assert.deepEqual(second.state.folded, []);
    assert.deepEqual(second.state.files[path], first.state.files[path]);
    const third = readSpendHistory(second.state, nowSec, options);
    assert.equal(tokensOf(third.payload, 'claude'), 70);
  } finally {
    chmodSync(folder, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spend from a deleted transcript leaves once it is older than the year', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, projects, options } = roots();
  const path = join(projects, 'a.jsonl');
  try {
    writeJsonl(path, [claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 70 })]);
    const first = readSpendHistory(null, nowSec, options);
    rmSync(path);
    const second = readSpendHistory(first.state, nowSec, options);
    assert.equal(second.state.folded.length, 1);
    const later = readSpendHistory(second.state, nowSec + 400 * 86_400, options);
    assert.equal(later.changed, true);
    assert.deepEqual(later.state.folded, []);
    assert.equal(tokensOf(later.payload, 'claude'), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('spend from a deleted transcript survives a scanner version change', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, projects, options } = roots();
  const path = join(projects, 'a.jsonl');
  try {
    writeJsonl(path, [claude(stamp(nowMs, 1), { id: 'm1', requestId: 'r1', output: 70 })]);
    const first = readSpendHistory(null, nowSec, options);
    rmSync(path);
    const second = readSpendHistory(first.state, nowSec, options);
    const older = { ...second.state, version: second.state.version - 1 };
    const third = readSpendHistory(older, nowSec, options);
    assert.equal(tokensOf(third.payload, 'claude'), 70);
    assert.deepEqual(third.state.folded, second.state.folded);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a deleted Codex rollout stays counted', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { dir, sessions, options } = roots();
  const path = join(sessions, 'rollout.jsonl');
  try {
    writeJsonl(path, [
      { type: 'session_meta', timestamp: stamp(nowMs, 2), payload: { model: 'gpt-5.6-sol', cwd: '/tmp/notes' } },
      {
        type: 'event_msg',
        timestamp: stamp(nowMs, 2),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 10 },
            total_token_usage: { total_tokens: 1010 },
          },
        },
      },
    ]);
    const first = readSpendHistory(null, nowSec, options);
    rmSync(path);
    const second = readSpendHistory(first.state, nowSec, options);
    assert.equal(tokensOf(second.payload, 'codex'), 1010);
    assert.deepEqual(second.payload.days, first.payload.days);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex caps an opening turn at the cumulative total and skips a repeated delta', () => {
  const nowMs = Date.now();
  const { dir, sessions, options } = roots();
  const path = join(sessions, 'rollout.jsonl');
  const usage = { input_tokens: 800, cached_input_tokens: 100, output_tokens: 100, total_tokens: 900 };
  try {
    writeJsonl(path, [
      { type: 'session_meta', timestamp: stamp(nowMs, 1), payload: { model: 'gpt-5.3-codex', cwd: '/tmp/notes' } },
      {
        type: 'event_msg',
        timestamp: stamp(nowMs, 1),
        payload: {
          type: 'token_count',
          info: { last_token_usage: usage, total_token_usage: { total_tokens: 40 } },
        },
      },
      {
        type: 'event_msg',
        timestamp: stamp(nowMs, 1),
        payload: {
          type: 'token_count',
          info: { last_token_usage: usage, total_token_usage: { total_tokens: 40 } },
        },
      },
    ]);
    const first = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    assert.equal(tokensOf(first.payload, 'codex'), 40);
    assert.equal(first.payload.days.find((row) => row.codex.tokens).projects[0].name, 'notes');
    appendFileSync(path, `${JSON.stringify({
      type: 'event_msg',
      timestamp: stamp(nowMs, 0),
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 0, total_tokens: 10 },
          total_token_usage: { total_tokens: 50 },
        },
      },
    })}\n`);
    const second = readSpendHistory(first.state, Math.floor(nowMs / 1000), options);
    assert.equal(tokensOf(second.payload, 'codex'), 50);
    assert.equal(second.state.files[path].turns.length, 2);
    assert.equal(second.state.files[path].model, 'gpt-5.3-codex');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GPT-6 Sol is priced at its list rate', () => {
  const nowMs = Date.now();
  const { dir, sessions, options } = roots();
  try {
    writeJsonl(join(sessions, 'rollout.jsonl'), [
      { type: 'session_meta', timestamp: stamp(nowMs, 0), payload: { model: 'gpt-6-sol', cwd: '/tmp/notes' } },
      {
        type: 'event_msg',
        timestamp: stamp(nowMs, 0),
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1_000_000,
              cached_input_tokens: 0,
              output_tokens: 1_000_000,
              total_tokens: 2_000_000,
            },
            total_token_usage: { total_tokens: 2_000_000 },
          },
        },
      },
    ]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    const day = reading.payload.days.find((row) => row.codex.tokens);
    assert.equal(reading.payload.approximate, false);
    assert.equal(day.codex.usd, 12);
    assert.equal(day.models[0].model, 'GPT-6 Sol');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('saved GPT-6.1 Sol history uses its list rates for current and deleted transcripts', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const turn = {
    t: nowSec * 1000, m: 'gpt-6.1-sol', p: 'notes',
    u: 1_000_000, c: 1_000_000, w5: 0, w1: 0, o: 1_000_000,
  };
  const payload = buildSpendPayload({
    'rollout.jsonl': { agent: 'codex', turns: [turn] },
  }, nowSec, [{ a: 'codex', ...turn }]);
  const day = payload.days.at(-1);

  assert.equal(day.codex.tokens, 6_000_000);
  assert.equal(day.codex.usd, 24.2);
  assert.equal(day.codex.savings, 3.8);
  assert.deepEqual(day.models, [{ agent: 'codex', model: 'GPT-6.1 Sol', usd: 24.2, tokens: 6_000_000 }]);
  assert.deepEqual(day.projects, [{ name: 'notes', usd: 24.2, tokens: 6_000_000 }]);
  assert.equal(payload.approximate, false);
});

test('unknown files older than the window are skipped, and a partial read stays stale', () => {
  const nowMs = Date.now();
  const { dir, projects, sessions, options } = roots();
  const stalePath = join(projects, 'old.jsonl');
  try {
    writeJsonl(stalePath, [claude(stamp(nowMs, 1), { id: 'old', requestId: 'r', output: 5000 })]);
    const old = (nowMs / 1000) - 400 * 86_400;
    utimesSync(stalePath, old, old);
    writeJsonl(join(projects, 'broken.jsonl'), [claude(stamp(nowMs, 0), { id: 'new', requestId: 'r', output: 10 })]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), {
      ...options,
      beforeCommit(path) {
        if (path.endsWith('broken.jsonl')) throw new Error('busy');
      },
    });
    assert.equal(reading.payload.ok, true);
    assert.equal(reading.payload.stale, true);
    assert.equal(tokensOf(reading.payload, 'claude'), 0);
    assert.equal(reading.payload.days.length, 365);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex sessions honor CODEX_HOME', () => {
  const nowMs = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'usage-spend-home-'));
  const home = join(dir, 'codex-home');
  try {
    writeJsonl(join(home, 'sessions', 'a.jsonl'), [{
      type: 'event_msg',
      timestamp: stamp(nowMs, 0),
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 0 },
          total_token_usage: { total_tokens: 10 },
        },
      },
    }]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), {
      projectsDirs: [join(dir, 'missing-projects')],
      env: { CODEX_HOME: home },
    });
    assert.equal(tokensOf(reading.payload, 'codex'), 10);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unknown model is marked approximate', () => {
  const nowMs = Date.now();
  const { dir, projects, options } = roots();
  try {
    writeJsonl(join(projects, 'a.jsonl'), [
      claude(stamp(nowMs, 0), { id: 'm', requestId: 'r', model: 'claude-made-up', output: 10 }),
    ]);
    const reading = readSpendHistory(null, Math.floor(nowMs / 1000), options);
    assert.equal(reading.payload.approximate, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch leaves spend empty unless a reader is injected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-spend-fetch-'));
  const paths = {
    cache: join(dir, 'state.json'),
    claudeScan: join(dir, 'claude.json'),
    codexScan: join(dir, 'codex.json'),
    liveScan: join(dir, 'live.json'),
    remoteLock: join(dir, 'remote.lock'),
  };
  try {
    const out = await runFetch({
      nowSec: Math.floor(Date.now() / 1000),
      paths,
      fetchClaudeImpl: async () => [],
      fetchCodexImpl: async () => ({ ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } }),
      readClaudeMonthlyTokensImpl: () => ({
        tokens: 0, new_tokens: 0, day_tokens: 0, day_new_tokens: 0, as_of: null,
        state: {}, changed: false, partial: false, errors: [],
      }),
      readCodexMonthlyTokensImpl: () => { throw new Error('local Codex scanner unavailable in this test'); },
      readLiveSessionsImpl: () => ({
        snapshot: {
          generated_at: 1, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0,
          active_sessions: 0,
          claude: { ok: true, stale: false, error: null, window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null },
          codex: { ok: true, stale: false, error: null, window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null },
        },
        state: {}, changed: false, partial: false, errors: [],
      }),
      readClaudeAccountImpl: () => null,
    });
    assert.equal(out.spend.ok, false);
    assert.deepEqual(out.spend.days, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch threads extra usage, credit balance, and the spend payload', async () => {
  const nowMs = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'usage-spend-wire-'));
  const projects = join(dir, 'projects');
  const sessions = join(dir, 'sessions');
  mkdirSync(projects);
  mkdirSync(sessions);
  writeJsonl(join(projects, 'a.jsonl'), [
    claude(stamp(nowMs, 0), { id: 'm', requestId: 'r', output: 100 }),
  ]);
  const bars = [{ key: 'weekly', label: 'Weekly', percent: 12, resets_at: null }];
  bars.extra_usage = { used_credits: 640, monthly_limit: 5000 };
  const paths = {
    cache: join(dir, 'state.json'),
    claudeScan: join(dir, 'claude.json'),
    codexScan: join(dir, 'codex.json'),
    liveScan: join(dir, 'live.json'),
    spendScan: join(dir, 'spend.json'),
    remoteLock: join(dir, 'remote.lock'),
  };
  try {
    const out = await runFetch({
      nowSec: Math.floor(nowMs / 1000),
      paths,
      fetchClaudeImpl: async () => bars,
      fetchCodexImpl: async () => ({
        ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 }, credits_balance: 18.2,
      }),
      readClaudeMonthlyTokensImpl: () => ({
        tokens: 0, new_tokens: 0, day_tokens: 0, day_new_tokens: 0, as_of: null,
        state: {}, changed: false, partial: false, errors: [],
      }),
      readCodexMonthlyTokensImpl: () => { throw new Error('local Codex scanner unavailable in this test'); },
      readLiveSessionsImpl: () => ({
        snapshot: {
          generated_at: 1, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0,
          active_sessions: 0,
          claude: { ok: true, stale: false, error: null, window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null },
          codex: { ok: true, stale: false, error: null, window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null },
        },
        state: {}, changed: false, partial: false, errors: [],
      }),
      readClaudeAccountImpl: () => null,
      readSpendHistoryImpl: (previous, nowSec) => readSpendHistory(previous, nowSec, {
        projectsDirs: [projects], sessionsDir: sessions,
      }),
    });
    assert.deepEqual(out.claude.extra_usage, { used_credits: 640, monthly_limit: 5000 });
    assert.equal(out.codex.credits_balance, 18.2);
    assert.equal(out.spend.ok, true);
    assert.equal(tokensOf(out.spend, 'claude'), 100);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch scans spend at most every five minutes unless the checkpoint is gone', async () => {
  assert.equal(SPEND_SCAN_INTERVAL_SEC, 300);
  assert.equal(spendScanDue({
    checkpointPresent: true, spend: { ok: true }, scannedAt: 500, nowSec: 400,
  }), true);
  const dir = mkdtempSync(join(tmpdir(), 'usage-spend-interval-'));
  const paths = {
    cache: join(dir, 'state.json'),
    claudeScan: join(dir, 'claude.json'),
    codexScan: join(dir, 'codex.json'),
    liveScan: join(dir, 'live.json'),
    spendScan: join(dir, 'spend.json'),
    remoteLock: join(dir, 'remote.lock'),
  };
  let scans = 0;
  const payload = {
    ok: true, stale: false, error: null, pricing_as_of: '2026-09-11', approximate: false, days: [],
  };
  const quiet = {
    ok: true, stale: false, error: null,
    window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null,
  };
  const options = (nowSec) => ({
    nowSec,
    paths,
    fetchClaudeImpl: async () => [],
    fetchCodexImpl: async () => ({ ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } }),
    readClaudeMonthlyTokensImpl: () => ({
      tokens: 0, new_tokens: 0, day_tokens: 0, day_new_tokens: 0, as_of: null,
      state: {}, changed: false, partial: false, errors: [],
    }),
    readCodexMonthlyTokensImpl: () => ({
      tokens: 0, new_tokens: 0, day_tokens: 0, day_new_tokens: 0, as_of: null,
      state: {}, changed: false, partial: false, errors: [],
    }),
    readLiveSessionsImpl: () => ({
      snapshot: {
        generated_at: nowSec, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0,
        active_sessions: 0, claude: quiet, codex: quiet,
      },
      state: {}, changed: false, partial: false, errors: [],
    }),
    readClaudeAccountImpl: () => null,
    readSpendHistoryImpl: () => {
      scans += 1;
      return { state: { version: 1 }, payload, changed: true };
    },
  });
  try {
    const start = 1_800_000_000;
    const first = await runFetch(options(start));
    assert.equal(first.spend.ok, true);
    assert.equal(scans, 1);
    await runFetch(options(start + 299));
    assert.equal(scans, 1);
    await runFetch(options(start + 300));
    assert.equal(scans, 2);
    rmSync(paths.spendScan);
    await runFetch(options(start + 301));
    assert.equal(scans, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
