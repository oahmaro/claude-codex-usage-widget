function providerDiagnostics(result) {
  return {
    ...(typeof result?.error_status === 'number' && Number.isFinite(result.error_status)
      ? { error_status: result.error_status }
      : {}),
    ...(typeof result?.retry_at === 'number' && Number.isFinite(result.retry_at)
      ? { retry_at: result.retry_at }
      : {}),
    ...(typeof result?.request_id === 'string' && result.request_id.length
      ? { request_id: result.request_id }
      : {}),
  };
}

function resolveResets(result, cached) {
  if (result && Object.hasOwn(result, 'resets')) return result.resets ?? null;
  return cached?.resets ?? null;
}

export function usableExtraUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const used = value.used_credits;
  const limit = value.monthly_limit;
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return null;
  return {
    used_credits: Math.max(0, Math.round(used)),
    monthly_limit: Math.max(0, Math.round(limit)),
  };
}

const MAX_RESET_TITLE_LENGTH = 80;
const MAX_RESET_ROWS = 10;

function usableResetFields(value) {
  const row = {
    expires_at: Number.isSafeInteger(value?.expires_at) ? value.expires_at : null,
  };
  if (typeof value?.title === 'string') row.title = value.title.slice(0, MAX_RESET_TITLE_LENGTH);
  return row;
}

// Limit resets read back from a file on disk, before they reach the card.
export function usableResets(value) {
  if (!Number.isSafeInteger(value?.available) || value.available <= 0) return null;
  const resets = { available: value.available, ...usableResetFields(value) };
  if (Array.isArray(value.credits)) {
    const credits = value.credits
      .filter((credit) => credit !== null && typeof credit === 'object')
      .slice(0, MAX_RESET_ROWS)
      .map(usableResetFields);
    if (credits.length) resets.credits = credits;
  }
  return resets;
}

function usableCreditBalance(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(Math.max(0, value) * 100) / 100;
}

// extra_usage is authoritative on a fresh Claude read (absence means none).
// credits_balance is only updated when the Codex reply actually includes it.
function carried(result, cached, key, { authoritative, accept }) {
  if (result && Object.hasOwn(result, key)) return accept(result[key]);
  if (authoritative && result?.ok && !result.stale) return null;
  return accept(cached?.[key]);
}

export function resolveProvider(result, cached) {
  const resets = resolveResets(result, cached);
  const extras = resets != null ? { resets } : {};
  const extraUsage = carried(result, cached, 'extra_usage', {
    authoritative: true,
    accept: usableExtraUsage,
  });
  const creditsBalance = carried(result, cached, 'credits_balance', {
    authoritative: false,
    accept: usableCreditBalance,
  });
  if (extraUsage) extras.extra_usage = extraUsage;
  if (creditsBalance != null) extras.credits_balance = creditsBalance;
  if (result.ok && !result.stale && typeof result.account === 'string') {
    extras.account = result.account;
  }
  if (result.ok) {
    return { ok: true, stale: !!result.stale, error: null, bars: result.bars, ...extras };
  }
  const diagnostics = providerDiagnostics(result);
  if (cached && Array.isArray(cached.bars) && cached.bars.length) {
    return {
      ok: true, stale: true, error: result.error, ...diagnostics, bars: cached.bars, ...extras,
    };
  }
  return {
    ok: false, stale: false, error: result.error, ...diagnostics, bars: [], ...extras,
  };
}

function optionalCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null;
}

export function resolveTokenMetric(result, cached, { month, day, scope }) {
  const daily = typeof day === 'string'
    ? {
        day,
        day_tokens: optionalCount(result?.day_tokens),
        day_new_tokens: optionalCount(result?.day_new_tokens),
      }
    : {};
  if (result?.ok) {
    return {
      ok: true,
      stale: !!result.stale,
      error: result.error ?? null,
      month,
      ...daily,
      // A caller that already knows where its numbers came from keeps its own
      // label; a plain local or account reading takes the one it was given.
      scope: result.scope ?? scope,
      tokens: result.tokens,
      new_tokens: optionalCount(result.new_tokens),
      as_of: result.as_of ?? null,
    };
  }
  if (cached?.ok
      && cached.month === month
      && typeof cached.tokens === 'number'
      && typeof cached.as_of === 'string'
      && cached.as_of.startsWith(`${month}-`)) {
    return { ...cached, stale: true, error: result?.error ?? 'unavailable' };
  }
  return {
    ok: false,
    stale: false,
    error: result?.error ?? 'unavailable',
    month,
    ...daily,
    scope,
    tokens: null,
    new_tokens: null,
    as_of: null,
  };
}
