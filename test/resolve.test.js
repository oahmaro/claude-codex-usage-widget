import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveProvider, resolveTokenMetric } from '../widget/lib/resolve.mjs';

const BARS = [{ key: 'session', label: 'Session', percent: 10, resets_at: null }];

test('fresh success → ok, not stale', () => {
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS }, null),
    { ok: true, stale: false, error: null, bars: BARS });
});

test('fresh Codex success carries banked reset credits', () => {
  const resets = { available: 1, expires_at: 2000, title: 'Full reset' };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, resets }, null),
    { ok: true, stale: false, error: null, bars: BARS, resets });
});

test('a fresh Codex plan tag replaces the previous account tag', () => {
  const cached = { ok: true, stale: false, error: null, bars: BARS, account: 'PLUS' };
  assert.equal(resolveProvider({ ok: true, bars: BARS, account: 'PRO' }, cached).account, 'PRO');
  assert.equal(resolveProvider({ ok: true, bars: BARS }, cached).account, undefined);
  assert.equal(resolveProvider({ ok: false, error: 'offline' }, cached).account, undefined);
});

test('stale Codex fallback keeps cached reset credits', () => {
  const resets = { available: 1, expires_at: 2000, title: 'Full reset' };
  const cached = { ok: true, stale: false, error: null, bars: BARS, resets };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, stale: true }, cached),
    { ok: true, stale: true, error: null, bars: BARS, resets });
});

test('a result that omits reset data keeps the cached count', () => {
  const cached = {
    ok: true, stale: false, error: null, bars: BARS,
    resets: { available: 1, expires_at: 2000 },
  };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS }, cached),
    { ok: true, stale: false, error: null, bars: BARS, resets: cached.resets });
});

test('an explicit result with no resets drops a cached count', () => {
  const cached = {
    ok: true, stale: false, error: null, bars: BARS,
    resets: { available: 1, expires_at: 2000 },
  };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, resets: null }, cached),
    { ok: true, stale: false, error: null, bars: BARS });
});

test('failure with cache keeps cached reset credits', () => {
  const resets = { available: 1, expires_at: 2000, title: 'Full reset' };
  const cached = { ok: true, stale: false, error: null, bars: BARS, resets };
  assert.deepEqual(resolveProvider({ ok: false, error: 'boom' }, cached),
    { ok: true, stale: true, error: 'boom', bars: BARS, resets });
});

test('success flagged stale → passes stale through', () => {
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, stale: true }, null),
    { ok: true, stale: true, error: null, bars: BARS });
});

test('failure with cache → stale, keeps cached bars', () => {
  const cached = { ok: true, stale: false, error: null, bars: BARS };
  assert.deepEqual(resolveProvider({ ok: false, error: 'boom' }, cached),
    { ok: true, stale: true, error: 'boom', bars: BARS });
});

test('failure without cache → ok:false, empty bars', () => {
  assert.deepEqual(resolveProvider({ ok: false, error: 'boom' }, null),
    { ok: false, stale: false, error: 'boom', bars: [] });
});

test('rate-limit failure with cache keeps bars and safe diagnostics', () => {
  const cached = { ok: true, stale: false, error: null, bars: BARS };
  assert.deepEqual(resolveProvider({
    ok: false,
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_at: 1600,
    request_id: 'req_123',
    retry_after_sec: 600,
  }, cached), {
    ok: true,
    stale: true,
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_at: 1600,
    request_id: 'req_123',
    bars: BARS,
  });
});

test('rate-limit failure without cache keeps diagnostics and empty bars', () => {
  assert.deepEqual(resolveProvider({
    ok: false, error: 'Claude usage is rate limited', error_status: 429, retry_at: 1600,
  }, null), {
    ok: false,
    stale: false,
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_at: 1600,
    bars: [],
  });
});

test('fresh success clears diagnostics retained by cached state', () => {
  const cached = {
    ok: true, stale: true, error: 'limited', error_status: 429,
    retry_at: 1600, request_id: 'req_old', bars: BARS,
  };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS }, cached), {
    ok: true, stale: false, error: null, bars: BARS,
  });
});

test('failure diagnostics exclude credentials and arbitrary provider content', () => {
  assert.deepEqual(resolveProvider({
    ok: false,
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_at: 1600,
    request_id: 'req_123',
    access_token: 'secret',
    body: { token: 'secret', provider: 'raw response' },
    headers: { authorization: 'Bearer secret' },
  }, null), {
    ok: false,
    stale: false,
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_at: 1600,
    request_id: 'req_123',
    bars: [],
  });
});

test('fresh token metric carries its month and scope', () => {
  assert.deepEqual(resolveTokenMetric(
    { ok: true, tokens: 1_234, day_tokens: 321, as_of: '2026-07-16' },
    null,
    { month: '2026-07', day: '2026-07-16', scope: 'account' },
  ), {
    ok: true,
    stale: false,
    error: null,
    month: '2026-07',
    day: '2026-07-16',
    scope: 'account',
    tokens: 1_234,
    new_tokens: null,
    day_tokens: 321,
    day_new_tokens: null,
    as_of: '2026-07-16',
  });
});

test('failed token metric uses same-month cache as stale', () => {
  const cached = {
    ok: true, stale: false, error: null, month: '2026-07', scope: 'account',
    tokens: 1_234, as_of: '2026-07-16',
  };
  assert.deepEqual(resolveTokenMetric(
    { ok: false, error: 'boom' },
    cached,
    { month: '2026-07', scope: 'account' },
  ), { ...cached, stale: true, error: 'boom' });
});

test('failed token metric rejects an unverified same-month cache entry', () => {
  const cached = {
    ok: true, stale: false, error: null, month: '2026-08', scope: 'account',
    tokens: 0, as_of: null,
  };
  assert.deepEqual(resolveTokenMetric(
    { ok: false, error: 'no daily bucket for 2026-08' },
    cached,
    { month: '2026-08', scope: 'account' },
  ), {
    ok: false,
    stale: false,
    error: 'no daily bucket for 2026-08',
    month: '2026-08',
    scope: 'account',
    tokens: null,
    new_tokens: null,
    as_of: null,
  });
});

test('failed token metric never carries a previous month forward', () => {
  const cached = {
    ok: true, stale: false, error: null, month: '2026-06', scope: 'account',
    tokens: 1_234, as_of: '2026-06-30',
  };
  assert.deepEqual(resolveTokenMetric(
    { ok: false, error: 'boom' },
    cached,
    { month: '2026-07', scope: 'account' },
  ), {
    ok: false,
    stale: false,
    error: 'boom',
    month: '2026-07',
    scope: 'account',
    tokens: null,
    new_tokens: null,
    as_of: null,
  });
});

test('fresh Claude success carries extra usage and a missing value clears the cache', () => {
  const extra = { used_credits: 640, monthly_limit: 5000 };
  const cached = { ok: true, stale: false, error: null, bars: BARS, extra_usage: extra };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, extra_usage: extra }, null),
    { ok: true, stale: false, error: null, bars: BARS, extra_usage: extra });
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, extra_usage: null }, cached),
    { ok: true, stale: false, error: null, bars: BARS });
});

test('Codex credit balance sticks when a later success omits it', () => {
  const cached = { ok: true, stale: false, error: null, bars: BARS, credits_balance: 18.2 };
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS, credits_balance: 18.2 }, null),
    { ok: true, stale: false, error: null, bars: BARS, credits_balance: 18.2 });
  assert.deepEqual(resolveProvider({ ok: true, bars: BARS }, cached),
    { ok: true, stale: false, error: null, bars: BARS, credits_balance: 18.2 });
  assert.deepEqual(resolveProvider({ ok: false, error: 'boom' }, cached),
    { ok: true, stale: true, error: 'boom', bars: BARS, credits_balance: 18.2 });
});
