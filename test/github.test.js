import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  actionsMinutesUsed, billingMonth, fetchGitHubActions, INCLUDED_MINUTES_BY_PLAN, runGh,
} from '../widget/lib/github.mjs';
import {
  GITHUB_REFRESH_SEC, githubRefreshDue, resolveGitHub, runFetch,
} from '../widget/fetch.mjs';

// 2026-10-01 07:00 UTC; the October billing month resets at 2026-11-01 00:00 UTC.
const NOW = 1790838000;
const NOV_1 = 1793491200;

const minutes = (sku, grossQuantity, pricePerUnit) => ({
  product: 'Actions', sku, unitType: 'minutes', grossQuantity, pricePerUnit,
});
const summary = (usageItems, timePeriod = { year: 2026, month: 10 }) => ({ timePeriod, usageItems });

// The exact reply GitHub gave for an Enterprise org on 2026-10-01.
const ORG_SUMMARY = summary([
  {
    product: 'Actions', sku: 'actions_linux', unitType: 'minutes',
    grossQuantity: 134.0, discountQuantity: 134.0, netQuantity: 0.0, pricePerUnit: 0.006,
  },
  {
    product: 'Actions', sku: 'actions_storage', unitType: 'gigabyte-hours',
    grossQuantity: 117.598867965, discountQuantity: 117.598867965, netQuantity: 0.0, pricePerUnit: 0.00033602,
  },
]);

test('actionsMinutesUsed counts Linux minutes one for one and leaves storage out', () => {
  assert.equal(actionsMinutesUsed(ORG_SUMMARY), 134);
});

test('actionsMinutesUsed counts Windows and macOS minutes at their list price in Linux minutes', () => {
  assert.equal(actionsMinutesUsed(summary([
    minutes('actions_linux', 100, 0.006),
    minutes('actions_windows', 30, 0.010),
    minutes('actions_macos', 10, 0.062),
  ])), Math.round(100 + 30 * (0.010 / 0.006) + 10 * (0.062 / 0.006)));
});

test('actionsMinutesUsed leaves out larger runners, which the allowance never pays for', () => {
  assert.equal(actionsMinutesUsed(summary([
    minutes('actions_linux', 40, 0.006),
    minutes('actions_linux_4_core', 500, 0.012),
  ])), 40);
});

test('actionsMinutesUsed falls back to the published Linux price when no Linux minutes ran', () => {
  assert.equal(actionsMinutesUsed(summary([minutes('actions_macos', 3, 0.062)])), 31);
  assert.equal(actionsMinutesUsed(summary([])), 0);
  assert.equal(actionsMinutesUsed(null), 0);
});

test('actionsMinutesUsed counts gross minutes, so a month past the allowance shows how far past', () => {
  assert.equal(actionsMinutesUsed(summary([{
    ...minutes('actions_linux', 52_000, 0.006), discountQuantity: 50_000, netQuantity: 2_000,
  }])), 52_000);
});

test('billingMonth resets at midnight UTC on the first of the next month', () => {
  assert.deepEqual(billingMonth(ORG_SUMMARY, NOW), { month: '2026-10', resets_at: NOV_1 });
  assert.deepEqual(billingMonth(summary([], { year: 2026, month: 12 }), NOW), {
    month: '2026-12', resets_at: Date.UTC(2027, 0, 1) / 1000,
  });
  assert.deepEqual(billingMonth({}, NOW), { month: '2026-10', resets_at: NOV_1 });
});

function fakeGh(replies) {
  const calls = [];
  const ghApi = async (path) => {
    calls.push(path);
    const reply = replies[path];
    if (reply instanceof Error) throw reply;
    if (reply === undefined) throw new Error(`unexpected gh api ${path}`);
    return reply;
  };
  return { calls, ghApi };
}

test('fetchGitHubActions reads the Enterprise organization and maps its plan to 50,000 minutes', async () => {
  assert.equal(INCLUDED_MINUTES_BY_PLAN.enterprise, 50_000);
  const { calls, ghApi } = fakeGh({
    'user/orgs?per_page=100': [{ login: 'hobby' }, { login: 'example-org' }],
    'orgs/hobby': { login: 'hobby', plan: { name: 'free' } },
    'orgs/example-org': { login: 'example-org', plan: { name: 'enterprise' } },
    'organizations/example-org/settings/billing/usage/summary': ORG_SUMMARY,
  });
  assert.deepEqual(await fetchGitHubActions(NOW, { ghApi }), {
    ok: true,
    stale: false,
    error: null,
    org: 'example-org',
    plan: 'enterprise',
    used_minutes: 134,
    included_minutes: 50_000,
    month: '2026-10',
    resets_at: NOV_1,
    as_of: NOW,
  });
  assert.deepEqual(calls, [
    'user/orgs?per_page=100',
    'orgs/hobby',
    'orgs/example-org',
    'organizations/example-org/settings/billing/usage/summary',
  ]);
});

test('fetchGitHubActions has nothing to show without an Enterprise organization', async () => {
  const { ghApi } = fakeGh({
    'user/orgs?per_page=100': [{ login: 'member-only' }],
    // GitHub shows the plan only to the organization's owners.
    'orgs/member-only': { login: 'member-only' },
  });
  assert.equal(await fetchGitHubActions(NOW, { ghApi }), null);
  assert.equal(await fetchGitHubActions(NOW, { ghApi: fakeGh({ 'user/orgs?per_page=100': [] }).ghApi }), null);
});

test('fetchGitHubActions throws when a request failed, so a passing outage does not hide the line', async () => {
  await assert.rejects(fetchGitHubActions(NOW, {
    ghApi: fakeGh({ 'user/orgs?per_page=100': new Error('gh api user/orgs: exited 4') }).ghApi,
  }), /exited 4/);
  await assert.rejects(fetchGitHubActions(NOW, {
    ghApi: fakeGh({
      'user/orgs?per_page=100': [{ login: 'example-org' }],
      'orgs/example-org': new Error('gh api orgs/example-org: exited 1: connection reset'),
    }).ghApi,
  }), /connection reset/);
  await assert.rejects(fetchGitHubActions(NOW, {
    ghApi: fakeGh({
      'user/orgs?per_page=100': [{ login: 'example-org' }],
      'orgs/example-org': { plan: { name: 'enterprise' } },
      'organizations/example-org/settings/billing/usage/summary': new Error('HTTP 503'),
    }).ghApi,
  }), /HTTP 503/);
});

test('fetchGitHubActions moves past an Enterprise organization whose billing it cannot read', async () => {
  const { ghApi } = fakeGh({
    'user/orgs?per_page=100': [{ login: 'employer' }, { login: 'example-org' }],
    'orgs/employer': { plan: { name: 'enterprise' } },
    'organizations/employer/settings/billing/usage/summary': new Error('HTTP 404'),
    'orgs/example-org': { plan: { name: 'enterprise' } },
    'organizations/example-org/settings/billing/usage/summary': ORG_SUMMARY,
  });
  const reading = await fetchGitHubActions(NOW, { ghApi });
  assert.equal(reading.org, 'example-org');
  assert.equal(reading.used_minutes, 134);
});

test('fetchGitHubActions never puts an odd organization name into a request path', async () => {
  const { calls, ghApi } = fakeGh({
    'user/orgs?per_page=100': [{ login: '../user' }, { login: 'a/b' }, { login: 42 }, null],
  });
  assert.equal(await fetchGitHubActions(NOW, { ghApi }), null);
  assert.deepEqual(calls, ['user/orgs?per_page=100']);
});

function fakeSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  const seen = {};
  const spawnImpl = (command, args, options) => {
    Object.assign(seen, { command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal) => { seen.killed = signal; };
    if (!hang) {
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', code);
      });
    }
    return child;
  };
  return { seen, spawnImpl };
}

test('runGh runs gh with prompts and update notices off and parses its JSON', async () => {
  const { seen, spawnImpl } = fakeSpawn({ stdout: '{"login":"oahmaro"}' });
  assert.deepEqual(await runGh(['api', 'user'], { spawnImpl }), { login: 'oahmaro' });
  assert.equal(seen.command, 'gh');
  assert.deepEqual(seen.args, ['api', 'user']);
  assert.equal(seen.options.env.GH_PROMPT_DISABLED, '1');
  assert.equal(seen.options.env.GH_NO_UPDATE_NOTIFIER, '1');
});

test('runGh reports the exit code and the first line gh printed on failure', async () => {
  const { spawnImpl } = fakeSpawn({
    code: 1, stderr: 'gh: Not Found (HTTP 404)\nmore detail\n',
  });
  await assert.rejects(runGh(['api', 'orgs/x'], { spawnImpl }), /exited 1: gh: Not Found \(HTTP 404\)$/);
  await assert.rejects(runGh(['api', 'user'], { spawnImpl: fakeSpawn({ stdout: 'not json' }).spawnImpl }), /not JSON/);
});

test('runGh gives up and kills gh when it takes too long', async () => {
  const { seen, spawnImpl } = fakeSpawn({ hang: true });
  await assert.rejects(runGh(['api', 'user'], { spawnImpl, timeoutMs: 10 }), /timed out/);
  assert.equal(seen.killed, 'SIGKILL');
});

test('githubRefreshDue asks every fifteen minutes, and at once when the month resets', () => {
  assert.equal(GITHUB_REFRESH_SEC, 900);
  const github = { ok: true, resets_at: NOV_1 };
  assert.equal(githubRefreshDue({ github, checkedAt: undefined, nowSec: NOW }), true);
  assert.equal(githubRefreshDue({ github, checkedAt: NOW, nowSec: NOW + 899 }), false);
  assert.equal(githubRefreshDue({ github, checkedAt: NOW, nowSec: NOW + 900 }), true);
  assert.equal(githubRefreshDue({ github, checkedAt: NOW, nowSec: NOW - 1 }), true);
  assert.equal(githubRefreshDue({ github, checkedAt: NOV_1 - 60, nowSec: NOV_1 }), true);
  assert.equal(githubRefreshDue({ github: null, checkedAt: NOW, nowSec: NOW + 60 }), false);
});

test('resolveGitHub keeps the last reading dimmed through a failure, but not into a new month', () => {
  const reading = { ok: true, stale: false, error: null, used_minutes: 134, resets_at: NOV_1 };
  assert.deepEqual(resolveGitHub({ ok: true, reading }, null, NOW), reading);
  assert.equal(resolveGitHub({ ok: true, reading: null }, reading, NOW), null);
  assert.deepEqual(resolveGitHub({ ok: false, error: 'offline' }, reading, NOW), {
    ...reading, stale: true, error: 'offline',
  });
  assert.deepEqual(resolveGitHub({ ok: false, error: 'offline' }, reading, NOV_1), {
    ok: false, stale: false, error: 'offline',
  });
  assert.deepEqual(resolveGitHub({ ok: false, error: 'offline' }, null, NOW), {
    ok: false, stale: false, error: 'offline',
  });
});

function fetchOptions(paths, nowSec, fetchGitHubImpl) {
  const quiet = {
    ok: true, stale: false, error: null,
    window_tokens: 0, window_new_tokens: 0, delta_tokens: 0, active_sessions: 0, as_of: null,
  };
  const noTokens = () => ({
    tokens: 0, new_tokens: 0, day_tokens: 0, day_new_tokens: 0, as_of: null,
    state: {}, changed: false, partial: false, errors: [],
  });
  return {
    nowSec,
    paths,
    fetchClaudeImpl: async () => [],
    fetchCodexImpl: async () => ({ ok: true, bars: [], tokenActivity: { ok: true, tokens: 0 } }),
    readClaudeMonthlyTokensImpl: noTokens,
    readCodexMonthlyTokensImpl: noTokens,
    readLiveSessionsImpl: () => ({
      snapshot: {
        generated_at: nowSec, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0,
        active_sessions: 0, claude: quiet, codex: quiet,
      },
      state: {}, changed: false, partial: false, errors: [],
    }),
    readClaudeAccountImpl: () => null,
    fetchGitHubImpl,
  };
}

function tempPaths(dir) {
  return {
    cache: join(dir, 'state.json'),
    claudeScan: join(dir, 'claude.json'),
    codexScan: join(dir, 'codex.json'),
    liveScan: join(dir, 'live.json'),
    spendScan: join(dir, 'spend.json'),
    remoteLock: join(dir, 'remote.lock'),
  };
}

test('runFetch asks GitHub at most every fifteen minutes and keeps the reading between asks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-github-'));
  const paths = tempPaths(dir);
  let asks = 0;
  let used = 134;
  const fetchGitHubImpl = async (nowSec) => {
    asks += 1;
    return {
      ok: true, stale: false, error: null, org: 'example-org', plan: 'enterprise',
      used_minutes: used, included_minutes: 50_000, month: '2026-10', resets_at: NOV_1, as_of: nowSec,
    };
  };
  try {
    const first = await runFetch(fetchOptions(paths, NOW, fetchGitHubImpl));
    assert.equal(asks, 1);
    assert.equal(first.github.used_minutes, 134);

    used = 200;
    const between = await runFetch(fetchOptions(paths, NOW + 899, fetchGitHubImpl));
    assert.equal(asks, 1);
    assert.equal(between.github.used_minutes, 134);

    const later = await runFetch(fetchOptions(paths, NOW + 900, fetchGitHubImpl));
    assert.equal(asks, 2);
    assert.equal(later.github.used_minutes, 200);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch keeps the last GitHub reading, marked stale, when gh fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-github-stale-'));
  const paths = tempPaths(dir);
  try {
    await runFetch(fetchOptions(paths, NOW, async () => ({
      ok: true, stale: false, error: null, org: 'example-org', plan: 'enterprise',
      used_minutes: 134, included_minutes: 50_000, month: '2026-10', resets_at: NOV_1, as_of: NOW,
    })));
    const failed = await runFetch(fetchOptions(paths, NOW + 900, async () => {
      throw new Error('gh api user/orgs?per_page=100: exited 1: could not resolve host');
    }));
    assert.equal(failed.github.ok, true);
    assert.equal(failed.github.stale, true);
    assert.equal(failed.github.used_minutes, 134);
    assert.match(failed.github.error, /could not resolve host/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runFetch shows no GitHub line when there is no Enterprise organization or no reader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-github-none-'));
  const paths = tempPaths(dir);
  try {
    const none = await runFetch(fetchOptions(paths, NOW, async () => null));
    assert.equal(none.github, null);
    const unread = await runFetch(fetchOptions(paths, NOW + 900, null));
    assert.equal(unread.github, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The local scans block Node. A gh reply left waiting behind them is handled
// only after its own timeout fires, so a call that finished reads as timed out.
test('runFetch has the GitHub answer before the local scans start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-github-order-'));
  const paths = tempPaths(dir);
  const order = [];
  const options = fetchOptions(paths, NOW, async () => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    order.push('github');
    return null;
  });
  const scan = options.readClaudeMonthlyTokensImpl;
  options.readClaudeMonthlyTokensImpl = (...args) => {
    order.push('claude scan');
    return scan(...args);
  };
  try {
    await runFetch(options);
    assert.deepEqual(order, ['github', 'claude scan']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
