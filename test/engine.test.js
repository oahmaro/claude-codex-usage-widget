import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFetch } from '../widget/fetch.mjs';
import { readCache, updateCache, writeCache } from '../widget/lib/cache.mjs';
import { ClaudeUsageError, fetchClaude, fetchClaudeForLogin } from '../widget/lib/claude.mjs';
import { readLiveSessions } from '../widget/lib/live-sessions.mjs';
import {
  releaseRefreshLock, tryAcquireRefreshLock,
} from '../widget/lib/remote-refresh.mjs';

const fetchModuleUrl = new URL('../widget/fetch.mjs', import.meta.url).href;

function hostileFailureProxy(accessToken, trapCounts) {
  const target = Object.create(null);
  Object.defineProperty(target, 'toString', {
    value() {
      trapCounts.toString += 1;
      throw new Error(`toString leaked ${accessToken}`);
    },
  });
  return new Proxy(target, {
    get() {
      trapCounts.get += 1;
      throw new Error(`get leaked ${accessToken}`);
    },
    getOwnPropertyDescriptor() {
      trapCounts.getOwnPropertyDescriptor += 1;
      throw new Error(`descriptor leaked ${accessToken}`);
    },
    getPrototypeOf() {
      trapCounts.getPrototypeOf += 1;
      throw new Error(`prototype leaked ${accessToken}`);
    },
  });
}

const overlappingScannerScript = String.raw`
import fs from 'node:fs';
const [moduleUrl, pathsJson, coordinationDir, role] = process.argv.slice(1);
const paths = JSON.parse(pathsJson);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
function wait(path) {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path);
    Atomics.wait(sleeper, 0, 0, 10);
  }
}
function metric(tokens, deltaTokens) {
  return {
    ok: true, stale: false, error: null,
    window_tokens: tokens, window_new_tokens: tokens, delta_tokens: deltaTokens,
    active_sessions: tokens > 0 ? 1 : 0, as_of: 1000,
  };
}
function result(state, tokens, deltaTokens, nowSec) {
  const claude = metric(tokens, deltaTokens);
  const codex = metric(0, 0);
  return {
    state, changed: true, partial: false, errors: [],
    snapshot: {
      generated_at: nowSec, active_window_seconds: 900,
      window_tokens: tokens, window_new_tokens: tokens,
      active_sessions: claude.active_sessions, claude, codex,
    },
  };
}
const { runFetch } = await import(moduleUrl);
fs.writeFileSync(coordinationDir + '/started-' + role, '');
await runFetch({
  nowSec: role === 'old' ? 1000 : 1001,
  paths,
  findClaudeLoginsImpl: () => [],
  fetchClaudeImpl: async () => [],
  fetchCodexImpl: async () => ({ ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } }),
  readClaudeMonthlyTokensImpl: () => ({
    tokens: 0, as_of: null, state: {}, changed: false, partial: false, errors: [],
  }),
  readCodexMonthlyTokensImpl: () => { throw new Error('local Codex scanner disabled in child test'); },
  readLiveSessionsImpl: (_previous, nowSec) => {
    if (role === 'old') {
      fs.writeFileSync(coordinationDir + '/old-read', '');
      wait(coordinationDir + '/release-old');
      return result({ version: 1, seen: [] }, 10, 0, nowSec);
    }
    fs.writeFileSync(coordinationDir + '/new-read', '');
    return result({ version: 1, seen: [['five-token-event', 5]] }, 15, 5, nowSec);
  },
});
`;

const revisionOrderingScript = String.raw`
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [moduleUrl, pathsJson, coordinationDir, role] = process.argv.slice(1);
const paths = JSON.parse(pathsJson);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const originalReadFileSync = fs.readFileSync;
const originalWriteFileSync = fs.writeFileSync;
let signaledCacheRead = false;
function wait(path) {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path);
    Atomics.wait(sleeper, 0, 0, 10);
  }
}
fs.readFileSync = function signalInitialCacheRead(target, ...args) {
  const result = originalReadFileSync(target, ...args);
  if (!signaledCacheRead && String(target) === paths.cache) {
    signaledCacheRead = true;
    originalWriteFileSync(coordinationDir + '/cache-read-' + role, '');
  }
  return result;
};
syncBuiltinESMExports();
function metric(tokens) {
  return {
    ok: true, stale: false, error: null,
    window_tokens: tokens, window_new_tokens: tokens, delta_tokens: 0,
    active_sessions: 1, as_of: 1000,
  };
}
function liveResult(tokens) {
  const claude = metric(tokens);
  const codex = { ...metric(0), active_sessions: 0 };
  return {
    state: {}, changed: false, partial: false, errors: [],
    snapshot: {
      generated_at: 1000, active_window_seconds: 900,
      window_tokens: tokens, window_new_tokens: tokens, active_sessions: 1, claude, codex,
    },
  };
}
const { runFetch } = await import(moduleUrl);
const output = await runFetch({
  nowSec: 1000,
  paths,
  findClaudeLoginsImpl: () => [],
  fetchClaudeImpl: role === 'old'
    ? async () => {
        originalWriteFileSync(coordinationDir + '/remote-started', '');
        wait(coordinationDir + '/release-remote');
        return [];
      }
    : async () => { throw new Error('new invocation must not refresh remotely'); },
  fetchCodexImpl: async () => ({
    ok: true, bars: [], stale: false, error: null,
    tokenActivity: { ok: true, tokens: 0, as_of: null },
  }),
  readClaudeMonthlyTokensImpl: () => ({
    tokens: 0, as_of: null, state: {}, changed: false, partial: false, errors: [],
  }),
  readCodexMonthlyTokensImpl: () => { throw new Error('local Codex scanner disabled in child test'); },
  readLiveSessionsImpl: () => {
    if (role === 'old') {
      originalWriteFileSync(coordinationDir + '/old-read', '');
      wait(coordinationDir + '/release-old');
      return liveResult(20);
    }
    originalWriteFileSync(coordinationDir + '/new-read', '');
    wait(coordinationDir + '/allow-new-scan');
    return liveResult(40);
  },
});
originalWriteFileSync(coordinationDir + '/out-' + role + '.json', JSON.stringify(output));
`;

async function waitForPath(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function runScannerChild(paths, coordinationDir, role) {
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', overlappingScannerScript,
    fetchModuleUrl, JSON.stringify(paths), coordinationDir, role,
  ]);
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${role} scanner exited ${code}: ${stderr}`));
    });
  });
}

function runRevisionOrderingChild(paths, coordinationDir, role) {
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', revisionOrderingScript,
    fetchModuleUrl, JSON.stringify(paths), coordinationDir, role,
  ]);
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${role} revision child exited ${code}: ${stderr}`));
    });
  });
}

function makePaths(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    paths: {
      cache: join(dir, 'state.json'),
      claudeScan: join(dir, 'claude-scan.json'),
      codexScan: join(dir, 'codex-scan.json'),
      liveScan: join(dir, 'live-scan.json'),
      remoteLock: join(dir, 'remote.lock'),
    },
  };
}

function liveMetric(overrides = {}) {
  const { tokens: legacyTokens, new_tokens: legacyNewTokens, ...rest } = overrides;
  return {
    ok: true,
    stale: false,
    error: null,
    window_tokens: legacyTokens ?? 0,
    window_new_tokens: legacyNewTokens ?? legacyTokens ?? 0,
    delta_tokens: 0,
    active_sessions: 0,
    as_of: null,
    ...rest,
  };
}

function liveSnapshot(generatedAt, overrides = {}) {
  const claude = overrides.claude ?? liveMetric();
  const codex = overrides.codex ?? liveMetric();
  return {
    generated_at: generatedAt,
    active_window_seconds: 900,
    window_tokens: claude.window_tokens + codex.window_tokens,
    window_new_tokens: claude.window_new_tokens + codex.window_new_tokens,
    active_sessions: claude.active_sessions + codex.active_sessions,
    claude,
    codex,
    ...overrides,
  };
}

function engineOptions(paths, overrides = {}) {
  return {
    paths,
    fetchClaudeImpl: async () => [],
    fetchCodexImpl: async () => ({
      ok: true,
      bars: [],
      stale: false,
      error: null,
      tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
    }),
    readClaudeMonthlyTokensImpl: () => ({
      tokens: 5,
      as_of: '1970-01-01',
      state: {},
      changed: false,
      partial: false,
      errors: [],
    }),
    readCodexMonthlyTokensImpl: () => { throw new Error('local Codex scanner unavailable in this test'); },
    readLiveSessionsImpl: (_state, nowSec) => ({
      snapshot: liveSnapshot(nowSec),
      state: {},
      changed: false,
      partial: false,
      errors: [],
    }),
    // Default to "signed-in account unknown" so these cases keep exercising the
    // single shared Claude block rather than the machine's real ~/.claude.json.
    readClaudeAccountImpl: () => null,
    // Likewise "no other Claude logins on this Mac", so no test reads real profiles.
    findClaudeLoginsImpl: () => [],
    ...overrides,
  };
}

test('Codex plan tag reaches the widget output and clears when no plan is reported', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-plan-');
  let account = 'PRO';
  try {
    const options = engineOptions(paths, {
      fetchCodexImpl: async () => ({
        ok: true, bars: [], stale: false, error: null, account,
        tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
      }),
    });
    const first = await runFetch({ ...options, nowSec: 1000 });
    assert.equal(first.codex.account, 'PRO');

    account = undefined;
    const second = await runFetch({ ...options, nowSec: 2000 });
    assert.equal(second.codex.account, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uses local Codex monthly tokens when the account metric is unavailable', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-local-monthly-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => ({
          ok: true,
          bars: [],
          stale: false,
          error: null,
          tokenActivity: { ok: false, error: 'no daily bucket for 1970-01' },
        }),
        readCodexMonthlyTokensImpl: () => ({
          tokens: 221_127_366,
          new_tokens: 120_000_000,
          day_tokens: 9_876,
          day_new_tokens: 4_321,
          as_of: '1970-01-01',
          state: { version: 1, month: '1970-01', files: {} },
          changed: true,
          partial: false,
          errors: [],
        }),
      }),
      nowSec: 1000,
    });
    assert.deepEqual(out.token_activity.codex, {
      ok: true,
      stale: false,
      error: null,
      month: '1970-01',
      day: '1970-01-01',
      scope: 'local',
      tokens: 221_127_366,
      new_tokens: 120_000_000,
      day_tokens: 9_876,
      day_new_tokens: 4_321,
      as_of: '1970-01-01',
    });
    assert.deepEqual(readCache(paths.codexScan), { version: 1, month: '1970-01', files: {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uses published Codex days with local uncached usage and the current local day', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-account-plus-local-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => ({
          ok: true,
          bars: [],
          stale: false,
          error: null,
          tokenActivity: { ok: true, tokens: 1_000, as_of: '1970-01-01' },
        }),
        readCodexMonthlyTokensImpl: () => ({
          tokens: 200,
          new_tokens: 20,
          day_tokens: 50,
          day_new_tokens: 2,
          as_of: '1970-01-01',
          state: {},
          changed: true,
          partial: false,
          errors: [],
        }),
      }),
      nowSec: 1000,
    });

    assert.deepEqual(out.token_activity.codex, {
      ok: true,
      stale: false,
      error: null,
      month: '1970-01',
      day: '1970-01-01',
      scope: 'account+local',
      tokens: 1_050,
      new_tokens: 20,
      day_tokens: 50,
      day_new_tokens: 2,
      as_of: '1970-01-01',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('replaces an unreported cached Codex month with local tokens before the next remote refresh', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-unreported-cache-');
  writeCache(paths.cache, {
    remote_refresh: { attempted_at: 1000 },
    token_activity: {
      month: '1970-01',
      codex: {
        ok: true,
        stale: true,
        error: 'no daily bucket for 1970-01',
        month: '1970-01',
        scope: 'account',
        tokens: 0,
        as_of: null,
      },
    },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => { throw new Error('remote fetch should be throttled'); },
        readCodexMonthlyTokensImpl: () => ({
          tokens: 55,
          new_tokens: 34,
          as_of: '1970-01-01',
          state: {},
          changed: true,
          partial: false,
          errors: [],
        }),
      }),
      nowSec: 1001,
    });
    assert.deepEqual(out.token_activity.codex, {
      ok: true,
      stale: false,
      error: null,
      month: '1970-01',
      day: '1970-01-01',
      scope: 'local',
      tokens: 55,
      new_tokens: 34,
      day_tokens: null,
      day_new_tokens: null,
      as_of: '1970-01-01',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uses the published Codex account total while keeping local uncached usage', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-prefers-local-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => ({
          ok: true,
          bars: [],
          stale: false,
          error: null,
          tokenActivity: { ok: true, tokens: 17, day_tokens: 3, as_of: '1970-01-01' },
        }),
        readCodexMonthlyTokensImpl: () => ({
          tokens: 23,
          new_tokens: 13,
          day_tokens: 11,
          day_new_tokens: 7,
          as_of: '1970-01-01',
          state: {},
          changed: true,
          partial: false,
          errors: [],
        }),
      }),
      nowSec: 1000,
    });

    assert.deepEqual(out.token_activity.codex, {
      ok: true,
      stale: false,
      error: null,
      month: '1970-01',
      day: '1970-01-01',
      scope: 'account',
      tokens: 17,
      new_tokens: 13,
      day_tokens: 3,
      day_new_tokens: 7,
      as_of: '1970-01-01',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex banked reset credits persist through a remote refresh', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-resets-');
  const resets = { available: 1, expires_at: 2000, title: 'Full reset' };
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => ({
          ok: true,
          bars: [{ key: 'weekly', label: 'Weekly', percent: 6, resets_at: 3000 }],
          stale: false,
          error: null,
          resets,
          tokenActivity: { ok: true, tokens: 17, as_of: '1970-01-01' },
        }),
      }),
      nowSec: 1000,
    });
    const persisted = readCache(paths.cache);
    assert.deepEqual(out.codex.resets, resets);
    assert.deepEqual(persisted.codex.resets, resets);
    assert.equal(JSON.stringify(out).includes('RateLimitResetCredit_'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude limit resets reach the widget output and the cache', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-resets-');
  const resets = {
    available: 1, expires_at: 2000, title: 'Full reset', credits: [{ expires_at: 2000, title: 'Full reset' }],
  };
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => {
          const bars = [{ key: 'weekly', label: 'Weekly', percent: 82, resets_at: 3000 }];
          Object.defineProperty(bars, 'resets', { value: resets, enumerable: false });
          return bars;
        },
      }),
      nowSec: 1000,
    });
    assert.deepEqual(out.claude.resets, resets);
    assert.deepEqual(readCache(paths.cache).claude.resets, resets);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an omitted Claude reset block keeps the last reported reset', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-resets-omitted-');
  const resets = {
    available: 1, expires_at: 2000, title: 'Full reset', credits: [{ expires_at: 2000, title: 'Full reset' }],
  };
  let includeResetProperty = true;
  try {
    const options = engineOptions(paths, {
      fetchClaudeImpl: async () => {
        const bars = [{ key: 'weekly', label: 'Weekly', percent: 82, resets_at: 3000 }];
        if (includeResetProperty) Object.defineProperty(bars, 'resets', { value: resets, enumerable: false });
        return bars;
      },
    });
    assert.deepEqual((await runFetch({ ...options, nowSec: 1000 })).claude.resets, resets);
    includeResetProperty = false;
    assert.deepEqual((await runFetch({ ...options, nowSec: 1200 })).claude.resets, resets);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed Claude refresh keeps the same account last reported reset', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-resets-failure-');
  const account = { id: 'account-with-reset', plan: 'MAX' };
  const resets = {
    available: 1, expires_at: 2000, title: 'Full reset', credits: [{ expires_at: 2000, title: 'Full reset' }],
  };
  let failing = false;
  try {
    const options = engineOptions(paths, {
      readClaudeAccountImpl: () => account,
      fetchClaudeImpl: async () => {
        if (failing) throw new Error('claude token expired — re-auth');
        const bars = [{ key: 'weekly', label: 'Weekly', percent: 82, resets_at: 3000 }];
        Object.defineProperty(bars, 'resets', { value: resets, enumerable: false });
        return bars;
      },
    });
    assert.deepEqual((await runFetch({ ...options, nowSec: 1000 })).claude.resets, resets);
    failing = true;
    const stale = await runFetch({ ...options, nowSec: 1200 });
    assert.equal(stale.claude.stale, true);
    assert.deepEqual(stale.claude.resets, resets);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('falls back to the account Codex metric when the local session scan fails', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-account-fallback-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => ({
          ok: true,
          bars: [],
          stale: false,
          error: null,
          tokenActivity: { ok: true, tokens: 17, day_tokens: 3, as_of: '1970-01-01' },
        }),
        readCodexMonthlyTokensImpl: () => { throw new Error('session files unreadable'); },
      }),
      nowSec: 1000,
    });

    assert.deepEqual(out.token_activity.codex, {
      ok: true,
      stale: false,
      error: null,
      month: '1970-01',
      day: '1970-01-01',
      scope: 'account',
      tokens: 17,
      new_tokens: null,
      day_tokens: 3,
      day_new_tokens: null,
      as_of: '1970-01-01',
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch reads local activity every time and remote providers only when due', async () => {
  const { dir, paths } = makePaths('usage-engine-');
  let claudeCalls = 0;
  let codexCalls = 0;
  let liveCalls = 0;
  const attemptedAtObservedDuringRemoteCalls = [];
  const observeClaims = () => {
    const refresh = JSON.parse(readFileSync(paths.cache, 'utf8')).remote_refresh;
    attemptedAtObservedDuringRemoteCalls.push([
      refresh.claude.attempted_at,
      refresh.codex.attempted_at,
    ]);
  };
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => {
      claudeCalls += 1;
      observeClaims();
      return [];
    },
    fetchCodexImpl: async () => {
      codexCalls += 1;
      return {
        ok: true, bars: [], stale: false,
        tokenActivity: { ok: true, tokens: 10, as_of: '2026-07-17' },
      };
    },
    readClaudeMonthlyTokensImpl: () => ({
      tokens: 5, as_of: '2026-07-17', state: {}, changed: false, partial: false, errors: [],
    }),
    readLiveSessionsImpl: (_state, nowSec) => {
      liveCalls += 1;
      const metric = {
        ok: true, stale: false, error: null,
        window_tokens: 0, window_new_tokens: 0,
        delta_tokens: 0, active_sessions: 0, as_of: null,
      };
      return {
        snapshot: {
          generated_at: nowSec,
          active_window_seconds: 900,
          window_tokens: 0,
          window_new_tokens: 0,
          active_sessions: 0,
          claude: metric,
          codex: metric,
        },
        state: {},
        changed: true,
        partial: false,
        errors: [],
      };
    },
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    await runFetch({ ...options, nowSec: 1003 });
    await runFetch({ ...options, nowSec: 1120 });
    assert.deepEqual(
      { claudeCalls, codexCalls, liveCalls },
      { claudeCalls: 2, codexCalls: 2, liveCalls: 3 },
    );
    assert.deepEqual(attemptedAtObservedDuringRemoteCalls, [[1000, 1000], [1120, 1120]]);
    const persistedRefresh = readCache(paths.cache).remote_refresh;
    assert.equal('attempted_at' in persistedRefresh, false);
    assert.equal(persistedRefresh.claude.next_attempt_at, 1240);
    assert.equal(persistedRefresh.codex.next_attempt_at, 1240);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function claudeRateLimit(retryAfterSec = null) {
  return new ClaudeUsageError(429, {
    retryAfterSec,
    requestId: 'req_limited',
  });
}

test('Claude 429 backs off while Codex continues on its normal cadence', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-backoff-');
  const cachedClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 21, resets_at: 2000 }],
  };
  writeCache(paths.cache, {
    claude: cachedClaude,
    remote_refresh: { attempted_at: 800 },
  });
  let claudeCalls = 0;
  let codexCalls = 0;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => {
      claudeCalls += 1;
      throw claudeRateLimit(600);
    },
    fetchCodexImpl: async () => {
      codexCalls += 1;
      return {
        ok: true, bars: [], stale: false, error: null,
        tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
      };
    },
  });
  try {
    const limited = await runFetch({ ...options, nowSec: 1000 });
    const codexOnly = await runFetch({ ...options, nowSec: 1120 });
    const persisted = readCache(paths.cache);

    assert.deepEqual({ claudeCalls, codexCalls }, { claudeCalls: 1, codexCalls: 2 });
    assert.equal(limited.claude.stale, true);
    assert.equal(limited.claude.error_status, 429);
    assert.equal(limited.claude.retry_at, 1600);
    assert.equal(limited.claude.request_id, 'req_limited');
    assert.deepEqual(limited.claude.bars, cachedClaude.bars);
    assert.equal(codexOnly.claude.retry_at, 1600);
    assert.equal(persisted.remote_refresh.claude.next_attempt_at, 1600);
    assert.equal(persisted.remote_refresh.claude.consecutive_rate_limits, 1);
    assert.equal(persisted.remote_refresh.codex.next_attempt_at, 1240);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('post-commit cache failure cannot settle one remote claim twice', async () => {
  const { dir, paths } = makePaths('usage-engine-post-commit-settlement-');
  const cachedClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 21, resets_at: 2000 }],
  };
  const cachedCodex = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 60, resets_at: 900 }],
  };
  writeCache(paths.cache, {
    claude: cachedClaude,
    codex: cachedCodex,
    remote_refresh: { attempted_at: 800 },
  });
  let committed;
  let finalWrites = 0;
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { throw claudeRateLimit(); },
        fetchCodexImpl: async () => ({
          ok: true,
          stale: false,
          error: null,
          bars: [{ key: 'weekly', label: 'Weekly', percent: 25, resets_at: 2000 }],
          tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
        }),
      }),
      remoteClaimOps: { claimIdFactory: (provider) => `postcommit-${provider}` },
      finalUpdateCacheImpl(path, updater) {
        finalWrites += 1;
        committed = updateCache(path, updater);
        throw new Error('cache chmod failed after committed rename');
      },
      nowSec: 1000,
    });
    const persisted = readCache(paths.cache);

    assert.equal(finalWrites, 1);
    assert.equal(committed.claude.retry_at, 1300);
    assert.equal(out.claude.retry_at, 1300);
    assert.equal(persisted.claude.retry_at, 1300);
    assert.equal(persisted.remote_refresh.claude.next_attempt_at, 1300);
    assert.equal(persisted.remote_refresh.claude.consecutive_rate_limits, 1);
    assert.equal(persisted.remote_refresh.claude.settled_at, 1000);
    assert.equal(persisted.remote_refresh.claude.claim_id, 'postcommit-claude');
    assert.equal(persisted.remote_refresh.claude.settled_claim_id, 'postcommit-claude');
    assert.equal(persisted.remote_refresh.codex.next_attempt_at, 1120);
    assert.equal(persisted.remote_refresh.codex.settled_at, 1000);
    assert.equal(persisted.remote_refresh.codex.claim_id, 'postcommit-codex');
    assert.equal(persisted.remote_refresh.codex.settled_claim_id, 'postcommit-codex');
    assert.deepEqual(out.claude, committed.claude);
    assert.deepEqual(out.codex, committed.codex);
    assert.deepEqual(out.token_activity.codex, committed.token_activity.codex);
    assert.deepEqual(persisted.codex, committed.codex);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('same-timestamp replacement claim fences a late remote result by identity', async () => {
  const { dir, paths } = makePaths('usage-engine-same-time-claim-');
  const initialClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 10, resets_at: 2000 }],
  };
  const replacementClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 70, resets_at: 3000 }],
  };
  writeCache(paths.cache, {
    claude: initialClaude,
    remote_refresh: { attempted_at: 800 },
  });
  let releaseRemote;
  let markRemoteStarted;
  const remoteStarted = new Promise((resolve) => { markRemoteStarted = resolve; });
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
  try {
    const late = runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => {
          markRemoteStarted();
          await remoteGate;
          return [{ key: 'weekly', label: 'Weekly', percent: 20, resets_at: 2500 }];
        },
      }),
      remoteClaimOps: { claimIdFactory: (provider) => `old-${provider}` },
      nowSec: 1000,
    });
    await remoteStarted;
    const oldClaimId = readCache(paths.cache).remote_refresh.claude.claim_id;
    updateCache(paths.cache, (current) => ({
      ...current,
      claude: replacementClaude,
      remote_refresh: {
        ...current.remote_refresh,
        claude: {
          ...current.remote_refresh.claude,
          attempted_at: 1000,
          next_attempt_at: 1120,
          settled_at: null,
          claim_id: 'replacement-claude',
          settled_claim_id: null,
        },
      },
    }));
    releaseRemote();
    const out = await late;
    const persisted = readCache(paths.cache);

    assert.equal(oldClaimId, 'old-claude');
    assert.deepEqual(out.claude, replacementClaude);
    assert.deepEqual(persisted.claude, replacementClaude);
    assert.equal(persisted.remote_refresh.claude.attempted_at, 1000);
    assert.equal(persisted.remote_refresh.claude.claim_id, 'replacement-claude');
    assert.equal(persisted.remote_refresh.claude.settled_claim_id, null);
    assert.equal(persisted.remote_refresh.codex.claim_id, 'old-codex');
    assert.equal(persisted.remote_refresh.codex.settled_claim_id, 'old-codex');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('delayed providers settle independent schedules from response completion time', async () => {
  const { dir, paths } = makePaths('usage-engine-provider-completion-clock-');
  const cachedClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 21, resets_at: 2000 }],
  };
  writeCache(paths.cache, {
    claude: cachedClaude,
    remote_refresh: { attempted_at: 800 },
  });
  const providerFinished = { claude: false, codex: false };
  const completionClockCalls = [];
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => {
          assert.equal(existsSync(paths.remoteLock), false);
          await Promise.resolve();
          providerFinished.claude = true;
          throw claudeRateLimit(30);
        },
        fetchCodexImpl: async () => {
          assert.equal(existsSync(paths.remoteLock), false);
          await Promise.resolve();
          providerFinished.codex = true;
          return {
            ok: true, bars: [], stale: false, error: null,
            tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
          };
        },
      }),
      completionNowSecImpl: (provider) => {
        assert.equal(providerFinished[provider], true);
        completionClockCalls.push(provider);
        return provider === 'claude' ? 1009 : 1004;
      },
      nowSec: 1000,
    });
    const refresh = readCache(paths.cache).remote_refresh;

    assert.deepEqual(completionClockCalls.sort(), ['claude', 'codex']);
    assert.equal(out.claude.retry_at, 1039);
    assert.equal(refresh.claude.attempted_at, 1000);
    assert.equal(refresh.claude.next_attempt_at, 1039);
    assert.equal(refresh.codex.attempted_at, 1000);
    assert.equal(refresh.codex.next_attempt_at, 1124);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('remote failure adapters never reflect hostile thrown objects', async () => {
  const { dir, paths } = makePaths('usage-engine-hostile-remote-failures-');
  const accessToken = 'oauth-direct-proxy-secret-204';
  const trapCounts = {
    claude: { get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0 },
    codex: { get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0 },
  };
  const claudeFailure = hostileFailureProxy(accessToken, trapCounts.claude);
  const codexFailure = hostileFailureProxy(accessToken, trapCounts.codex);
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { throw claudeFailure; },
        fetchCodexImpl: async () => { throw codexFailure; },
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');

    assert.deepEqual(trapCounts, {
      claude: { get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0 },
      codex: { get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0 },
    });
    assert.equal(out.claude.error, 'claude usage request failed');
    assert.equal(out.codex.error, 'codex usage request failed');
    assert.equal(out.token_activity.codex.error, 'codex usage request failed');
    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('remote failure adapters never read thrown message getters', async () => {
  const { dir, paths } = makePaths('usage-engine-getter-remote-failures-');
  const accessToken = 'oauth-direct-getter-secret-426';
  const getterReads = { claude: 0, codex: 0 };
  const getterFailure = (provider) => {
    const failure = {};
    Object.defineProperty(failure, 'message', {
      get() {
        getterReads[provider] += 1;
        throw new Error(`${provider} getter leaked ${accessToken}`);
      },
    });
    return failure;
  };
  const claudeFailure = getterFailure('claude');
  const codexFailure = getterFailure('codex');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { throw claudeFailure; },
        fetchCodexImpl: async () => { throw codexFailure; },
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');

    assert.deepEqual(getterReads, { claude: 0, codex: 0 });
    assert.equal(out.claude.error, 'claude usage request failed');
    assert.equal(out.codex.error, 'codex usage request failed');
    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('remote failure adapters do not persist token-bearing native Errors', async () => {
  const { dir, paths } = makePaths('usage-engine-native-remote-failures-');
  const accessToken = 'oauth-direct-native-secret-315';
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => {
          throw new Error(`Claude leaked ${accessToken}`, { cause: accessToken });
        },
        fetchCodexImpl: async () => {
          throw new Error(`Codex leaked ${accessToken}`, { cause: accessToken });
        },
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');

    assert.equal(out.claude.error, 'claude usage request failed');
    assert.equal(out.codex.error, 'codex usage request failed');
    assert.equal(out.token_activity.codex.error, 'codex usage request failed');
    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('polluted prototypes cannot fabricate trusted Claude diagnostics or backoff', async () => {
  const { dir, paths } = makePaths('usage-engine-prototype-pollution-');
  const keys = ['error_status', 'retry_after_sec', 'request_id'];
  const previous = new Map(keys.map((key) => [
    key, Object.getOwnPropertyDescriptor(Object.prototype, key),
  ]));
  const accessToken = 'oauth-prototype-engine-secret-648';
  let getterReads = 0;
  Object.defineProperties(Object.prototype, {
    error_status: { configurable: true, value: 429 },
    retry_after_sec: { configurable: true, value: 600 },
    request_id: {
      configurable: true,
      get() { getterReads += 1; return `req_${accessToken}`; },
    },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: () => fetchClaude({ token: {} }),
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');
    const persisted = JSON.parse(persistedText);

    assert.equal(getterReads, 0);
    assert.equal(Object.hasOwn(out.claude, 'error_status'), false);
    assert.equal(Object.hasOwn(out.claude, 'retry_at'), false);
    assert.equal(Object.hasOwn(out.claude, 'request_id'), false);
    assert.equal(Object.hasOwn(persisted.claude, 'error_status'), false);
    assert.equal(Object.hasOwn(persisted.claude, 'retry_at'), false);
    assert.equal(Object.hasOwn(persisted.claude, 'request_id'), false);
    assert.equal(persisted.remote_refresh.claude.next_attempt_at, 1120);
    assert.equal(persistedText.includes(accessToken), false);
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
      else delete Object.prototype[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('counterfeit Claude diagnostics remain generic and use normal cadence', async () => {
  const { dir, paths } = makePaths('usage-engine-counterfeit-claude-failure-');
  const counterfeit = {
    status: 429,
    retryAfterSec: 600,
    requestId: 'req_counterfeit',
    message: 'counterfeit rate limit',
  };
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { throw counterfeit; },
      }),
      nowSec: 1000,
    });
    const refresh = readCache(paths.cache).remote_refresh;

    assert.deepEqual(out.claude, {
      ok: false, stale: false, error: 'claude usage request failed', bars: [],
    });
    assert.equal(refresh.claude.next_attempt_at, 1120);
    assert.equal(refresh.claude.consecutive_rate_limits, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex primitive thrown strings are bounded in output and cache', async () => {
  const { dir, paths } = makePaths('usage-engine-bounded-codex-failure-');
  const message = 'c'.repeat(1000);
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchCodexImpl: async () => { throw message; },
      }),
      nowSec: 1000,
    });
    const persisted = readCache(paths.cache);

    assert.equal(out.codex.error, 'c'.repeat(240));
    assert.equal(out.codex.error.length, 240);
    assert.equal(out.token_activity.codex.error, 'c'.repeat(240));
    assert.equal(persisted.codex.error, 'c'.repeat(240));
    assert.equal(persisted.token_activity.codex.error, 'c'.repeat(240));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude response diagnostics cannot persist an echoed OAuth token', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-redaction-');
  const accessToken = 'oauth-cache-secret-456';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    error: {
      type: `permission_${accessToken}_error`,
      message: `Denied ${accessToken}; safe reason remains`,
    },
    request_id: `body_${accessToken}`,
  }), {
    status: 403,
    headers: { 'request-id': `req_${accessToken}_safe` },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');
    const persisted = JSON.parse(persistedText);

    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
    assert.equal(out.claude.error_status, 403);
    assert.match(out.claude.error, /^claude usage HTTP 403: Denied .*; safe reason remains$/);
    assert.match(out.claude.request_id, /^req_.*_safe$/);
    assert.deepEqual(persisted.claude, out.claude);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('successful Claude response labels cannot persist an echoed OAuth token', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-success-redaction-');
  const accessToken = 'oauth-success-cache-secret-987';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    limits: [
      { kind: 'session', group: 'session', percent: 10 },
      { kind: 'weekly_all', group: 'weekly', percent: 20 },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 30,
        scope: { model: { display_name: `Useful ${accessToken} model` } },
      },
    ],
  }));
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');
    const persisted = JSON.parse(persistedText);

    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
    assert.equal(out.claude.ok, true);
    assert.equal(out.claude.bars[2].label, 'Useful  model');
    assert.deepEqual(persisted.claude, out.claude);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('object-valued Claude response labels cannot reach output or cache', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-object-label-');
  const accessToken = 'oauth-object-label-cache-secret-468';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    limits: [
      { kind: 'session', group: 'session', percent: 'not-a-number' },
      { kind: 'weekly_all', group: 'weekly', percent: 20 },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 30,
        scope: { model: { display_name: { nested: accessToken } } },
      },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 40,
        scope: { model: { display_name: accessToken } },
      },
    ],
  }));
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');
    const persisted = JSON.parse(persistedText);

    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
    assert.deepEqual(out.claude.bars, [
      { key: 'session', label: 'Session', percent: null, resets_at: null },
      { key: 'weekly', label: 'Weekly', percent: 20, resets_at: null },
      { key: 'top', label: 'Usage', percent: 40, resets_at: null },
    ]);
    for (const bar of out.claude.bars) {
      assert.deepEqual(Object.keys(bar), ['key', 'label', 'percent', 'resets_at']);
      assert.equal(typeof bar.key, 'string');
      assert.equal(typeof bar.label, 'string');
      assert.equal(bar.percent === null || Number.isFinite(bar.percent), true);
      assert.equal(bar.resets_at === null || Number.isFinite(bar.resets_at), true);
    }
    assert.deepEqual(persisted.claude, out.claude);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude fetch and parse failures cannot persist an echoed OAuth token', async () => {
  const accessToken = 'oauth-failure-cache-secret-852';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const cases = [
    {
      prefix: 'usage-engine-claude-fetch-redaction-',
      fetchImpl: async () => {
        throw `fetch failed ${accessToken}; safe fetch context`;
      },
      safeContext: 'safe fetch context',
    },
    {
      prefix: 'usage-engine-claude-parse-redaction-',
      fetchImpl: async () => ({
        ok: true,
        json: async () => { throw `parse failed ${accessToken}; safe parse context`; },
      }),
      safeContext: 'safe parse context',
    },
  ];

  for (const { prefix, fetchImpl, safeContext } of cases) {
    const { dir, paths } = makePaths(prefix);
    try {
      const out = await runFetch({
        ...engineOptions(paths, {
          fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
        }),
        nowSec: 1000,
      });
      const persistedText = readFileSync(paths.cache, 'utf8');
      const persisted = JSON.parse(persistedText);

      assert.equal(JSON.stringify(out).includes(accessToken), false);
      assert.equal(persistedText.includes(accessToken), false);
      assert.match(out.claude.error, new RegExp(`${safeContext}$`));
      assert.deepEqual(persisted.claude, out.claude);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('native Error Claude failures degrade generically in output and cache', async () => {
  const accessToken = 'oauth-native-error-cache-secret-753';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const cases = [
    {
      stage: 'fetch',
      fetchImpl: async () => {
        throw new Error(`fetch failed ${accessToken}`, { cause: { nested: accessToken } });
      },
    },
    {
      stage: 'parse',
      fetchImpl: async () => ({
        ok: true,
        json: async () => {
          throw new Error(`parse failed ${accessToken}`, { cause: { nested: accessToken } });
        },
      }),
    },
  ];

  for (const { stage, fetchImpl } of cases) {
    const { dir, paths } = makePaths(`usage-engine-claude-native-error-${stage}-`);
    try {
      const out = await runFetch({
        ...engineOptions(paths, {
          fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
        }),
        nowSec: 1000,
      });
      const persistedText = readFileSync(paths.cache, 'utf8');
      const persisted = JSON.parse(persistedText);

      assert.equal(out.claude.error, 'claude usage request failed');
      assert.equal(JSON.stringify(out).includes(accessToken), false);
      assert.equal(persistedText.includes(accessToken), false);
      assert.deepEqual(persisted.claude, out.claude);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('hostile Claude failure getters cannot leak into output or cache', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-getter-redaction-');
  const accessToken = 'oauth-getter-cache-secret-369';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  let getterReads = 0;
  const hostileFailure = {};
  Object.defineProperty(hostileFailure, 'message', {
    get() {
      getterReads += 1;
      if (getterReads === 1) return 'apparently safe';
      throw new Error(`getter leaked ${accessToken}`);
    },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: () => fetchClaude({
          token,
          fetchImpl: async () => { throw hostileFailure; },
        }),
      }),
      nowSec: 1000,
    });
    const persistedText = readFileSync(paths.cache, 'utf8');
    const persisted = JSON.parse(persistedText);

    assert.equal(getterReads, 0);
    assert.equal(JSON.stringify(out).includes(accessToken), false);
    assert.equal(persistedText.includes(accessToken), false);
    assert.equal(out.claude.error, 'claude usage request failed');
    assert.deepEqual(persisted.claude, out.claude);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Proxy Claude failures trigger no reflection and cannot reach output or cache', async () => {
  const accessToken = 'oauth-proxy-cache-secret-579';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };

  for (const stage of ['fetch', 'parse']) {
    const { dir, paths } = makePaths(`usage-engine-claude-proxy-${stage}-`);
    const trapCounts = {
      get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
    };
    const hostileFailure = hostileFailureProxy(accessToken, trapCounts);
    const fetchImpl = stage === 'fetch'
      ? async () => { throw hostileFailure; }
      : async () => ({
        ok: true,
        json: async () => { throw hostileFailure; },
      });
    try {
      const out = await runFetch({
        ...engineOptions(paths, {
          fetchClaudeImpl: () => fetchClaude({ token, fetchImpl }),
        }),
        nowSec: 1000,
      });
      const persistedText = readFileSync(paths.cache, 'utf8');
      const persisted = JSON.parse(persistedText);

      assert.deepEqual(trapCounts, {
        get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
      });
      assert.equal(JSON.stringify(out).includes(accessToken), false);
      assert.equal(persistedText.includes(accessToken), false);
      assert.equal(out.claude.error, 'claude usage request failed');
      assert.deepEqual(persisted.claude, out.claude);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('successful Claude retry clears diagnostics and backoff count', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-recovery-');
  const bars = [{ key: 'weekly', label: 'Weekly', percent: 22, resets_at: 3000 }];
  writeCache(paths.cache, {
    claude: {
      ok: true, stale: true, error: 'Claude usage is rate limited', error_status: 429,
      retry_at: 1600, request_id: 'req_old', bars,
    },
    remote_refresh: {
      claude: { attempted_at: 1000, next_attempt_at: 1600, consecutive_rate_limits: 1 },
      codex: { attempted_at: 1480, next_attempt_at: 1600 },
    },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, { fetchClaudeImpl: async () => bars }),
      nowSec: 1600,
    });
    const persisted = readCache(paths.cache);
    assert.deepEqual(out.claude, { ok: true, stale: false, error: null, bars });
    assert.equal(persisted.remote_refresh.claude.consecutive_rate_limits, 0);
    assert.equal(persisted.remote_refresh.claude.next_attempt_at, 1720);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent due invocations call each remote provider once', async () => {
  const { dir, paths } = makePaths('usage-engine-remote-contenders-');
  let claudeCalls = 0;
  let codexCalls = 0;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => { claudeCalls += 1; return []; },
    fetchCodexImpl: async () => {
      codexCalls += 1;
      return { ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } };
    },
  });
  try {
    await Promise.all([
      runFetch({ ...options, nowSec: 1000 }),
      runFetch({ ...options, nowSec: 1000 }),
    ]);
    assert.deepEqual({ claudeCalls, codexCalls }, { claudeCalls: 1, codexCalls: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function claimFailureCache() {
  return {
    claude: {
      ok: true, stale: false, error: null,
      bars: [{ key: 'weekly', label: 'Weekly', percent: 31, resets_at: 2000 }],
    },
    codex: {
      ok: true, stale: false, error: null,
      bars: [{ key: 'weekly', label: 'Weekly', percent: 41, resets_at: 2000 }],
    },
    token_activity: {
      month: '1970-01',
      codex: {
        ok: true, stale: false, error: null, month: '1970-01', scope: 'account',
        tokens: 77, new_tokens: null,
        day: '1970-01-01', day_tokens: null, day_new_tokens: null,
        as_of: '1970-01-01',
      },
    },
    remote_refresh: { attempted_at: 800 },
  };
}

async function assertClaimFailureKeepsCache({ prefix, remoteClaimOps }) {
  const { dir, paths } = makePaths(prefix);
  const cached = claimFailureCache();
  writeCache(paths.cache, cached);
  let claudeCalls = 0;
  let codexCalls = 0;
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { claudeCalls += 1; return []; },
        fetchCodexImpl: async () => {
          codexCalls += 1;
          return { ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } };
        },
      }),
      remoteClaimOps,
      nowSec: 1000,
    });

    assert.deepEqual({ claudeCalls, codexCalls }, { claudeCalls: 0, codexCalls: 0 });
    assert.deepEqual(out.claude, cached.claude);
    assert.deepEqual(out.codex, cached.codex);
    assert.deepEqual(out.token_activity.codex, cached.token_activity.codex);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('refresh-lock acquisition failure skips providers and keeps cached data', async () => {
  await assertClaimFailureKeepsCache({
    prefix: 'usage-engine-claim-acquire-failure-',
    remoteClaimOps: {
      tryAcquireRefreshLockImpl: () => { throw new Error('refresh lock unavailable'); },
    },
  });
});

test('remote claim write failure skips providers and keeps cached data', async () => {
  await assertClaimFailureKeepsCache({
    prefix: 'usage-engine-claim-write-failure-',
    remoteClaimOps: {
      updateCacheImpl: () => { throw new Error('claim cache write failed'); },
    },
  });
});

test('refresh-lock release failure skips providers and keeps cached data', async () => {
  await assertClaimFailureKeepsCache({
    prefix: 'usage-engine-claim-release-failure-',
    remoteClaimOps: {
      releaseRefreshLockImpl: () => { throw new Error('refresh lock release failed'); },
    },
  });
});

test('lease loser preserves a remote attempt written after its startup cache read', async () => {
  const { dir, paths } = makePaths('usage-engine-lost-update-');
  const lease = tryAcquireRefreshLock(paths.remoteLock, 1000);
  let providerCalls = 0;
  assert.ok(lease);
  try {
    await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { providerCalls += 1; return []; },
        fetchCodexImpl: async () => {
          providerCalls += 1;
          return { ok: true, bars: [], stale: false, error: null };
        },
        readLiveSessionsImpl: (_state, nowSec) => {
          writeCache(paths.cache, { remote_refresh: { attempted_at: 1000 } });
          return {
            snapshot: liveSnapshot(nowSec),
            state: {},
            changed: false,
            partial: false,
            errors: [],
          };
        },
      }),
      nowSec: 1000,
    });

    assert.equal(providerCalls, 0);
    assert.equal(readCache(paths.cache).remote_refresh.claude.attempted_at, 1000);
    assert.equal(readCache(paths.cache).remote_refresh.codex.attempted_at, 1000);
  } finally {
    releaseRefreshLock(lease);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live-reader failure marks a cached snapshot stale without losing values', async () => {
  const { dir, paths } = makePaths('usage-engine-live-stale-');
  const cachedLive = liveSnapshot(999, {
    claude: liveMetric({ tokens: 10, delta_tokens: 1, active_sessions: 1, as_of: 998 }),
    codex: liveMetric({ tokens: 20, delta_tokens: 2, active_sessions: 1, as_of: 999 }),
  });
  writeCache(paths.cache, {
    remote_refresh: { attempted_at: 1000 },
    live_sessions: cachedLive,
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: () => { throw new Error('live scan failed'); },
      }),
      nowSec: 1001,
    });
    const expected = {
      ...cachedLive,
      claude: {
        ...cachedLive.claude, stale: true, error: 'live scan failed', delta_tokens: 0,
      },
      codex: {
        ...cachedLive.codex, stale: true, error: 'live scan failed', delta_tokens: 0,
      },
    };

    assert.deepEqual(out.live_sessions, expected);
    assert.deepEqual(readCache(paths.cache).live_sessions, expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live-reader failure without cache returns a complete unavailable snapshot', async () => {
  const { dir, paths } = makePaths('usage-engine-live-unavailable-');
  const lease = tryAcquireRefreshLock(paths.remoteLock, 1000);
  assert.ok(lease);
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: () => { throw new Error('live scan failed'); },
      }),
      nowSec: 1000,
    });
    const unavailable = {
      ok: false,
      stale: true,
      error: 'live scan failed',
      window_tokens: null,
      window_new_tokens: null,
      delta_tokens: 0,
      active_sessions: 0,
      as_of: null,
    };

    assert.deepEqual(out.live_sessions, {
      generated_at: 1000,
      active_window_seconds: 900,
      window_tokens: 0,
      window_new_tokens: 0,
      active_sessions: 0,
      claude: unavailable,
      codex: unavailable,
    });
  } finally {
    releaseRefreshLock(lease);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider failures resolve and persist stale cached provider data', async () => {
  const { dir, paths } = makePaths('usage-engine-provider-failure-');
  const claude = {
    ok: true,
    stale: false,
    error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 20, resets_at: 2000 }],
  };
  const codex = {
    ok: true,
    stale: false,
    error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 30, resets_at: 2000 }],
  };
  const codexActivity = {
    ok: true,
    stale: false,
    error: null,
    month: '1970-01',
    scope: 'account',
    tokens: 99,
    as_of: '1970-01-01',
  };
  writeCache(paths.cache, {
    claude,
    codex,
    token_activity: { month: '1970-01', codex: codexActivity },
    remote_refresh: { attempted_at: 800 },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { throw new Error('Claude request failed'); },
        fetchCodexImpl: async () => { throw new Error('Codex request failed'); },
      }),
      nowSec: 1000,
    });
    const expectedClaude = { ...claude, stale: true, error: 'claude usage request failed' };
    const expectedCodex = { ...codex, stale: true, error: 'codex usage request failed' };
    const expectedActivity = {
      ...codexActivity, stale: true, error: 'codex usage request failed',
    };
    const persisted = readCache(paths.cache);

    assert.deepEqual(out.claude, expectedClaude);
    assert.deepEqual(out.codex, expectedCodex);
    assert.deepEqual(out.token_activity.codex, expectedActivity);
    assert.deepEqual(persisted.claude, expectedClaude);
    assert.deepEqual(persisted.codex, expectedCodex);
    assert.deepEqual(persisted.token_activity.codex, expectedActivity);
    assert.equal(persisted.remote_refresh.claude.attempted_at, 1000);
    assert.equal(persisted.remote_refresh.codex.attempted_at, 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skipped remote refresh preserves concurrent remote cache and newest live snapshot', async () => {
  const { dir, paths } = makePaths('usage-engine-skipped-refresh-');
  let providerCalls = 0;
  const initialClaude = { ok: true, stale: false, error: null, bars: [] };
  const initialCodex = { ok: true, stale: false, error: null, bars: [] };
  const initialCodexActivity = {
    ok: true, stale: false, error: null, month: '1970-01', scope: 'account',
    tokens: 10, new_tokens: null,
    day: '1970-01-01', day_tokens: null, day_new_tokens: null,
    as_of: '1970-01-01',
  };
  const initialCache = {
    claude: initialClaude,
    codex: initialCodex,
    token_activity: { month: '1970-01', codex: initialCodexActivity },
    remote_refresh: { attempted_at: 950 },
  };
  const latestClaude = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 40, resets_at: 2000 }],
  };
  const latestCodex = {
    ok: true, stale: false, error: null,
    bars: [{ key: 'weekly', label: 'Weekly', percent: 50, resets_at: 2000 }],
  };
  const latestCodexActivity = { ...initialCodexActivity, tokens: 25, as_of: '1970-01-02' };
  const newestLive = liveSnapshot(1001, {
    claude: liveMetric({ tokens: 7, active_sessions: 1, as_of: 1001 }),
  });
  writeCache(paths.cache, initialCache);
  try {
    await runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => { providerCalls += 1; return []; },
        fetchCodexImpl: async () => {
          providerCalls += 1;
          return { ok: true, bars: [], stale: false, error: null };
        },
        readClaudeMonthlyTokensImpl: () => {
          writeCache(paths.cache, {
            ...initialCache,
            claude: latestClaude,
            codex: latestCodex,
            token_activity: { month: '1970-01', codex: latestCodexActivity },
            live_sessions: newestLive,
            remote_refresh: { attempted_at: 1000 },
          });
          return {
            tokens: 5,
            as_of: '1970-01-01',
            state: {},
            changed: false,
            partial: false,
            errors: [],
          };
        },
      }),
      nowSec: 1000,
    });
    const persisted = readCache(paths.cache);

    assert.equal(providerCalls, 0);
    assert.equal(persisted.remote_refresh.claude.attempted_at, 1000);
    assert.equal(persisted.remote_refresh.codex.attempted_at, 1000);
    assert.deepEqual(persisted.claude, latestClaude);
    assert.deepEqual(persisted.codex, latestCodex);
    assert.deepEqual(persisted.token_activity.codex, latestCodexActivity);
    assert.deepEqual(persisted.live_sessions, newestLive);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('late remote owner returns the newer live snapshot persisted by another invocation', async () => {
  const { dir, paths } = makePaths('usage-engine-late-live-');
  let releaseRemote;
  let markRemoteStarted;
  const remoteStarted = new Promise((resolve) => { markRemoteStarted = resolve; });
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
  try {
    const late = runFetch({
      ...engineOptions(paths, {
        fetchClaudeImpl: async () => {
          markRemoteStarted();
          await remoteGate;
          return [];
        },
        readLiveSessionsImpl: (_state, nowSec) => ({
          snapshot: liveSnapshot(nowSec, {
            claude: liveMetric({ tokens: 20, active_sessions: 1, as_of: nowSec }),
          }),
          state: {}, changed: false, partial: false, errors: [],
        }),
      }),
      nowSec: 1000,
    });
    await remoteStarted;
    const newer = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (_state, nowSec) => ({
          snapshot: liveSnapshot(nowSec, {
            claude: liveMetric({ tokens: 40, active_sessions: 1, as_of: nowSec }),
          }),
          state: {}, changed: false, partial: false, errors: [],
        }),
      }),
      nowSec: 1000,
    });
    releaseRemote();
    const lateOut = await late;

    assert.equal(newer.live_sessions.window_tokens, 40);
    assert.equal(lateOut.live_sessions.window_tokens, 40);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('serialized scan generation orders invocations that captured the same cache revision', async () => {
  const { dir, paths } = makePaths('usage-engine-scan-generation-');
  const coordinationDir = join(dir, 'coord');
  mkdirSync(coordinationDir);
  writeCache(paths.cache, {});
  try {
    const old = runRevisionOrderingChild(paths, coordinationDir, 'old');
    await waitForPath(join(coordinationDir, 'old-read'));
    const newer = runRevisionOrderingChild(paths, coordinationDir, 'new');
    await waitForPath(join(coordinationDir, 'cache-read-new'));
    writeFileSync(join(coordinationDir, 'release-old'), '');
    await waitForPath(join(coordinationDir, 'remote-started'));
    await waitForPath(join(coordinationDir, 'new-read'));
    writeFileSync(join(coordinationDir, 'allow-new-scan'), '');
    await newer;
    writeFileSync(join(coordinationDir, 'release-remote'), '');
    await old;

    const newOut = JSON.parse(readFileSync(join(coordinationDir, 'out-new.json'), 'utf8'));
    const oldOut = JSON.parse(readFileSync(join(coordinationDir, 'out-old.json'), 'utf8'));
    assert.equal(newOut.live_sessions.window_tokens, 40);
    assert.equal(oldOut.live_sessions.window_tokens, 40);
    assert.equal(readCache(paths.cache).live_sessions.window_tokens, 40);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('overlapping live checkpoint writers cannot replay a known five-token event', async () => {
  const { dir, paths } = makePaths('usage-engine-live-checkpoint-race-');
  const coordinationDir = join(dir, 'coord');
  mkdirSync(coordinationDir);
  writeCache(paths.cache, { remote_refresh: { attempted_at: 1000 } });
  try {
    const old = runScannerChild(paths, coordinationDir, 'old');
    await waitForPath(join(coordinationDir, 'old-read'));
    const newer = runScannerChild(paths, coordinationDir, 'new');
    await waitForPath(join(coordinationDir, 'started-new'));

    if (existsSync(`${paths.liveScan}.lock`)) {
      writeFileSync(join(coordinationDir, 'release-old'), '');
      await Promise.all([old, newer]);
    } else {
      await waitForPath(join(coordinationDir, 'new-read'));
      await newer;
      writeFileSync(join(coordinationDir, 'release-old'), '');
      await old;
    }

    const following = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (previous, nowSec) => {
          const alreadySeen = new Map(previous?.seen ?? []).has('five-token-event');
          return {
            snapshot: liveSnapshot(nowSec, {
              claude: liveMetric({
                tokens: 15, active_sessions: 1, as_of: nowSec,
                delta_tokens: alreadySeen ? 0 : 5,
              }),
            }),
            state: previous, changed: false, partial: false, errors: [],
          };
        },
      }),
      nowSec: 1002,
    });
    assert.equal(following.live_sessions.claude.delta_tokens, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('live checkpoint write failure keeps the valid current reading', async () => {
  const { dir, paths } = makePaths('usage-engine-live-checkpoint-failure-');
  mkdirSync(paths.liveScan);
  mkdirSync(`${paths.liveScan}.recovery.json`);
  writeCache(paths.cache, { remote_refresh: { attempted_at: 1000 } });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (_state, nowSec) => ({
          snapshot: liveSnapshot(nowSec, {
            claude: liveMetric({ tokens: 33, active_sessions: 1, as_of: nowSec }),
          }),
          state: { valid: true }, changed: true, partial: false, errors: [],
        }),
      }),
      nowSec: 1001,
    });
    assert.equal(out.live_sessions.claude.ok, true);
    assert.equal(out.live_sessions.window_tokens, 33);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed primary live checkpoint recovers state before the next poll', async () => {
  const { dir, paths } = makePaths('usage-engine-live-checkpoint-recovery-');
  const recoveryPath = `${paths.liveScan}.recovery.json`;
  writeCache(paths.liveScan, { seen: [['event', 100]] });
  writeCache(paths.cache, { remote_refresh: { attempted_at: 1000 } });
  let calls = 0;
  const readWithAdvancedState = (previous, nowSec) => {
    calls += 1;
    const previousTokens = new Map(previous?.seen ?? []).get('event') ?? 0;
    if (calls === 1) {
      rmSync(paths.liveScan, { force: true });
      mkdirSync(paths.liveScan);
    }
    return {
      snapshot: liveSnapshot(nowSec, {
        claude: liveMetric({
          tokens: 120,
          delta_tokens: Math.max(0, 120 - previousTokens),
          active_sessions: 1,
          as_of: nowSec,
        }),
      }),
      state: { seen: [['event', 120]] },
      changed: previousTokens !== 120,
      partial: false,
      errors: [],
    };
  };
  try {
    const first = await runFetch({
      ...engineOptions(paths, { readLiveSessionsImpl: readWithAdvancedState }),
      nowSec: 1001,
    });
    const recoveryExisted = existsSync(recoveryPath);
    const recoveryMode = recoveryExisted ? statSync(recoveryPath).mode & 0o777 : null;
    assert.equal(first.live_sessions.window_tokens, 120);
    assert.equal(first.live_sessions.claude.delta_tokens, 20);

    rmSync(paths.liveScan, { recursive: true, force: true });
    const second = await runFetch({
      ...engineOptions(paths, { readLiveSessionsImpl: readWithAdvancedState }),
      nowSec: 1002,
    });
    assert.equal(second.live_sessions.window_tokens, 120);
    assert.equal(second.live_sessions.claude.delta_tokens, 0);
    assert.equal(recoveryExisted, true);
    assert.equal(recoveryMode, 0o600);
    assert.deepEqual(readCache(paths.liveScan).seen, [['event', 120]]);
    assert.equal(readCache(recoveryPath), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('live generation sidecar failure keeps the valid current reading', async () => {
  const { dir, paths } = makePaths('usage-engine-live-generation-failure-');
  mkdirSync(`${paths.liveScan}.generation.json`);
  writeCache(paths.cache, { remote_refresh: { attempted_at: 1000 } });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (_state, nowSec) => ({
          snapshot: liveSnapshot(nowSec, {
            claude: liveMetric({ tokens: 33, active_sessions: 1, as_of: nowSec }),
          }),
          state: { valid: true }, changed: true, partial: false, errors: [],
        }),
      }),
      nowSec: 1001,
    });
    assert.equal(out.live_sessions.claude.ok, true);
    assert.equal(out.live_sessions.window_tokens, 33);
    assert.equal(readCache(paths.cache).live_sessions.window_tokens, 33);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cold unavailable scan retains a valid cached live snapshot without replaying delta', async () => {
  const { dir, paths } = makePaths('usage-engine-cold-unavailable-cache-');
  const cached = liveSnapshot(999, {
    claude: liveMetric({
      tokens: 33, delta_tokens: 5, active_sessions: 1, as_of: 998,
    }),
    codex: liveMetric(),
  });
  writeCache(paths.cache, {
    live_sessions: cached,
    remote_refresh: { attempted_at: 1000 },
  });
  const missingClaude = join(dir, 'missing-claude');
  const missingCodex = join(dir, 'missing-codex');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (previous, nowSec) => readLiveSessions(previous, nowSec, {
          claudeDir: missingClaude,
          codexDir: missingCodex,
        }),
      }),
      nowSec: 1001,
    });
    assert.equal(out.live_sessions.window_tokens, 33);
    assert.equal(out.live_sessions.active_sessions, 1);
    assert.deepEqual(out.live_sessions.claude, {
      ...cached.claude,
      stale: true,
      error: '1 Claude session file(s) could not be read',
      delta_tokens: 0,
    });
    assert.equal(readCache(paths.cache).live_sessions.window_tokens, 33);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('partial live availability keeps current provider and stale cached fallback', async () => {
  const { dir, paths } = makePaths('usage-engine-partial-live-cache-');
  const cached = liveSnapshot(999, {
    claude: liveMetric({ tokens: 33, active_sessions: 1, as_of: 998 }),
    codex: liveMetric({ tokens: 22, delta_tokens: 4, active_sessions: 1, as_of: 997 }),
  });
  writeCache(paths.cache, {
    live_sessions: cached,
    remote_refresh: { attempted_at: 1000 },
  });
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        readLiveSessionsImpl: (_previous, nowSec) => ({
          state: {}, changed: false, partial: true, errors: ['codex unavailable'],
          snapshot: liveSnapshot(nowSec, {
            claude: liveMetric({ tokens: 40, active_sessions: 1, as_of: nowSec }),
            codex: liveMetric({
              ok: false, stale: true, error: 'Codex session files could not be read',
              tokens: null, active_sessions: 0,
            }),
          }),
        }),
      }),
      nowSec: 1001,
    });
    assert.equal(out.live_sessions.window_tokens, 62);
    assert.equal(out.live_sessions.claude.window_tokens, 40);
    assert.deepEqual(out.live_sessions.codex, {
      ...cached.codex,
      stale: true,
      error: 'Codex session files could not be read',
      delta_tokens: 0,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy embedded Claude scan state migrates before the field is removed', async () => {
  const { dir, paths } = makePaths('usage-engine-legacy-scan-');
  const legacy = { version: 7, month: '1970-01', transcript_tokens: 55, files: {} };
  writeCache(paths.cache, {
    remote_refresh: { attempted_at: 1000 }, claude_token_scan: legacy,
  });
  let observedPrevious;
  try {
    await runFetch({
      ...engineOptions(paths, {
        readClaudeMonthlyTokensImpl: (previous) => {
          observedPrevious = previous;
          return {
            tokens: 55, as_of: '1970-01-01', state: legacy,
            changed: false, partial: false, errors: [],
          };
        },
      }),
      nowSec: 1001,
    });
    assert.deepEqual(observedPrevious, legacy);
    assert.deepEqual(readCache(paths.claudeScan), legacy);
    assert.equal('claude_token_scan' in readCache(paths.cache), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed legacy migration keeps the embedded Claude scan state', async () => {
  const { dir, paths } = makePaths('usage-engine-legacy-scan-failure-');
  const legacy = { version: 7, month: '1970-01', transcript_tokens: 55, files: {} };
  mkdirSync(paths.claudeScan);
  writeCache(paths.cache, {
    remote_refresh: { attempted_at: 1000 }, claude_token_scan: legacy,
  });
  try {
    await runFetch({
      ...engineOptions(paths, {
        readClaudeMonthlyTokensImpl: () => ({
          tokens: 55, as_of: '1970-01-01', state: legacy,
          changed: false, partial: false, errors: [],
        }),
      }),
      nowSec: 1001,
    });
    assert.deepEqual(readCache(paths.cache).claude_token_scan, legacy);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const SUBSCRIPTION_ACCOUNT = { id: 'account-subscription', plan: 'MAX' };
const API_BILLED_ACCOUNT = { id: 'account-api-billed', plan: null };
const PLAN_BARS = [
  { key: 'session', label: 'Session', percent: 10, resets_at: 3000 },
  { key: 'weekly', label: 'Weekly', percent: 93, resets_at: 4000 },
];
const NO_PLAN_BARS = [
  { key: 'session', label: 'Session', percent: null, resets_at: null },
  { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
];

test('switching Claude accounts keeps each account own plan bars', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-account-switch-');
  let account = SUBSCRIPTION_ACCOUNT;
  let bars = PLAN_BARS;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => bars,
    readClaudeAccountImpl: () => account,
  });
  try {
    const onPlan = await runFetch({ ...options, nowSec: 1000 });
    assert.deepEqual(onPlan.claude.bars, PLAN_BARS);
    assert.equal(onPlan.claude.account, 'MAX');

    // Sign in to the API-billed account: it reports no plan window at all.
    account = API_BILLED_ACCOUNT;
    bars = NO_PLAN_BARS;
    const onApi = await runFetch({ ...options, nowSec: 1200 });
    assert.deepEqual(onApi.claude.bars, NO_PLAN_BARS);
    assert.equal(onApi.claude.account, 'API');
    assert.equal(onApi.claude.stale, false);

    // The subscription account's real numbers survived, keyed to that account.
    const persisted = readCache(paths.cache);
    assert.deepEqual(persisted.claude_accounts[SUBSCRIPTION_ACCOUNT.id].bars, PLAN_BARS);
    assert.deepEqual(persisted.claude_accounts[API_BILLED_ACCOUNT.id].bars, NO_PLAN_BARS);

    // Switching back restores them rather than showing the other account's state.
    account = SUBSCRIPTION_ACCOUNT;
    bars = PLAN_BARS;
    const back = await runFetch({ ...options, nowSec: 1400 });
    assert.deepEqual(back.claude.bars, PLAN_BARS);
    assert.equal(back.claude.account, 'MAX');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failed Claude refresh falls back to that account own remembered bars', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-account-fallback-');
  let account = SUBSCRIPTION_ACCOUNT;
  let failing = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => {
      if (failing) throw new Error('claude usage request failed');
      return PLAN_BARS;
    },
    readClaudeAccountImpl: () => account,
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });

    // A brand-new account whose first refresh fails must not borrow the
    // subscription account's percentages.
    account = API_BILLED_ACCOUNT;
    failing = true;
    const unseen = await runFetch({ ...options, nowSec: 1200 });
    assert.equal(unseen.claude.ok, false);
    assert.deepEqual(unseen.claude.bars, []);
    assert.equal(JSON.stringify(unseen.claude).includes('93'), false);

    // Once that account has reported, its own bars are what a failure falls back to.
    failing = false;
    await runFetch({ ...options, nowSec: 1400 });
    failing = true;
    const remembered = await runFetch({ ...options, nowSec: 1600 });
    assert.equal(remembered.claude.ok, true);
    assert.equal(remembered.claude.stale, true);
    assert.deepEqual(remembered.claude.bars, PLAN_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bars from a previous account stay visible but flagged stale until the new one reports', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-account-gap-');
  let account = SUBSCRIPTION_ACCOUNT;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => PLAN_BARS,
    readClaudeAccountImpl: () => account,
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });

    // Within the refresh interval no fetch happens, so the switch is known
    // before any reading for the new account exists.
    account = API_BILLED_ACCOUNT;
    const gap = await runFetch({ ...options, nowSec: 1010 });
    assert.equal(gap.claude.stale, true);
    assert.deepEqual(gap.claude.bars, PLAN_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unreadable Claude config keeps the pre-account single-block behaviour', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-account-unknown-');
  let failing = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => {
      if (failing) throw new Error('claude usage request failed');
      return PLAN_BARS;
    },
    readClaudeAccountImpl: () => null,
  });
  try {
    const first = await runFetch({ ...options, nowSec: 1000 });
    assert.deepEqual(first.claude.bars, PLAN_BARS);
    assert.equal('account' in first.claude, false);
    assert.deepEqual({ ...readCache(paths.cache).claude_accounts }, {});

    failing = true;
    const stale = await runFetch({ ...options, nowSec: 1200 });
    assert.equal(stale.claude.ok, true);
    assert.equal(stale.claude.stale, true);
    assert.deepEqual(stale.claude.bars, PLAN_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude is dropped only after an hour of readings with no plan limits', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-dormant-');
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => NO_PLAN_BARS,
    readClaudeAccountImpl: () => API_BILLED_ACCOUNT,
  });
  try {
    const first = await runFetch({ ...options, nowSec: 1000 });
    assert.equal(first.claude.dormant, undefined);

    const midway = await runFetch({ ...options, nowSec: 1000 + 3599 });
    assert.equal(midway.claude.dormant, undefined);

    const settled = await runFetch({ ...options, nowSec: 1000 + 3600 });
    assert.equal(settled.claude.dormant, true);
    // The bars stay in the payload; only the widget stops drawing them.
    assert.deepEqual(settled.claude.bars, NO_PLAN_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Claude reading with plan limits brings it straight back', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-resubscribe-');
  let bars = NO_PLAN_BARS;
  let account = API_BILLED_ACCOUNT;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => bars,
    readClaudeAccountImpl: () => account,
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    const dropped = await runFetch({ ...options, nowSec: 1000 + 3600 });
    assert.equal(dropped.claude.dormant, true);

    bars = PLAN_BARS;
    account = SUBSCRIPTION_ACCOUNT;
    const back = await runFetch({ ...options, nowSec: 1000 + 3720 });
    assert.equal(back.claude.dormant, undefined);
    assert.deepEqual(back.claude.bars, PLAN_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failing Claude refreshes never retire the subscription', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-outage-');
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => { throw new Error('claude usage request failed'); },
    readClaudeAccountImpl: () => SUBSCRIPTION_ACCOUNT,
  });
  try {
    for (const nowSec of [1000, 1000 + 3600, 1000 + 86_400]) {
      const out = await runFetch({ ...options, nowSec });
      assert.equal(out.claude.dormant, undefined);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an outage cannot finish the hour one no-plan reading started', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-outage-clock-');
  let failing = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async () => {
      if (failing) throw new Error('claude usage request failed');
      return NO_PLAN_BARS;
    },
    readClaudeAccountImpl: () => API_BILLED_ACCOUNT,
  });
  try {
    // One no-plan reading starts the clock, then Claude goes unreachable for
    // well past the hold. Silence is not a reading, so Claude stays on screen.
    await runFetch({ ...options, nowSec: 1000 });
    failing = true;
    const during = await runFetch({ ...options, nowSec: 1000 + 3600 });
    assert.equal(during.claude.stale, true);
    assert.equal(during.claude.dormant, undefined);

    // It drops as soon as Claude answers again, without restarting the hour.
    failing = false;
    const answered = await runFetch({ ...options, nowSec: 1000 + 3720 });
    assert.equal(answered.claude.stale, false);
    assert.equal(answered.claude.dormant, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const GMAIL = { id: 'account-gmail', plan: 'MAX' };
const WORK = { id: 'account-work', plan: 'MAX' };
const GMAIL_LOGIN = { ...GMAIL, email: 'you@gmail.com', services: ['Claude Code-credentials'] };
const WORK_LOGIN = { ...WORK, email: 'you@work.example', services: ['Claude Code-credentials-0000abcd'] };
const WORK_BARS = [
  { key: 'session', label: 'Session', percent: 31, resets_at: 3000 },
  { key: 'weekly', label: 'Weekly', percent: 22, resets_at: 4000 },
];
const byLogin = (bars) => async (login) => (login?.id === WORK.id ? WORK_BARS : bars);

test('two Claude logins each get a column, read with their own login', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-');
  const asked = [];
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => { asked.push(login); return byLogin(PLAN_BARS)(login); },
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [
      { ...GMAIL_LOGIN, services: ['Claude Code-credentials', 'Claude Code-credentials-ee953553'] },
      WORK_LOGIN,
    ],
  });
  try {
    const out = await runFetch({ ...options, nowSec: 1000 });
    assert.deepEqual(
      out.claude_logins.map((login) => [login.label, login.email, login.account, login.unreadable]),
      [['Gmail', 'you@gmail.com', 'MAX', false], ['Work', 'you@work.example', 'MAX', false]],
    );
    assert.deepEqual(out.claude_logins[0].bars, PLAN_BARS);
    assert.deepEqual(out.claude_logins[1].bars, WORK_BARS);
    // The single Claude block is still today's: the signed-in account.
    assert.deepEqual(out.claude.bars, PLAN_BARS);
    // Gmail is signed in to two profiles: asked once, with both its logins.
    assert.deepEqual(asked.map((login) => login.id).sort(), [GMAIL.id, WORK.id]);
    assert.equal(asked.find((login) => login.id === GMAIL.id).services.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one Claude login, or an unknown signed-in account, adds no list', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-single-');
  let account = GMAIL;
  const asked = [];
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => { asked.push(login?.id ?? null); return PLAN_BARS; },
    readClaudeAccountImpl: () => account,
    findClaudeLoginsImpl: () => (account ? [GMAIL_LOGIN] : [GMAIL_LOGIN, WORK_LOGIN]),
  });
  try {
    const single = await runFetch({ ...options, nowSec: 1000 });
    assert.equal('claude_logins' in single, false);
    account = null;
    const unknown = await runFetch({ ...options, nowSec: 1200 });
    assert.equal('claude_logins' in unknown, false);
    assert.deepEqual(asked, [GMAIL.id, null]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an expired Claude login keeps its last reading, flagged unreadable', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-expired-');
  let expired = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => {
      if (login?.id === WORK.id && expired) return fetchClaudeForLogin({ services: [] });
      return byLogin(PLAN_BARS)(login);
    },
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [GMAIL_LOGIN, WORK_LOGIN],
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    expired = true;
    const out = await runFetch({ ...options, nowSec: 1200 });
    const work = out.claude_logins[1];
    assert.equal(work.unreadable, true);
    assert.equal(work.stale, true);
    assert.deepEqual(work.bars, WORK_BARS);
    assert.equal(work.last_read_at, 1000);
    assert.equal(out.claude_logins[0].unreadable, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an expired secondary Claude login keeps its last reported reset', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-login-reset-expired-');
  const resets = {
    available: 1, expires_at: 2000, title: 'Full reset', credits: [{ expires_at: 2000, title: 'Full reset' }],
  };
  let expired = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => {
      if (login?.id === WORK.id && expired) return fetchClaudeForLogin({ services: [] });
      const bars = (login?.id === WORK.id ? WORK_BARS : PLAN_BARS).map((bar) => ({ ...bar }));
      if (login?.id === WORK.id) Object.defineProperty(bars, 'resets', { value: resets, enumerable: false });
      return bars;
    },
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [GMAIL_LOGIN, WORK_LOGIN],
  });
  try {
    assert.deepEqual((await runFetch({ ...options, nowSec: 1000 })).claude_logins[1].resets, resets);
    expired = true;
    const work = (await runFetch({ ...options, nowSec: 1200 })).claude_logins[1];
    assert.equal(work.unreadable, true);
    assert.deepEqual(work.resets, resets);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a lone Claude login that expired keeps its last reading and says when it was taken', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-single-expired-');
  let expired = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => (expired ? fetchClaudeForLogin({ services: [] }) : PLAN_BARS),
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [GMAIL_LOGIN],
  });
  try {
    const fresh = await runFetch({ ...options, nowSec: 1000 });
    assert.equal('last_read_at' in fresh.claude, false);
    expired = true;
    const out = await runFetch({ ...options, nowSec: 1200 });
    assert.equal(out.claude.stale, true);
    assert.match(out.claude.error, /re-auth/);
    assert.deepEqual(out.claude.bars, PLAN_BARS);
    assert.equal(out.claude.last_read_at, 1000);
    expired = false;
    const back = await runFetch({ ...options, nowSec: 1400 });
    assert.equal('last_read_at' in back.claude, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an account signed out on this Mac stays for a week, then drops', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-absent-');
  let logins = [GMAIL_LOGIN, WORK_LOGIN];
  const options = engineOptions(paths, {
    fetchClaudeImpl: byLogin(PLAN_BARS),
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => logins,
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    logins = [GMAIL_LOGIN];
    const kept = await runFetch({ ...options, nowSec: 1200 });
    assert.deepEqual(kept.claude_logins.map((login) => [login.label, login.unreadable]), [
      ['Gmail', false], ['Work', true],
    ]);
    const gone = await runFetch({ ...options, nowSec: 1000 + 7 * 86400 + 1 });
    assert.equal('claude_logins' in gone, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one rate-limited Claude login backs off without holding up the other', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-backoff-');
  const calls = { [GMAIL.id]: 0, [WORK.id]: 0 };
  let limited = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => {
      calls[login.id] += 1;
      if (login.id === WORK.id && limited) throw new ClaudeUsageError(429, { retryAfterSec: 300 });
      return byLogin(PLAN_BARS)(login);
    },
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [GMAIL_LOGIN, WORK_LOGIN],
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    limited = true;
    const out = await runFetch({ ...options, nowSec: 1200 });
    assert.equal(out.claude_logins[1].error_status, 429);
    assert.equal(out.claude_logins[1].retry_at, 1500);
    assert.deepEqual(out.claude_logins[1].bars, WORK_BARS);
    assert.deepEqual(calls, { [GMAIL.id]: 2, [WORK.id]: 2 });

    await runFetch({ ...options, nowSec: 1400 });
    assert.deepEqual(calls, { [GMAIL.id]: 3, [WORK.id]: 2 });

    limited = false;
    await runFetch({ ...options, nowSec: 1500 });
    assert.equal(calls[WORK.id], 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('switching accounts with /login never swaps the columns', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-order-');
  let account = GMAIL;
  let logins = [GMAIL_LOGIN];
  const options = engineOptions(paths, {
    fetchClaudeImpl: byLogin(PLAN_BARS),
    readClaudeAccountImpl: () => account,
    findClaudeLoginsImpl: () => logins,
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    logins = [GMAIL_LOGIN, WORK_LOGIN];
    const both = await runFetch({ ...options, nowSec: 1200 });
    assert.deepEqual(both.claude_logins.map((login) => login.label), ['Gmail', 'Work']);

    account = WORK;
    const switched = await runFetch({ ...options, nowSec: 1400 });
    assert.deepEqual(switched.claude_logins.map((login) => login.label), ['Gmail', 'Work']);
    assert.deepEqual(switched.claude_logins[0].bars, PLAN_BARS);
    assert.deepEqual(switched.claude_logins[1].bars, WORK_BARS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Codex drops off once it reports a free plan and comes back on a paid one', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-free-');
  let account = 'PRO';
  let failing = false;
  const options = engineOptions(paths, {
    fetchCodexImpl: async () => {
      if (failing) throw new Error('codex app-server exited: 1');
      return {
        ok: true, bars: [], stale: false, error: null,
        ...(account === undefined ? {} : { account }),
        tokenActivity: { ok: true, tokens: 10, as_of: '1970-01-01' },
      };
    },
  });
  try {
    assert.equal((await runFetch({ ...options, nowSec: 1000 })).codex.dormant, undefined);
    account = 'FREE';
    assert.equal((await runFetch({ ...options, nowSec: 1200 })).codex.dormant, true);
    // A failed read is no answer: it can't bring a cancelled Codex back.
    failing = true;
    assert.equal((await runFetch({ ...options, nowSec: 1400 })).codex.dormant, true);
    // An answer with no plan type at all is not "free" either.
    failing = false;
    account = undefined;
    assert.equal((await runFetch({ ...options, nowSec: 1600 })).codex.dormant, undefined);
    account = 'FREE';
    await runFetch({ ...options, nowSec: 1800 });
    account = 'PLUS';
    assert.equal((await runFetch({ ...options, nowSec: 2000 })).codex.dormant, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a signed-in login that cannot be read stays faded between refreshes', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-logins-primary-expired-');
  let expired = false;
  const options = engineOptions(paths, {
    fetchClaudeImpl: async (login) => {
      if (login?.id === GMAIL.id && expired) return fetchClaudeForLogin({ services: [] });
      return byLogin(PLAN_BARS)(login);
    },
    readClaudeAccountImpl: () => GMAIL,
    findClaudeLoginsImpl: () => [GMAIL_LOGIN, WORK_LOGIN],
  });
  try {
    await runFetch({ ...options, nowSec: 1000 });
    expired = true;
    // The card runs every 30 s but asks Anthropic every 2 minutes; the runs in
    // between must keep showing the login as unreadable, not as fresh.
    for (const nowSec of [1120, 1150, 1180, 1210]) {
      const out = await runFetch({ ...options, nowSec });
      assert.equal(out.claude_logins[0].unreadable, true, `unreadable at ${nowSec}`);
      assert.equal(out.claude.stale, true, `stale at ${nowSec}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Mac without Codex leaves Codex off the card', async () => {
  const { dir, paths } = makePaths('usage-engine-codex-not-set-up-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, { detectSetUpImpl: () => ({ claude: true, codex: false }) }),
      nowSec: 1000,
    });
    assert.equal(out.codex.dormant, true);
    assert.equal(out.codex.not_set_up, true);
    assert.equal(out.claude.not_set_up, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Mac without Claude Code leaves Claude off the card', async () => {
  const { dir, paths } = makePaths('usage-engine-claude-not-set-up-');
  try {
    const out = await runFetch({
      ...engineOptions(paths, {
        detectSetUpImpl: () => ({ claude: false, codex: true }),
        fetchClaudeImpl: byLogin(PLAN_BARS),
        readClaudeAccountImpl: () => GMAIL,
        findClaudeLoginsImpl: () => [GMAIL_LOGIN, WORK_LOGIN],
      }),
      nowSec: 1000,
    });
    assert.equal(out.claude.dormant, true);
    assert.equal(out.claude.not_set_up, true);
    assert.equal('claude_logins' in out, false);
    assert.equal(out.codex.not_set_up, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without a set-up check both services stay on the card', async () => {
  const { dir, paths } = makePaths('usage-engine-set-up-default-');
  try {
    const out = await runFetch({ ...engineOptions(paths), nowSec: 1000 });
    assert.equal(out.claude.not_set_up, undefined);
    assert.equal(out.codex.not_set_up, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
