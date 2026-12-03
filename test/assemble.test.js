import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleOutput, mockOutput } from '../widget/lib/output.mjs';
import { dayKey, monthKey } from '../widget/lib/month.mjs';

test('assembleOutput wraps blocks with generated_at', () => {
  const c = { ok: true, stale: false, error: null, bars: [] };
  const tokenActivity = { month: '2026-07' };
  const liveSessions = { generated_at: 42 };
  assert.deepEqual(assembleOutput({
    claude: c, codex: c, tokenActivity, liveSessions, nowSec: 42,
  }), {
    generated_at: 42,
    claude: c,
    codex: c,
    token_activity: tokenActivity,
    live_sessions: liveSessions,
    spend: null,
    github: null,
  });
});

test('assembleOutput passes the GitHub Actions reading through', () => {
  const c = { ok: true, stale: false, error: null, bars: [] };
  const github = { ok: true, used_minutes: 134, included_minutes: 50_000 };
  assert.equal(assembleOutput({
    claude: c, codex: c, tokenActivity: {}, liveSessions: {}, github, nowSec: 42,
  }).github, github);
});

test('mockOutput has the full contract shape', () => {
  const out = mockOutput(1000);
  assert.equal(out.generated_at, 1000);
  assert.equal(out.claude.bars.length, 3);
  assert.deepEqual(out.claude.bars.map((b) => b.key), ['session', 'weekly', 'top']);
  assert.equal(out.codex.bars.length, 2);
  assert.equal(out.token_activity.month, monthKey(1000));
  assert.equal(out.token_activity.day, dayKey(1000));
  assert.equal(out.token_activity.claude.scope, 'local');
  assert.equal(out.token_activity.codex.scope, 'account+local');
  assert.equal(typeof out.token_activity.claude.tokens, 'number');
  assert.equal(typeof out.token_activity.claude.new_tokens, 'number');
  assert.equal(typeof out.token_activity.claude.day_tokens, 'number');
  assert.equal(typeof out.token_activity.codex.day_tokens, 'number');
  for (const b of [...out.claude.bars, ...out.codex.bars]) {
    assert.equal(typeof b.percent, 'number');
    assert.ok('resets_at' in b);
  }
  assert.deepEqual(out.codex.resets, {
    available: 1, expires_at: 1000 + 26 * 86400, title: 'Full reset',
  });
  assert.deepEqual(out.claude.extra_usage, { used_credits: 640, monthly_limit: 5000 });
  assert.equal(out.codex.credits_balance, 18.2);
  assert.equal(out.spend.days.length, 365);
  assert.equal(out.spend.ok, true);
  assert.equal(out.github.ok, true);
  assert.equal(out.github.used_minutes, 12_400);
  assert.equal(out.github.included_minutes, 50_000);
  assert.ok(out.github.resets_at > 1000);
});

test('assembleOutput includes live session activity', () => {
  const provider = { ok: true, stale: false, error: null, bars: [] };
  const liveSessions = {
    generated_at: 42, active_window_seconds: 900,
    window_tokens: 30, active_sessions: 2,
    claude: {
      ok: true, stale: false, error: null,
      window_tokens: 10, delta_tokens: 1, active_sessions: 1, as_of: 41,
    },
    codex: {
      ok: true, stale: false, error: null,
      window_tokens: 20, delta_tokens: 2, active_sessions: 1, as_of: 42,
    },
  };
  assert.deepEqual(assembleOutput({
    claude: provider, codex: provider, tokenActivity: {}, liveSessions, nowSec: 42,
  }).live_sessions, liveSessions);
});

test('mockOutput provides deterministic live session values', () => {
  const live = mockOutput(1000).live_sessions;
  assert.equal(live.generated_at, 1000);
  assert.equal(live.window_tokens, live.claude.window_tokens + live.codex.window_tokens);
  assert.equal(live.active_sessions, live.claude.active_sessions + live.codex.active_sessions);
});

test('assembleOutput adds the Claude logins only when there is a list', () => {
  const c = { ok: true, stale: false, error: null, bars: [] };
  const logins = [{ label: 'Gmail' }, { label: 'Work' }];
  const base = { claude: c, codex: c, tokenActivity: {}, liveSessions: {}, nowSec: 42 };
  assert.equal('claude_logins' in assembleOutput(base), false);
  assert.equal(assembleOutput({ ...base, claudeLogins: logins }).claude_logins, logins);
});

test('mockOutput shows two Claude logins, one of them not readable', () => {
  const logins = mockOutput(1000).claude_logins;
  assert.deepEqual(logins.map((login) => [login.label, login.unreadable]), [
    ['Gmail', false], ['Work', true],
  ]);
});
