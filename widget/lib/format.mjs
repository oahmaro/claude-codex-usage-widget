// The widget's stylesheet maps each level to a colour: green, amber, red.
export function levelFor(percent) {
  if (percent > 85) return 'crit';
  if (percent >= 60) return 'warn';
  return 'good';
}

export function formatCountdown(resetsAtSec, nowSec) {
  if (!resetsAtSec) return null;
  let diff = resetsAtSec - nowSec;
  if (diff <= 0) return null;
  const d = Math.floor(diff / 86400); diff -= d * 86400;
  const h = Math.floor(diff / 3600); diff -= h * 3600;
  const m = Math.floor(diff / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatResetExpiry(expiresAtSec) {
  if (typeof expiresAtSec !== 'number' || !Number.isFinite(expiresAtSec)) return null;
  const date = new Date(expiresAtSec * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const hours24 = date.getHours();
  const hour = hours24 % 12 || 12;
  const minute = String(date.getMinutes()).padStart(2, '0');
  const ampm = hours24 >= 12 ? 'PM' : 'AM';
  return `${date.getMonth() + 1}/${date.getDate()}, ${hour}:${minute} ${ampm}`;
}

function formatResetLine(credit, nowSec) {
  const named = typeof credit?.title === 'string' ? credit.title.trim() : '';
  const parts = [named || 'Reset'];
  const expiry = formatResetExpiry(credit?.expires_at);
  if (expiry) parts.push(expiry);
  const remaining = formatCountdown(credit?.expires_at, nowSec);
  if (remaining) parts.push(`in ${remaining}`);
  return parts.join(' · ');
}

export function formatResetCredits(resets, nowSec) {
  const available = resets?.available;
  if (typeof available !== 'number' || !Number.isFinite(available) || available <= 0) {
    return null;
  }
  const count = Math.floor(available);
  const details = Array.isArray(resets.credits) && resets.credits.length
    ? resets.credits
    : [{ title: resets.title, expires_at: resets.expires_at }];
  return {
    value: `+${count}`,
    lines: details.map((credit) => formatResetLine(credit, nowSec)),
  };
}

export function formatRetryAt(retryAtSec, nowSec) {
  if (typeof retryAtSec !== 'number' || !Number.isFinite(retryAtSec)
      || typeof nowSec !== 'number' || !Number.isFinite(nowSec)) return null;
  const remaining = retryAtSec - nowSec;
  if (remaining <= 0) return 'retrying';
  if (remaining < 60) return 'retry <1m';
  return `retry ${Math.ceil(remaining / 60)}m`;
}

// How long ago a reading was taken, for a login the card can no longer read.
export function formatAge(sinceSec, nowSec) {
  if (typeof sinceSec !== 'number' || !Number.isFinite(sinceSec)
      || typeof nowSec !== 'number' || !Number.isFinite(nowSec)) return null;
  const elapsed = Math.max(0, nowSec - sinceSec);
  if (elapsed < 60) return 'just now';
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m ago`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}h ago`;
  return `${Math.floor(elapsed / 86400)}d ago`;
}

function readAgo(sinceSec, nowSec) {
  const age = formatAge(sinceSec, nowSec);
  return age === null ? null : `read ${age}`;
}

const WEEK_SEC = 7 * 86400;

// A last reading drawn as it would be now: a window whose reset has passed is
// empty. A session only restarts at the next message, so it loses its countdown;
// a weekly window rolls on to its next reset.
export function agedBars(bars, nowSec) {
  if (!Array.isArray(bars)) return [];
  return bars.map((bar) => {
    const resets = bar?.resets_at;
    if (typeof bar?.percent !== 'number' || !Number.isFinite(bar.percent)) return bar;
    if (typeof resets !== 'number' || !Number.isFinite(resets) || resets > nowSec) return bar;
    if (bar.key === 'session' || bar.key === '5h') return { ...bar, percent: 0, resets_at: null };
    const weeks = Math.floor((nowSec - resets) / WEEK_SEC) + 1;
    return { ...bar, percent: 0, resets_at: resets + weeks * WEEK_SEC };
  });
}

// Claude Code renews its login only while it runs, so once the login runs out
// the card can't read Claude again until Claude Code is opened.
function needsClaudeCode(error) {
  const text = String(error || '');
  return text.includes('re-auth')
    || text.includes('keychain lookup failed')
    || text.includes('no access token')
    || text.includes('invalid access token');
}

// A column with no bars. The engine's error string picks the sentence; anything
// else stays the generic unavailable line, including a stale reading that still
// has bars (that case uses the notice below, not this text).
export function providerEmptyMessage(error) {
  const text = String(error || '');
  if (text.includes('node runtime missing')) return 'Install Node to run this widget';
  if (needsClaudeCode(text)) return 'Open Claude Code to refresh';
  if (text.includes('spawn codex ENOENT')) return 'Install the Codex CLI and sign in';
  return 'unavailable';
}

// What a provider column says beyond its bars: a line standing in for them when
// there are none, and a notice row when the ones it shows are not current. Only
// Claude reports rate limits; only Codex dims bars that went stale, and a Claude
// login dims only when it can't be read until Claude Code is opened on it.
export function providerGroupPresentation(block, nowSec, options = {}) {
  const {
    title = '', showRateLimit = false, dimStaleBars = false, unreadable = false, lastReadAt = null,
  } = options;
  const hasBars = Array.isArray(block?.bars) && block.bars.length > 0;
  const retry = showRateLimit && block?.error_status === 429
    ? formatRetryAt(block?.retry_at, nowSec)
    : null;
  const emptyRetry = retry?.startsWith('retry ')
    ? `retry in ${retry.slice('retry '.length)}`
    : retry;
  const empty = !hasBars && retry
    ? `rate limited · ${emptyRetry}`
    : providerEmptyMessage(block?.error);
  const notice = !hasBars
    ? null
    : retry
      ? { kind: 'limited', text: `${title} is rate limited`, detail: retry }
      : unreadable
        ? { kind: 'stale', text: `${title} · last reading`, detail: formatAge(lastReadAt, nowSec) }
        : block.stale && needsClaudeCode(block.error)
          ? { kind: 'stale', text: `${title} login expired · open Claude Code`, detail: readAgo(lastReadAt, nowSec) }
          : block.stale
            ? { kind: 'stale', text: `${title} data is stale`, detail: null }
            : null;
  const barOpacity = (dimStaleBars && block?.stale) || (unreadable && hasBars) ? 0.45 : 1;
  return { notice, empty, barOpacity };
}

export function formatTokenCount(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '—';
  const units = ['', 'K', 'M', 'B', 'T'];
  let value = Math.max(0, tokens);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0) return String(Math.round(value));

  value = Math.round(value * 10) / 10;
  if (value >= 1000 && unit < units.length - 1) {
    value = Math.round(value) / 1000;
    unit += 1;
  }
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}${units[unit]}`;
}

// Cached re-reads dominate every raw token count — on a long conversation they
// are almost all of it — so the figure the widget leads with is the part that
// was not a re-read. Both providers are measured the same way for this one, so
// the two halves of a combined total mean the same thing.
export function hasReportedNewActivity(metric) {
  return metric?.ok
    && typeof metric.new_tokens === 'number'
    && Number.isFinite(metric.new_tokens)
    && typeof metric.month === 'string'
    && typeof metric.as_of === 'string'
    && metric.as_of.startsWith(`${metric.month}-`);
}

export function combinedMonthlyNewTokens(metrics) {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;

  let total = 0;
  for (const metric of metrics) {
    if (!hasReportedNewActivity(metric)) return null;
    total += Math.max(0, metric.new_tokens);
  }
  return total;
}

export function hasReportedDailyNewActivity(metric, day) {
  return typeof day === 'string'
    && metric?.ok
    && metric.day === day
    && typeof metric.day_new_tokens === 'number'
    && Number.isFinite(metric.day_new_tokens);
}

export function combinedDailyNewTokens(metrics, day) {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;

  let total = 0;
  for (const metric of metrics) {
    if (!hasReportedDailyNewActivity(metric, day)) return null;
    total += Math.max(0, metric.day_new_tokens);
  }
  return total;
}

export function hasReportedMonthlyActivity(metric) {
  return metric?.ok
    && typeof metric.tokens === 'number'
    && Number.isFinite(metric.tokens)
    && typeof metric.month === 'string'
    && typeof metric.as_of === 'string'
    && metric.as_of.startsWith(`${metric.month}-`);
}

export function formatMonthlyActivity(metric, month) {
  if (!month) return null;
  if (!hasReportedMonthlyActivity(metric)) {
    return `${month} pending`;
  }
  return `${month} ${formatTokenCount(metric.tokens)}`;
}

export function formatMonthlyNewActivity(metric, month) {
  if (!month) return null;
  if (!hasReportedNewActivity(metric)) {
    return `${month} pending`;
  }
  return `${month} ${formatTokenCount(metric.new_tokens)}`;
}

// Only show a combined monthly figure when it includes both providers. A
// partial total would look authoritative while silently omitting usage.
export function combinedMonthlyTokenTotal(metrics) {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;

  let total = 0;
  for (const metric of metrics) {
    if (!hasReportedMonthlyActivity(metric)) return null;
    total += Math.max(0, metric.tokens);
  }
  return total;
}

export function hasReportedDailyActivity(metric, day) {
  return typeof day === 'string'
    && metric?.ok
    && metric.day === day
    && typeof metric.day_tokens === 'number'
    && Number.isFinite(metric.day_tokens);
}

// The daily total also needs both providers. Otherwise, a missing source would
// make a partial number look like the full amount used today.
export function combinedDailyTokenTotal(metrics, day) {
  if (!Array.isArray(metrics) || metrics.length === 0) return null;

  let total = 0;
  for (const metric of metrics) {
    if (!hasReportedDailyActivity(metric, day)) return null;
    total += Math.max(0, metric.day_tokens);
  }
  return total;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function monthIndex(month) {
  const index = Number(String(month || '').slice(5, 7)) - 1;
  return Number.isInteger(index) && index >= 0 && index < 12 ? index : null;
}

export function monthShortLabel(month) {
  const index = monthIndex(month);
  return index === null ? null : MONTH_NAMES[index];
}

export function monthLongLabel(month) {
  const index = monthIndex(month);
  return index === null ? null : MONTH_LONG_NAMES[index];
}

export function formatLiveDetail(metric) {
  if (!metric?.ok) return 'unavailable';
  const count = Number.isInteger(metric.active_sessions) ? Math.max(0, metric.active_sessions) : 0;
  const detail = [`${count} active`];
  if (metric.stale) detail.push('stale');
  return detail.join(' · ');
}

// CSS variables rather than hex, so the widget's stylesheet can switch both
// colours when the Mac is in Dark Mode.
export const PROVIDER_COLORS = { claude: 'var(--ccu-claude)', codex: 'var(--ccu-codex)' };

// Each Claude login keeps its colour by position: the first keeps Claude's own.
export const CLAUDE_LOGIN_COLORS = ['var(--ccu-claude)', '#ecb08a', '#a8492c'];

const LIVE_PROVIDERS = [
  { key: 'claude', label: 'Claude' },
  { key: 'codex', label: 'Codex' },
];

function usableWindowMetric(metric) {
  return metric?.ok
    && typeof metric.window_tokens === 'number'
    && Number.isFinite(metric.window_tokens)
    && typeof metric.window_new_tokens === 'number'
    && Number.isFinite(metric.window_new_tokens);
}

// The window is what makes this reading live. Summing each active session's
// lifetime instead would put a billion-token number under a "live" label while
// describing months of work.
export function liveWindowLabel(live) {
  const seconds = Number.isFinite(live?.active_window_seconds)
    ? Math.max(0, Math.round(live.active_window_seconds))
    : null;
  if (seconds === null || seconds < 60) return 'recent';
  // "min", not "m": beside token counts like "1.1M", "15M" reads as fifteen million.
  return `last ${Math.round(seconds / 60)} min`;
}

// The snapshot's own totals always cover both providers, so a view that shows
// only one has to add its own up. With both shown the two agree, because the
// snapshot totals are themselves the sum of the usable providers.
function shownLiveTotals(live, shown) {
  const usable = shown.map(({ key }) => live?.[key]).filter(usableWindowMetric);
  return {
    any: usable.length > 0,
    newTokens: usable.reduce((sum, metric) => sum + metric.window_new_tokens, 0),
    activeSessions: usable.reduce(
      (sum, metric) => sum + (Number.isInteger(metric.active_sessions) ? metric.active_sessions : 0),
      0,
    ),
  };
}

export function liveSessionView(live, providerKeys) {
  const shown = Array.isArray(providerKeys)
    ? LIVE_PROVIDERS.filter(({ key }) => providerKeys.includes(key))
    : LIVE_PROVIDERS;
  const totals = shownLiveTotals(live, shown);
  const header = !totals.any
    ? '—'
    : totals.activeSessions === 0
      ? 'idle'
      : formatTokenCount(totals.newTokens);
  const rows = shown.map(({ key, label }) => {
    const metric = live?.[key];
    return {
      key,
      label,
      color: PROVIDER_COLORS[key],
      detail: formatLiveDetail(metric),
      value: formatTokenCount(usableWindowMetric(metric) ? metric.window_new_tokens : null),
      ...(usableWindowMetric(metric) ? { raw_window_tokens: metric.window_tokens } : {}),
      stale: Boolean(metric?.stale),
    };
  });
  return { header, window: liveWindowLabel(live), rows };
}

// An app is working while it has a session active in the live window. The
// card's always-moving effects (the light in its bars, the Live dot) follow this.
export function workingProviders(live) {
  return LIVE_PROVIDERS.map(({ key }) => key).filter((key) => {
    const metric = live?.[key];
    return metric?.ok === true && Number.isInteger(metric.active_sessions) && metric.active_sessions > 0;
  });
}

// Each provider gets an equal share of one shared weekly track, so a provider's
// own weekly percentage is scaled down by however many providers are on screen.
// That keeps two providers comparable at a glance, and lets a lone provider fill
// the track it actually owns instead of stopping halfway at 100%.
function weeklyPercent(block) {
  const bar = Array.isArray(block?.bars) ? block.bars.find((b) => b.key === 'weekly') : null;
  return typeof bar?.percent === 'number' && Number.isFinite(bar.percent) ? bar.percent : 0;
}

export function weeklySummaryView(entries) {
  const shown = Array.isArray(entries) ? entries : [];
  const segments = shown.map(({ key, block, color }) => ({
    key,
    color: color ?? PROVIDER_COLORS[key],
    width: weeklyPercent(block) / shown.length,
  }));
  return {
    label: shown.length > 1 ? 'Weekly combined' : 'Weekly',
    percent: Math.round(segments.reduce((sum, segment) => sum + segment.width, 0)),
    segments,
  };
}

function groupedCount(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// The allowance is cut into ten equal pieces, each owed an equal tenth of the
// billing month, so a piece is a round 5,000 of 50,000 minutes whatever the
// month's length. The month runs from midnight UTC on the 1st to resets_at.
export const GITHUB_PIECES = 10;

function githubMonthStart(resetsAtSec) {
  const resets = new Date(resetsAtSec * 1000);
  return Date.UTC(resets.getUTCFullYear(), resets.getUTCMonth() - 1, 1) / 1000;
}

function githubPiecesStarted(resetsAtSec, nowSec) {
  const startSec = githubMonthStart(resetsAtSec);
  const begun = Math.floor(((nowSec - startSec) * GITHUB_PIECES) / (resetsAtSec - startSec)) + 1;
  return Math.min(GITHUB_PIECES, Math.max(1, begun));
}

// The month's minutes over its days so far, today counted as a whole day, so a
// busy first hour on the 1st reads as that day's use, not scaled up to 24.
function githubPerDay(used, resetsAtSec, nowSec) {
  const days = Math.max(1, Math.floor((nowSec - githubMonthStart(resetsAtSec)) / 86400) + 1);
  const average = Math.round(used / days);
  return `${average >= 1000 ? `${Number((average / 1000).toFixed(1))}k` : average}/day`;
}

// One line for GitHub Actions: minutes used out of the plan's allowance, days
// until it resets, and the average a day so far. Anything unreadable, or from
// a month that has already reset, draws nothing rather than a wrong number.
export function githubActionsView(github, nowSec) {
  if (github?.ok !== true) return null;
  const used = github.used_minutes;
  const included = github.included_minutes;
  const resetsAt = github.resets_at;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (typeof included !== 'number' || !Number.isFinite(included) || included <= 0) return null;
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= nowSec) return null;
  const percent = Math.min(100, (used * 100) / included);
  // A month-long countdown needs one unit: days, then hours on the last day,
  // then minutes in its final hour. Two would crowd the row.
  const left = resetsAt - nowSec;
  const countdown = left >= 86400 ? `${Math.floor(left / 86400)}d`
    : left >= 3600 ? `${Math.floor(left / 3600)}h`
      : `${Math.floor(left / 60)}m`;
  const org = typeof github.org === 'string' && github.org ? `${github.org} · ` : '';
  return {
    percent,
    level: levelFor(percent),
    countdown,
    used: groupedCount(used),
    included: `${Number((included / 1000).toFixed(1))}k`,
    stale: github.stale === true,
    title: `${org}${groupedCount(used)} of ${groupedCount(included)} included minutes this month`
      + (github.stale === true ? ' · last reading, GitHub did not answer' : ''),
    piecesStarted: githubPiecesStarted(resetsAt, nowSec),
    perDay: githubPerDay(used, resetsAt, nowSec),
  };
}

// The weekly window is the seven days ending at resets_at, so which day of it
// this is comes from the time left, not the calendar. Counts today, so it runs
// 1..7. Once the window has reset the reading is out of date and gives no day.
export const WEEK_DAYS = 7;

export function weeklyDaysStarted(resetsAtSec, nowSec) {
  if (typeof resetsAtSec !== 'number' || !Number.isFinite(resetsAtSec)) return null;
  const left = resetsAtSec - nowSec;
  if (left <= 0) return null;
  const elapsed = WEEK_DAYS - left / 86400;
  return Math.min(WEEK_DAYS, Math.max(1, Math.floor(elapsed) + 1));
}
