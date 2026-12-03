import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agedBars,
  CLAUDE_LOGIN_COLORS,
  formatAge,
  PROVIDER_COLORS,
  combinedDailyTokenTotal,
  combinedMonthlyTokenTotal,
  formatCountdown,
  formatLiveDetail,
  formatMonthlyActivity,
  formatMonthlyNewActivity,
  formatResetCredits,
  formatResetExpiry,
  formatRetryAt,
  formatTokenCount,
  githubActionsView,
  levelFor,
  liveSessionView,
  monthLongLabel,
  monthShortLabel,
  weeklySummaryView,
  weeklyDaysStarted,
  providerGroupPresentation,
  workingProviders,
} from '../widget/lib/format.mjs';

test('levelFor turns a limit bar amber at 60% and red above 85%', () => {
  assert.equal(levelFor(0), 'good');
  assert.equal(levelFor(59), 'good');
  assert.equal(levelFor(60), 'warn');
  assert.equal(levelFor(85), 'warn');
  assert.equal(levelFor(86), 'crit');
  assert.equal(levelFor(100), 'crit');
});

test('formatCountdown spaces its units the way the Mac writes durations', () => {
  const now = 1_000_000;
  assert.equal(formatCountdown(now + 2 * 3600 + 13 * 60, now), '2h 13m');
  assert.equal(formatCountdown(now + 45 * 60, now), '45m');
  assert.equal(formatCountdown(now + 2 * 86400 + 4 * 3600, now), '2d 4h');
  assert.equal(formatCountdown(now - 5, now), null);
  assert.equal(formatCountdown(null, now), null);
});

test('formatResetCredits puts each reset on a single line', () => {
  const now = 1_000_000;
  const expiresAt = now + 26 * 86400 + 4 * 3600;
  assert.deepEqual(formatResetCredits({
    available: 1, expires_at: expiresAt, title: 'Full reset',
  }, now), {
    value: '+1',
    lines: [`Full reset · ${formatResetExpiry(expiresAt)} · in 26d 4h`],
  });
  assert.deepEqual(formatResetCredits({
    available: 2,
    credits: [
      { title: 'Full reset', expires_at: expiresAt },
      { title: 'Full reset', expires_at: expiresAt + 86400 },
    ],
  }, now), {
    value: '+2',
    lines: [
      `Full reset · ${formatResetExpiry(expiresAt)} · in 26d 4h`,
      `Full reset · ${formatResetExpiry(expiresAt + 86400)} · in 27d 4h`,
    ],
  });
  assert.deepEqual(formatResetCredits({ available: 2, expires_at: null, title: 'Full reset' }, now), {
    value: '+2',
    lines: ['Full reset'],
  });
  assert.equal(formatResetCredits({ available: 0, expires_at: now + 100 }, now), null);
  assert.equal(formatResetCredits(null, now), null);
});

test('formatResetExpiry uses the local calendar time', () => {
  const at = 1789949899;
  const date = new Date(at * 1000);
  const formatted = formatResetExpiry(at);
  assert.match(formatted, new RegExp(`^${date.getMonth() + 1}/${date.getDate()}, `));
  assert.match(formatted, / (AM|PM)$/);
  assert.equal(formatResetExpiry(null), null);
});

test('formatRetryAt rounds up and distinguishes sub-minute retries', () => {
  assert.equal(formatRetryAt(1059, 1000), 'retry <1m');
  assert.equal(formatRetryAt(1060, 1000), 'retry 1m');
  assert.equal(formatRetryAt(1241, 1000), 'retry 5m');
  assert.equal(formatRetryAt(1000, 1000), 'retrying');
  assert.equal(formatRetryAt(null, 1000), null);
});

const CLAUDE_OPTIONS = { title: 'Claude', showRateLimit: true };
const CODEX_OPTIONS = { title: 'Codex', dimStaleBars: true };

test('providerGroupPresentation gives a rate-limited Claude its own notice and keeps its bars legible', () => {
  const limited = {
    ok: true, stale: true, error_status: 429, retry_at: 1241,
    bars: [{ key: 'weekly' }],
  };
  assert.deepEqual(providerGroupPresentation(limited, 1000, CLAUDE_OPTIONS), {
    notice: { kind: 'limited', text: 'Claude is rate limited', detail: 'retry 5m' },
    empty: 'unavailable',
    barOpacity: 1,
  });
});

// With no bars the column itself says it, so a notice would say it twice.
test('providerGroupPresentation explains a rate limit in place of missing bars instead of a notice', () => {
  const limited = { ok: false, stale: false, error_status: 429, retry_at: 1241, bars: [] };
  assert.deepEqual(providerGroupPresentation(limited, 1000, CLAUDE_OPTIONS), {
    notice: null,
    empty: 'rate limited · retry in 5m',
    barOpacity: 1,
  });
});

test('providerGroupPresentation flags stale Codex bars without rate-limit copy', () => {
  const limited = {
    ok: true, stale: true, error_status: 429, retry_at: 1241,
    bars: [{ key: 'weekly' }],
  };
  assert.deepEqual(providerGroupPresentation(limited, 1000, CODEX_OPTIONS), {
    notice: { kind: 'stale', text: 'Codex data is stale', detail: null },
    empty: 'unavailable',
    barOpacity: 0.45,
  });
});

test('providerGroupPresentation flags a stale Claude reading that is not rate limited', () => {
  const stale = { ok: true, stale: true, bars: [{ key: 'weekly' }] };
  assert.deepEqual(providerGroupPresentation(stale, 1000, CLAUDE_OPTIONS).notice, {
    kind: 'stale', text: 'Claude data is stale', detail: null,
  });
});

test('providerGroupPresentation says a stale Claude reading waits on Claude Code when its login ran out', () => {
  const expired = { ok: true, stale: true, error: 'claude token expired — re-auth', bars: [{ key: 'weekly' }] };
  assert.deepEqual(
    providerGroupPresentation(expired, 10_000, { ...CLAUDE_OPTIONS, lastReadAt: 10_000 - 2 * 3600 }),
    {
      notice: { kind: 'stale', text: 'Claude login expired · open Claude Code', detail: 'read 2h ago' },
      empty: 'Open Claude Code to refresh',
      barOpacity: 1,
    },
  );
  assert.deepEqual(providerGroupPresentation(expired, 10_000, CLAUDE_OPTIONS).notice, {
    kind: 'stale', text: 'Claude login expired · open Claude Code', detail: null,
  });
  // A failure Claude Code can't fix keeps the plain line.
  const offline = { ...expired, error: 'claude usage request failed' };
  assert.deepEqual(providerGroupPresentation(offline, 10_000, CLAUDE_OPTIONS).notice, {
    kind: 'stale', text: 'Claude data is stale', detail: null,
  });
});

test('providerGroupPresentation adds no notice to a current reading', () => {
  const current = { ok: true, stale: false, bars: [{ key: 'weekly' }] };
  assert.equal(providerGroupPresentation(current, 1000, CLAUDE_OPTIONS).notice, null);
  assert.equal(providerGroupPresentation(current, 1000, CODEX_OPTIONS).notice, null);
});

test('providerGroupPresentation names a missing Claude or Codex setup and leaves other failures generic', () => {
  assert.equal(providerGroupPresentation({ stale: true, bars: [] }, 1000, CLAUDE_OPTIONS).empty, 'unavailable');
  assert.equal(
    providerGroupPresentation({ error: 'claude token expired — re-auth', bars: [] }, 1000, CLAUDE_OPTIONS).empty,
    'Open Claude Code to refresh',
  );
  assert.equal(
    providerGroupPresentation({ error: 'claude: keychain lookup failed', bars: [] }, 1000, CLAUDE_OPTIONS).empty,
    'Open Claude Code to refresh',
  );
  assert.equal(
    providerGroupPresentation({ error: 'claude: no access token in keychain', bars: [] }, 1000, CLAUDE_OPTIONS).empty,
    'Open Claude Code to refresh',
  );
  assert.equal(
    providerGroupPresentation({ error: 'app-server: spawn codex ENOENT; disk: missing', bars: [] }, 1000, CODEX_OPTIONS).empty,
    'Install the Codex CLI and sign in',
  );
  assert.equal(
    providerGroupPresentation({ error: 'node runtime missing', bars: [] }, 1000, CLAUDE_OPTIONS).empty,
    'Install Node to run this widget',
  );
  assert.equal(providerGroupPresentation({ error: 'please re-auth', bars: [] }, 1000, CODEX_OPTIONS).empty, 'Open Claude Code to refresh');
  assert.deepEqual(providerGroupPresentation(undefined, 1000, CODEX_OPTIONS), {
    notice: null, empty: 'unavailable', barOpacity: 1,
  });
});

test('formatTokenCount keeps compact values readable', () => {
  assert.equal(formatTokenCount(null), '—');
  assert.equal(formatTokenCount(842), '842');
  assert.equal(formatTokenCount(1_240), '1.2K');
  assert.equal(formatTokenCount(842_000), '842K');
  assert.equal(formatTokenCount(1_240_000), '1.2M');
  assert.equal(formatTokenCount(8_058_407_546), '8.1B');
});

test('formatMonthlyNewActivity excludes cached re-reads from the provider reading', () => {
  const metric = {
    ok: true,
    month: '2026-08',
    as_of: '2026-08-23',
    tokens: 20_100_000_000,
    new_tokens: 465_700_000,
  };

  assert.equal(formatMonthlyNewActivity(metric, 'Aug'), 'Aug 465.7M');
  assert.equal(formatMonthlyActivity(metric, 'Aug'), 'Aug 20.1B');
});

test('formatLiveDetail shows activity and stale state without a cumulative delta', () => {
  assert.equal(formatLiveDetail({ ok: true, active_sessions: 1, delta_tokens: 0 }), '1 active');
  assert.equal(formatLiveDetail({ ok: true, active_sessions: 2, delta_tokens: 3200 }), '2 active');
  assert.equal(formatLiveDetail({ ok: true, stale: true, active_sessions: 0, delta_tokens: 0 }), '0 active · stale');
  assert.equal(formatLiveDetail({ ok: false }), 'unavailable');
});

test('liveSessionView formats normal provider rows in stable order', () => {
  const view = liveSessionView({
    active_sessions: 3,
    active_window_seconds: 900,
    window_tokens: 128_000,
    window_new_tokens: 42_000,
    claude: {
      ok: true, window_tokens: 42_000, window_new_tokens: 12_000,
      active_sessions: 1, delta_tokens: 1_800,
    },
    codex: {
      ok: true, window_tokens: 86_000, window_new_tokens: 30_000,
      active_sessions: 2, delta_tokens: 3_200,
    },
  });

  // Colours are CSS variables, so the widget's stylesheet can switch them for Dark Mode.
  assert.deepEqual(PROVIDER_COLORS, { claude: 'var(--ccu-claude)', codex: 'var(--ccu-codex)' });
  assert.deepEqual(view, {
    header: '42K',
    window: 'last 15 min',
    rows: [
      {
        key: 'claude', label: 'Claude', color: 'var(--ccu-claude)', detail: '1 active', value: '12K',
        raw_window_tokens: 42_000, stale: false,
      },
      {
        key: 'codex', label: 'Codex', color: 'var(--ccu-codex)', detail: '2 active', value: '30K',
        raw_window_tokens: 86_000, stale: false,
      },
    ],
  });
});

test('liveSessionView shows idle and omits zero deltas', () => {
  const view = liveSessionView({
    active_sessions: 0,
    window_tokens: 0,
    window_new_tokens: 0,
    claude: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0, delta_tokens: 0 },
    codex: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0, delta_tokens: 0 },
  });

  assert.equal(view.header, 'idle');
  assert.deepEqual(view.rows.map(({ detail }) => detail), ['0 active', '0 active']);
});

test('an app is working while it has an active session it can report', () => {
  assert.deepEqual(workingProviders({
    claude: { ok: true, active_sessions: 2 },
    codex: { ok: true, active_sessions: 0 },
  }), ['claude']);
  assert.deepEqual(workingProviders({
    claude: { ok: true, stale: true, active_sessions: 1 },
    codex: { ok: true, active_sessions: 3 },
  }), ['claude', 'codex']);
  assert.deepEqual(workingProviders({ claude: { ok: false, active_sessions: 4 } }), []);
  assert.deepEqual(workingProviders(null), []);
});

test('liveSessionView preserves stale state in row data', () => {
  const view = liveSessionView({
    active_sessions: 1,
    window_tokens: 42_000,
    window_new_tokens: 4_200,
    claude: {
      ok: true, stale: true, window_tokens: 42_000, window_new_tokens: 4_200,
      active_sessions: 1, delta_tokens: 500,
    },
    codex: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0, delta_tokens: 0 },
  });

  assert.deepEqual(view.rows[0], {
    key: 'claude',
    label: 'Claude',
    color: 'var(--ccu-claude)',
    detail: '1 active · stale',
    value: '4.2K',
    raw_window_tokens: 42_000,
    stale: true,
  });
});

test('liveSessionView hides unavailable values and uses an em dash header', () => {
  const view = liveSessionView({
    active_sessions: null,
    window_tokens: null,
    claude: { ok: false, window_tokens: 42_000, error: 'scan failed' },
    codex: { ok: false, window_tokens: 86_000, error: 'scan failed' },
  });

  assert.equal(view.header, '—');
  assert.deepEqual(view.rows.map(({ detail, value, stale }) => ({ detail, value, stale })), [
    { detail: 'unavailable', value: '—', stale: false },
    { detail: 'unavailable', value: '—', stale: false },
  ]);
});

test('liveSessionView treats a fully unavailable cold snapshot as unknown, not idle', () => {
  const unavailable = { ok: false, window_tokens: null, active_sessions: 0, error: 'scan failed' };
  const view = liveSessionView({
    active_sessions: 0,
    window_tokens: 0,
    claude: unavailable,
    codex: unavailable,
  });
  assert.equal(view.header, '—');
});

test('liveSessionView gracefully models absent live session data', () => {
  assert.deepEqual(liveSessionView(undefined), {
    header: '—',
    window: 'recent',
    rows: [
      { key: 'claude', label: 'Claude', color: 'var(--ccu-claude)', detail: 'unavailable', value: '—', stale: false },
      { key: 'codex', label: 'Codex', color: 'var(--ccu-codex)', detail: 'unavailable', value: '—', stale: false },
    ],
  });
});

test('formatMonthlyActivity requires a reported current-month bucket', () => {
  assert.equal(formatMonthlyActivity({
    ok: true, month: '2026-08', tokens: 0, as_of: '2026-08-01',
  }, 'Aug'), 'Aug 0');
  assert.equal(formatMonthlyActivity({
    ok: true, stale: true, month: '2026-08', tokens: 0, as_of: null,
  }, 'Aug'), 'Aug pending');
  assert.equal(formatMonthlyActivity({ ok: false, tokens: null }, 'Aug'), 'Aug pending');
  assert.equal(formatMonthlyActivity({ ok: false, tokens: null }, null), null);
});

test('combinedMonthlyTokenTotal only reports a total that includes every provider', () => {
  const reported = (tokens) => ({
    ok: true, month: '2026-08', tokens, as_of: '2026-08-07',
  });
  assert.equal(combinedMonthlyTokenTotal([reported(8_000), reported(4_000)]), 12_000);
  assert.equal(combinedMonthlyTokenTotal([reported(0), reported(0)]), 0);

  // A partial total would look authoritative while silently omitting usage.
  assert.equal(combinedMonthlyTokenTotal([reported(8_000), { ok: false, tokens: null }]), null);
  assert.equal(combinedMonthlyTokenTotal([reported(8_000), { ok: true, month: '2026-08', tokens: 5, as_of: null }]), null);
  // An as_of from another month cannot be verified against this month's total.
  assert.equal(combinedMonthlyTokenTotal([reported(8_000), { ok: true, month: '2026-08', tokens: 5, as_of: '2026-07-31' }]), null);
  assert.equal(combinedMonthlyTokenTotal([]), null);
  assert.equal(combinedMonthlyTokenTotal(null), null);
});

test('combinedDailyTokenTotal only reports a total for the current day from every provider', () => {
  const reported = (dayTokens) => ({
    ok: true, day: '2026-08-07', day_tokens: dayTokens,
  });
  assert.equal(combinedDailyTokenTotal([reported(8_000), reported(4_000)], '2026-08-07'), 12_000);
  assert.equal(combinedDailyTokenTotal([reported(8_000), { ok: true, day: '2026-08-06', day_tokens: 4_000 }], '2026-08-07'), null);
  assert.equal(combinedDailyTokenTotal([reported(8_000), { ok: true, day: '2026-08-07', day_tokens: null }], '2026-08-07'), null);
});

test('monthShortLabel names a month key and rejects anything else', () => {
  assert.equal(monthShortLabel('2026-01'), 'Jan');
  assert.equal(monthShortLabel('2026-08'), 'Aug');
  assert.equal(monthShortLabel('2026-12'), 'Dec');
  assert.equal(monthShortLabel('2026-13'), null);
  assert.equal(monthShortLabel('2026-00'), null);
  assert.equal(monthShortLabel('nonsense'), null);
  assert.equal(monthShortLabel(null), null);
});

test('monthLongLabel spells out a month key and rejects anything else', () => {
  assert.equal(monthLongLabel('2026-01'), 'January');
  assert.equal(monthLongLabel('2026-09'), 'September');
  assert.equal(monthLongLabel('2026-12'), 'December');
  assert.equal(monthLongLabel('2026-13'), null);
  assert.equal(monthLongLabel('2026-00'), null);
  assert.equal(monthLongLabel('nonsense'), null);
  assert.equal(monthLongLabel(null), null);
});

const WEEKLY_BLOCKS = {
  claude: { ok: true, bars: [{ key: 'weekly', label: 'Weekly', percent: 40, resets_at: null }] },
  codex: { ok: true, bars: [{ key: 'weekly', label: 'Weekly', percent: 60, resets_at: null }] },
};

test('weeklySummaryView averages two providers across one shared track', () => {
  assert.deepEqual(weeklySummaryView([
    { key: 'claude', block: WEEKLY_BLOCKS.claude },
    { key: 'codex', block: WEEKLY_BLOCKS.codex },
  ]), {
    label: 'Weekly combined',
    percent: 50,
    segments: [
      { key: 'claude', color: 'var(--ccu-claude)', width: 20 },
      { key: 'codex', color: 'var(--ccu-codex)', width: 30 },
    ],
  });
});

// Alone, halving Codex's weekly would draw 60% as a track that is 30% full.
test('weeklySummaryView gives a lone provider the whole track', () => {
  assert.deepEqual(weeklySummaryView([{ key: 'codex', block: WEEKLY_BLOCKS.codex }]), {
    label: 'Weekly',
    percent: 60,
    segments: [{ key: 'codex', color: 'var(--ccu-codex)', width: 60 }],
  });
});

test('weeklySummaryView counts a provider with no reported weekly as empty', () => {
  const noPlan = { ok: true, bars: [{ key: 'weekly', label: 'Weekly', percent: null }] };
  assert.deepEqual(weeklySummaryView([
    { key: 'claude', block: noPlan },
    { key: 'codex', block: WEEKLY_BLOCKS.codex },
  ]), {
    label: 'Weekly combined',
    percent: 30,
    segments: [
      { key: 'claude', color: 'var(--ccu-claude)', width: 0 },
      { key: 'codex', color: 'var(--ccu-codex)', width: 30 },
    ],
  });
});

// The weekly window is seven days ending at resets_at, so the day it is on
// comes from how long is left, not from the calendar.
test('weeklyDaysStarted counts the days of the weekly window begun so far, today included', () => {
  const now = 1_000_000;
  const day = 86400;
  const cases = [
    { left: 7 * day, want: 1 },
    { left: 6.5 * day, want: 1 },
    { left: 3.2 * day, want: 4 },
    { left: 4 * day, want: 4 },
    { left: 4 * day + 1, want: 3 },
    { left: 0.1 * day, want: 7 },
    { left: 1, want: 7 },
    { left: 7.5 * day, want: 1 },
  ];
  for (const { left, want } of cases) {
    assert.equal(weeklyDaysStarted(now + left, now), want, `${left / day} days left`);
  }
});

test('weeklyDaysStarted has no answer once the window has reset or when it is unknown', () => {
  const now = 1_000_000;
  assert.equal(weeklyDaysStarted(now, now), null);
  assert.equal(weeklyDaysStarted(now - 5, now), null);
  assert.equal(weeklyDaysStarted(null, now), null);
  assert.equal(weeklyDaysStarted(undefined, now), null);
});

test('weeklySummaryView draws an empty track when no provider is shown', () => {
  assert.deepEqual(weeklySummaryView([]), { label: 'Weekly', percent: 0, segments: [] });
});

const TWO_PROVIDER_LIVE = {
  active_sessions: 3,
  active_window_seconds: 900,
  window_tokens: 128_000,
  window_new_tokens: 42_000,
  claude: {
    ok: true, window_tokens: 42_000, window_new_tokens: 12_000, active_sessions: 1,
  },
  codex: {
    ok: true, window_tokens: 86_000, window_new_tokens: 30_000, active_sessions: 2,
  },
};

test('liveSessionView limited to Codex drops the Claude row and retotals the header', () => {
  const view = liveSessionView(TWO_PROVIDER_LIVE, ['codex']);
  assert.equal(view.header, '30K');
  assert.deepEqual(view.rows.map((row) => row.key), ['codex']);
});

// The snapshot's own totals cover both providers, so the header has to be
// rebuilt from the shown ones or a hidden Claude session would read as active.
test('liveSessionView limited to Codex is idle while only Claude is running', () => {
  const view = liveSessionView({
    ...TWO_PROVIDER_LIVE,
    codex: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
  }, ['codex']);
  assert.equal(view.header, 'idle');
});

test('liveSessionView still covers both providers when given no restriction', () => {
  assert.equal(liveSessionView(TWO_PROVIDER_LIVE).header, '42K');
});

const GITHUB_NOW = 1790838000; // 2026-10-01 07:00 UTC
const GITHUB_READING = {
  ok: true, stale: false, error: null, org: 'example-org', plan: 'enterprise',
  used_minutes: 134, included_minutes: 50_000, month: '2026-10',
  resets_at: 1793491200, as_of: GITHUB_NOW,
};

test('githubActionsView shows minutes used of the allowance and whole days to the reset', () => {
  assert.deepEqual(githubActionsView(GITHUB_READING, GITHUB_NOW), {
    percent: 0.268,
    level: 'good',
    countdown: '30d',
    used: '134',
    included: '50k',
    stale: false,
    title: 'example-org · 134 of 50,000 included minutes this month',
    piecesStarted: 1,
    perDay: '134/day',
  });
});

// Minutes so far divided by the days of the billing month so far, today
// included, so a busy first hour on the 1st reads as one day's use, not 24.
test('githubActionsView averages the minutes over the days of the month so far', () => {
  const october = 1790812800; // 2026-10-01 00:00 UTC
  const perDayAt = (at, used) => githubActionsView({ ...GITHUB_READING, used_minutes: used }, at).perDay;
  const oct15 = october + 14 * 86400 + 9 * 3600; // 09:00 UTC, day 15
  assert.equal(perDayAt(oct15, 32_047), '2.1k/day');
  assert.equal(perDayAt(oct15, 1_787), '119/day');
  assert.equal(perDayAt(oct15, 14_994), '1k/day'); // 999.6 rounds up into thousands
  assert.equal(perDayAt(oct15, 0), '0/day');
  assert.equal(perDayAt(october + 60, 1_000), '1k/day');
  assert.equal(perDayAt(1793491200 - 1, 62_000), '2k/day'); // day 31

  const november = { ...GITHUB_READING, month: '2026-11', resets_at: 1796083200 };
  assert.equal(githubActionsView({ ...november, used_minutes: 450 }, 1793491200).perDay, '450/day');
  assert.equal(githubActionsView({ ...november, used_minutes: 450 }, 1793491200 + 86400).perDay, '225/day');
});

// The allowance is cut into ten equal pieces, each owed a tenth of the billing
// month, so October's run 3.1 days and November's 3. Counts the current piece.
test('githubActionsView counts the tenths of the billing month begun so far', () => {
  const october = 1790812800; // 2026-10-01 00:00 UTC
  const tenth = 267_840; // 3.1 days
  const cases = [
    { at: october + 1, want: 1 },
    { at: GITHUB_NOW, want: 1 },
    { at: october + tenth - 1, want: 1 },
    { at: october + tenth, want: 2 },
    { at: october + 9.5 * 86400, want: 4 },
    { at: 1793491200 - 1, want: 10 },
  ];
  for (const { at, want } of cases) {
    assert.equal(githubActionsView(GITHUB_READING, at).piecesStarted, want, `${(at - october) / 86400} days in`);
  }

  const november = { ...GITHUB_READING, month: '2026-11', resets_at: 1796083200 };
  assert.equal(githubActionsView(november, 1793491200 + 6 * 86400 - 1).piecesStarted, 2);
  assert.equal(githubActionsView(november, 1793491200 + 6 * 86400).piecesStarted, 3);
});

test('githubActionsView colours like the limit bars and stops the bar at full', () => {
  const busy = githubActionsView({ ...GITHUB_READING, used_minutes: 41_500 }, GITHUB_NOW);
  assert.equal(busy.used, '41,500');
  assert.equal(busy.level, 'warn');
  const over = githubActionsView({ ...GITHUB_READING, used_minutes: 52_000 }, GITHUB_NOW);
  assert.equal(over.used, '52,000');
  assert.equal(over.percent, 100);
  assert.equal(over.level, 'crit');
});

// Whole hours on the last day and minutes in its final hour, so the countdown
// and the daily average still fit on the row together.
test('githubActionsView counts down in hours, then minutes, on the last day', () => {
  const view = githubActionsView(GITHUB_READING, 1793491200 - 5 * 3600 - 120);
  assert.equal(view.countdown, '5h');
  assert.equal(githubActionsView(GITHUB_READING, 1793491200 - 23 * 3600 - 59 * 60).countdown, '23h');
  assert.equal(githubActionsView(GITHUB_READING, 1793491200 - 59 * 60 - 30).countdown, '59m');
});

test('githubActionsView says when the line is an old reading', () => {
  const view = githubActionsView({ ...GITHUB_READING, stale: true, error: 'offline' }, GITHUB_NOW);
  assert.equal(view.stale, true);
  assert.match(view.title, /last reading, GitHub did not answer$/);
});

test('githubActionsView draws nothing for a failed, malformed, or last-month reading', () => {
  assert.equal(githubActionsView(null, GITHUB_NOW), null);
  assert.equal(githubActionsView({ ok: false, error: 'gh missing' }, GITHUB_NOW), null);
  assert.equal(githubActionsView({ ...GITHUB_READING, used_minutes: null }, GITHUB_NOW), null);
  assert.equal(githubActionsView({ ...GITHUB_READING, included_minutes: 0 }, GITHUB_NOW), null);
  assert.equal(githubActionsView(GITHUB_READING, 1793491200), null);
});

test('formatAge says how long ago a reading was taken', () => {
  assert.equal(formatAge(1000, 1030), 'just now');
  assert.equal(formatAge(1000, 1000 + 12 * 60), '12m ago');
  assert.equal(formatAge(1000, 1000 + 9 * 3600 + 120), '9h ago');
  assert.equal(formatAge(1000, 1000 + 3 * 86400), '3d ago');
  assert.equal(formatAge(null, 1000), null);
});

test('agedBars empties the windows whose reset has passed since the reading', () => {
  const now = 100 * 86400;
  assert.deepEqual(agedBars([
    { key: 'session', label: 'Session', percent: 31, resets_at: now - 60 },
    { key: 'weekly', label: 'Weekly', percent: 22, resets_at: now - 86400 },
    { key: 'top', label: 'Fable', percent: 4, resets_at: now + 60 },
    { key: 'weekly', label: 'Weekly', percent: null, resets_at: now - 60 },
  ], now), [
    { key: 'session', label: 'Session', percent: 0, resets_at: null },
    { key: 'weekly', label: 'Weekly', percent: 0, resets_at: now + 6 * 86400 },
    { key: 'top', label: 'Fable', percent: 4, resets_at: now + 60 },
    { key: 'weekly', label: 'Weekly', percent: null, resets_at: now - 60 },
  ]);
});

test('a login that cannot be read gets a last-reading notice and dimmed bars', () => {
  const block = {
    ok: true, stale: true, error: 'claude token expired — re-auth',
    bars: [{ key: 'weekly', label: 'Weekly', percent: 22, resets_at: null }],
  };
  const view = providerGroupPresentation(block, 1000 + 9 * 3600, {
    title: 'Work', showRateLimit: true, unreadable: true, lastReadAt: 1000,
  });
  assert.deepEqual(view.notice, { kind: 'stale', text: 'Work · last reading', detail: '9h ago' });
  assert.equal(view.barOpacity, 0.45);
});

test('Weekly combined takes each entry colour when it has one', () => {
  const weekly = (percent) => ({ bars: [{ key: 'weekly', label: 'Weekly', percent }] });
  const view = weeklySummaryView([
    { key: 'claude-0', color: CLAUDE_LOGIN_COLORS[0], block: weekly(74) },
    { key: 'claude-1', color: CLAUDE_LOGIN_COLORS[1], block: weekly(22) },
  ]);
  assert.deepEqual(view.segments.map((segment) => segment.color), ['var(--ccu-claude)', '#ecb08a']);
  assert.equal(view.percent, 48);
});
