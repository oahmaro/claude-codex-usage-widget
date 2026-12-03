import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claimClaudeLogins, dueClaudeLogins, normalizeClaudeLoginState, settleClaudeLogin,
} from '../widget/lib/claude-login-refresh.mjs';
import {
  CLAUDE_BACKOFF_SEC, REMOTE_REFRESH_TTL_SEC,
} from '../widget/lib/remote-refresh.mjs';

const GMAIL = 'account-gmail';
const WORK = 'account-work';

test('a login never asked is due at once, and a claim holds it for two minutes', () => {
  const state = normalizeClaudeLoginState({}, [WORK]);
  assert.deepEqual(dueClaudeLogins(state, 1000), [WORK]);
  const claimed = claimClaudeLogins(state, [WORK], 1000);
  assert.equal(claimed[WORK].next_attempt_at, 1000 + REMOTE_REFRESH_TTL_SEC);
  assert.deepEqual(dueClaudeLogins(claimed, 1000 + REMOTE_REFRESH_TTL_SEC - 1), []);
  assert.deepEqual(dueClaudeLogins(claimed, 1000 + REMOTE_REFRESH_TTL_SEC), [WORK]);
});

test('a rate-limited login backs off on its own clock', () => {
  let state = claimClaudeLogins(normalizeClaudeLoginState({}, [GMAIL, WORK]), [GMAIL, WORK], 1000);
  state = settleClaudeLogin(state, WORK, { ok: false, error_status: 429 }, 1000);
  state = settleClaudeLogin(state, GMAIL, { ok: true }, 1000);
  assert.equal(state[WORK].next_attempt_at, 1000 + CLAUDE_BACKOFF_SEC[0]);
  assert.equal(state[WORK].consecutive_rate_limits, 1);
  assert.equal(state[GMAIL].next_attempt_at, 1000 + REMOTE_REFRESH_TTL_SEC);

  state = settleClaudeLogin(state, WORK, { ok: false, error_status: 429, retry_after_sec: 90 }, 2000);
  assert.equal(state[WORK].next_attempt_at, 2090);
  assert.equal(state[WORK].consecutive_rate_limits, 2);

  state = settleClaudeLogin(state, WORK, { ok: true }, 3000);
  assert.equal(state[WORK].consecutive_rate_limits, 0);
  assert.equal(state[WORK].next_attempt_at, 3000 + REMOTE_REFRESH_TTL_SEC);
});

test('saved state is validated and kept only for logins still found', () => {
  const raw = JSON.parse(JSON.stringify({
    gone: { next_attempt_at: 5 },
    [WORK]: {
      next_attempt_at: 'soon',
      consecutive_rate_limits: -2,
      block: {
        ok: true, stale: false, error: 7,
        bars: [{ key: 'weekly', label: 'Weekly', percent: 22, resets_at: 9 }],
        extra_usage: { used_credits: 'x' },
      },
      plan: { account: 'someone-else', planless_since: 40 },
    },
  }).replace('"gone"', '"__proto__"'));
  const state = normalizeClaudeLoginState(raw, [WORK, '__proto__']);
  assert.equal(Object.getPrototypeOf(state), null);
  assert.deepEqual(Object.keys(state), [WORK, '__proto__']);
  assert.equal(state.__proto__.next_attempt_at, 5);
  assert.deepEqual({ ...state[WORK] }, {
    next_attempt_at: null,
    consecutive_rate_limits: 0,
    block: {
      ok: true, stale: false, error: null,
      bars: [{ key: 'weekly', label: 'Weekly', percent: 22, resets_at: 9 }],
    },
    plan: { account: WORK, planless_since: 40 },
  });
  assert.equal({}.next_attempt_at, undefined);
});

test("a login's saved limit resets are kept, and only in a usable shape", () => {
  const blockWith = (resets) => normalizeClaudeLoginState({
    [WORK]: {
      block: {
        ok: true, stale: false, error: null,
        bars: [{ key: 'weekly', label: 'Weekly', percent: 22, resets_at: 9 }],
        resets,
      },
    },
  }, [WORK])[WORK].block;
  const resets = {
    available: 1, expires_at: 1792684800, title: 'Full reset',
    credits: [{ expires_at: 1792684800, title: 'Full reset' }],
  };
  assert.deepEqual(blockWith(resets).resets, resets);
  assert.deepEqual(blockWith({ available: 2, expires_at: null }).resets, { available: 2, expires_at: null });
  assert.deepEqual(blockWith({
    available: 1, expires_at: 'soon', title: 'x'.repeat(500), credits: [{ expires_at: 5, title: 7 }, 'junk'],
  }).resets, { available: 1, expires_at: null, title: 'x'.repeat(80), credits: [{ expires_at: 5 }] });
  for (const junk of [null, 'many', [], { available: 0 }, { available: -1 }, { available: 1.5 }]) {
    assert.equal(Object.hasOwn(blockWith(junk), 'resets'), false, JSON.stringify(junk));
  }
});
