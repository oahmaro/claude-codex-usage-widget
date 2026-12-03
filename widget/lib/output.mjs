import { dayKey, monthKey } from './month.mjs';
import { SPEND_HISTORY_DAYS } from './spend-view.mjs';

export function assembleOutput({
  claude, claudeLogins = null, codex, tokenActivity, liveSessions, spend = null, github = null, nowSec,
}) {
  return {
    generated_at: nowSec,
    claude,
    // Only when the Claude columns are more than the signed-in account alone;
    // the card then draws a column for each login in it.
    ...(Array.isArray(claudeLogins) ? { claude_logins: claudeLogins } : {}),
    codex,
    token_activity: tokenActivity,
    live_sessions: liveSessions,
    spend,
    github,
  };
}

function mockBucket(tokens, usd) {
  const cached = Math.round(tokens * 0.8);
  const uncached = Math.round(tokens * 0.12);
  const output = Math.round(tokens * 0.05);
  const cacheWrite = Math.max(0, tokens - cached - uncached - output);
  return {
    usd,
    tokens,
    uncached,
    cached,
    cache_write: cacheWrite,
    output,
    savings: Math.round(usd * 3 * 1e6) / 1e6,
  };
}

function mockSpend(nowSec) {
  const days = [];
  const end = new Date(nowSec * 1000);
  end.setHours(12, 0, 0, 0);
  for (let offset = SPEND_HISTORY_DAYS - 1; offset >= 0; offset -= 1) {
    const date = new Date(end);
    date.setDate(end.getDate() - offset);
    const wave = 1 + ((SPEND_HISTORY_DAYS - 1 - offset) % 5);
    const claude = mockBucket(wave * 2_000_000, wave * 4.25);
    const codex = mockBucket(wave * 400_000, wave * 0.7);
    days.push({
      day: dayKey(Math.floor(date.getTime() / 1000)),
      claude,
      codex,
      models: [
        { agent: 'claude', model: 'Opus 4.6', usd: claude.usd, tokens: claude.tokens },
        { agent: 'codex', model: 'GPT-5.3 Codex', usd: codex.usd, tokens: codex.tokens },
      ],
      projects: [
        { name: 'usage-widget', usd: claude.usd, tokens: claude.tokens },
        { name: 'notes', usd: codex.usd, tokens: codex.tokens },
      ],
    });
  }
  return {
    ok: true,
    stale: false,
    error: null,
    pricing_as_of: '2026-09-11',
    approximate: false,
    days,
  };
}

export function mockOutput(nowSec) {
  const liveClaude = {
    ok: true, stale: false, error: null,
    window_tokens: 42_000, window_new_tokens: 12_000,
    delta_tokens: 1_800, active_sessions: 1, as_of: nowSec - 2,
  };
  const liveCodex = {
    ok: true, stale: false, error: null,
    window_tokens: 86_000, window_new_tokens: 24_000,
    delta_tokens: 3_200, active_sessions: 2, as_of: nowSec - 1,
  };
  return {
    generated_at: nowSec,
    claude: { ok: true, stale: false, error: null, bars: [
      { key: 'session', label: 'Session', percent: 88, resets_at: nowSec + 2 * 3600 + 13 * 60 },
      { key: 'weekly', label: 'Weekly', percent: 44, resets_at: nowSec + 5 * 86400 },
      { key: 'top', label: 'Fable', percent: 23, resets_at: nowSec + 5 * 86400 },
    ], extra_usage: { used_credits: 640, monthly_limit: 5000 } },
    claude_logins: [
      {
        label: 'Gmail', email: 'you@gmail.com', account: 'MAX', ok: true, stale: false, error: null,
        bars: [
          { key: 'session', label: 'Session', percent: 88, resets_at: nowSec + 2 * 3600 + 13 * 60 },
          { key: 'weekly', label: 'Weekly', percent: 44, resets_at: nowSec + 5 * 86400 },
        ],
        unreadable: false, last_read_at: nowSec - 30,
      },
      {
        label: 'Work', email: 'you@work.example', account: 'MAX', ok: true, stale: true,
        error: 'claude token expired — re-auth',
        bars: [
          { key: 'session', label: 'Session', percent: 31, resets_at: nowSec - 600 },
          { key: 'weekly', label: 'Weekly', percent: 22, resets_at: nowSec + 3 * 86400 },
        ],
        unreadable: true, last_read_at: nowSec - 9 * 3600,
      },
    ],
    codex: { ok: true, stale: false, error: null, bars: [
      { key: '5h', label: '5-hour', percent: 58, resets_at: nowSec + 3600 },
      { key: 'weekly', label: 'Weekly', percent: 6, resets_at: nowSec + 6 * 86400 },
    ], resets: { available: 1, expires_at: nowSec + 26 * 86400, title: 'Full reset' }, credits_balance: 18.2 },
    spend: mockSpend(nowSec),
    github: {
      ok: true, stale: false, error: null,
      org: 'acme', plan: 'enterprise',
      used_minutes: 12_400, included_minutes: 50_000,
      month: monthKey(nowSec), resets_at: nowSec + 18 * 86400, as_of: nowSec,
    },
    token_activity: {
      month: monthKey(nowSec),
      day: dayKey(nowSec),
      claude: {
        ok: true, stale: false, error: null,
        month: monthKey(nowSec), day: dayKey(nowSec), scope: 'local',
        tokens: 842_000_000, new_tokens: 21_000_000,
        day_tokens: 84_000_000, day_new_tokens: 2_100_000, as_of: null,
      },
      codex: {
        ok: true, stale: false, error: null,
        month: monthKey(nowSec), day: dayKey(nowSec), scope: 'account+local',
        tokens: 1_240_000_000, new_tokens: 34_000_000,
        day_tokens: 124_000_000, day_new_tokens: 3_400_000, as_of: null,
      },
    },
    live_sessions: {
      generated_at: nowSec,
      active_window_seconds: 900,
      window_tokens: liveClaude.window_tokens + liveCodex.window_tokens,
      window_new_tokens: liveClaude.window_new_tokens + liveCodex.window_new_tokens,
      active_sessions: liveClaude.active_sessions + liveCodex.active_sessions,
      claude: liveClaude,
      codex: liveCodex,
    },
  };
}
