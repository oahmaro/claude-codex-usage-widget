const MAX_CLAUDE_LABEL_LENGTH = 240;

function isoToEpoch(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

// A plan percentage only means something when the provider actually reports one.
// An API-billed account has no plan window, so its usage response carries no
// session/weekly limit at all. Recording that absence as 0% would claim the
// account is idle, and let it overwrite a subscription account's real numbers.
// null means "this account has no plan to report"; 0 means "reported as unused".
function reportedPercent(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return Math.round(candidate);
    }
  }
  return null;
}

export function hasReportedPercent(bar) {
  return typeof bar?.percent === 'number' && Number.isFinite(bar.percent);
}

export function reportsPlanUsage(bars) {
  return Array.isArray(bars) && bars.some(hasReportedPercent);
}

export function normalizeClaude(raw) {
  const limits = Array.isArray(raw?.limits) ? raw.limits : [];
  const byKind = (k) => limits.find((l) => l.kind === k);
  const session = byKind('session');
  const weeklyAll = byKind('weekly_all');
  const scoped = limits.find((l) => {
    const displayName = l.scope?.model?.display_name;
    return l.group === 'weekly'
      && typeof displayName === 'string'
      && displayName.slice(0, MAX_CLAUDE_LABEL_LENGTH).trim().length > 0;
  });

  const bars = [
    {
      key: 'session',
      label: 'Session',
      percent: reportedPercent(session?.percent, raw?.five_hour?.utilization),
      resets_at: isoToEpoch(session?.resets_at ?? raw?.five_hour?.resets_at),
    },
    {
      key: 'weekly',
      label: 'Weekly',
      percent: reportedPercent(weeklyAll?.percent, raw?.seven_day?.utilization),
      resets_at: isoToEpoch(weeklyAll?.resets_at ?? raw?.seven_day?.resets_at),
    },
  ];

  if (scoped) {
    bars.push({
      key: 'top',
      label: scoped.scope.model.display_name,
      percent: reportedPercent(scoped.percent),
      resets_at: isoToEpoch(scoped.resets_at),
    });
  }
  return bars;
}

// Extra usage is billed in cents on top of the plan. Both figures have to be
// present; a partial object is not a balance we can show.
export function normalizeClaudeExtraUsage(raw) {
  const extra = raw?.extra_usage;
  if (!extra || typeof extra !== 'object') return null;
  const used = extra.used_credits;
  const limit = extra.monthly_limit;
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return null;
  return {
    used_credits: Math.max(0, Math.round(used)),
    monthly_limit: Math.max(0, Math.round(limit)),
  };
}

// The names claude.ai gives a reset in Settings → Usage, from what it refills.
function claudeResetTitle(clears) {
  if (!Array.isArray(clears)) return 'Reset';
  const session = clears.includes('five_hour');
  const weekly = clears.some((limit) => typeof limit === 'string' && limit.startsWith('seven_day'));
  if (session && weekly) return 'Full reset';
  if (session) return '5-hour reset';
  if (weekly) return 'Weekly reset';
  return 'Reset';
}

// A grant holds a handful of resets; a corrupt count still lists only a few rows.
const MAX_CLAUDE_RESET_ROWS = 10;

// Claude's free limit resets, in the same shape as banked Codex resets. The
// server only fills the block in for a recent Claude Code (see claude.mjs).
export function normalizeClaudeResets(raw) {
  const block = raw?.cedar_ember;
  if (block?.eligible !== true || !Array.isArray(block.grants)) return null;
  const grants = block.grants
    .filter((grant) => Number.isSafeInteger(grant?.resets_left) && grant.resets_left > 0
      && grant.paused !== true)
    .map((grant) => ({
      left: grant.resets_left,
      row: { expires_at: isoToEpoch(grant.ends_at), title: claudeResetTitle(grant.clears) },
    }))
    .sort((a, b) => {
      if (a.row.expires_at == null) return 1;
      if (b.row.expires_at == null) return -1;
      return a.row.expires_at - b.row.expires_at;
    });
  if (grants.length === 0) return null;
  const credits = [];
  for (const { left, row } of grants) {
    for (let index = 0; index < left && credits.length < MAX_CLAUDE_RESET_ROWS; index += 1) {
      credits.push({ ...row });
    }
  }
  return {
    available: grants.reduce((sum, grant) => sum + grant.left, 0),
    expires_at: credits[0].expires_at,
    title: credits[0].title,
    credits,
  };
}

// Pure mapper: rate-limit windows → bars. A valid live read is trusted as-is
// (including an all-zero one); the caller only falls back to disk on a hard
// failure, so there is no synthetic-vs-real classification to do here.
export function normalizeCodex(rl) {
  const windows = [rl?.primary, rl?.secondary].filter(Boolean);
  const short = windows.find((window) => window.windowDurationMins === 300)
    ?? (windows.length > 1 && !windows.some((window) => window.windowDurationMins != null) ? rl.primary : null);
  const weekly = windows.find((window) => window.windowDurationMins === 10080)
    ?? (windows.length > 1 && !windows.some((window) => window.windowDurationMins != null) ? rl.secondary : null);
  if (!weekly) throw new Error('codex: missing weekly window');

  const bars = [];
  if (short) {
    bars.push({ key: '5h', label: '5-hour', percent: Math.round(short.usedPercent ?? 0), resets_at: short.resetsAt ?? null });
  }
  bars.push({ key: 'weekly', label: 'Weekly', percent: Math.round(weekly.usedPercent ?? 0), resets_at: weekly.resetsAt ?? null });
  return bars;
}

const MAX_RESET_TITLE_LENGTH = 80;

function normalizeResetCredit(credit) {
  if (credit == null || typeof credit !== 'object') return null;
  if (credit.status != null && credit.status !== 'available') return null;
  const title = typeof credit.title === 'string'
    ? credit.title.slice(0, MAX_RESET_TITLE_LENGTH).trim()
    : '';
  const expiresAt = typeof credit.expiresAt === 'number' && Number.isFinite(credit.expiresAt)
    ? credit.expiresAt
    : null;
  const row = { expires_at: expiresAt };
  if (title) row.title = title;
  return row;
}

// Banked Codex resets live beside the rate-limit windows on the same RPC.
// availableCount is the source of truth; detail rows are optional and may be
// shorter than the count. IDs stay out of the widget payload.
export function normalizeCodexResetCredits(summary) {
  const available = summary?.availableCount;
  if (typeof available !== 'number' || !Number.isFinite(available) || available < 0) {
    return null;
  }
  const details = [];
  if (Array.isArray(summary.credits)) {
    for (const credit of summary.credits) {
      const row = normalizeResetCredit(credit);
      if (row) details.push(row);
    }
    details.sort((a, b) => {
      if (a.expires_at == null) return 1;
      if (b.expires_at == null) return -1;
      return a.expires_at - b.expires_at;
    });
  }
  const soonest = details[0];
  const resets = {
    available: Math.floor(available),
    expires_at: soonest?.expires_at ?? null,
  };
  if (soonest?.title) resets.title = soonest.title;
  if (details.length) resets.credits = details;
  return resets;
}

function finiteCredit(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Prepaid Codex credits, not dollars. Distinct from rateLimitResetCredits,
// which is the banked "+N" reset pill. The balance is only attached when a
// payload actually carries one — the app-server reply often does not.
export function normalizeCodexCreditBalance(source) {
  const candidates = [
    source?.credits?.balance,
    source?.creditBalance,
    source?.creditsBalance,
    source?.rateLimits?.credits?.balance,
    source?.rateLimits?.creditBalance,
    source?.rateLimits?.creditsBalance,
  ];
  for (const candidate of candidates) {
    const value = finiteCredit(candidate);
    if (value == null) continue;
    return Math.round(Math.max(0, value) * 100) / 100;
  }
  return null;
}
