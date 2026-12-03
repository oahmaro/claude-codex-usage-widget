function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

// Two quantities come out of every usage record, and they answer different
// questions. `tokens` is everything the provider counted, cached context
// included — on a long conversation that is overwhelmingly the same text being
// re-read each turn, so it tracks how long the session got rather than how much
// work happened. `new_tokens` drops the re-reads and keeps only content that had
// not been sent before plus what the model wrote back.
export function claudeUsageFromRecord(record) {
  const message = record?.message;
  const usage = message?.usage;
  if (message?.role !== 'assistant' || !usage || typeof usage !== 'object') return null;
  const timestampMs = Date.parse(record?.timestamp);
  if (!Number.isFinite(timestampMs)) return null;

  // Claude reports cache creation separately from input, so new content is
  // input + freshly written cache, and only cache reads are excluded.
  const newTokens = finiteNonNegative(usage.input_tokens)
    + finiteNonNegative(usage.output_tokens)
    + finiteNonNegative(usage.cache_creation_input_tokens);
  return {
    id: message.id ?? record.requestId ?? null,
    timestamp_ms: timestampMs,
    tokens: newTokens + finiteNonNegative(usage.cache_read_input_tokens),
    new_tokens: newTokens,
  };
}

// Codex folds cached tokens into its input count rather than reporting them
// alongside it, so new content is whatever input was not served from cache.
export function codexNewTokens(usage) {
  const input = finiteNonNegative(usage?.input_tokens);
  const cached = Math.min(input, finiteNonNegative(usage?.cached_input_tokens));
  return input - cached + finiteNonNegative(usage?.output_tokens);
}

export function normalizeCodexMonthlyActivity(accountUsage, month, day = null) {
  if (!Array.isArray(accountUsage?.dailyUsageBuckets)) {
    throw new Error('codex token activity: daily buckets unavailable');
  }

  let tokens = 0;
  let asOf = null;
  let dayTokens = 0;
  let hasDayBucket = false;
  for (const bucket of accountUsage.dailyUsageBuckets) {
    if (typeof bucket?.startDate !== 'string') continue;
    if (!bucket.startDate.startsWith(`${month}-`)) continue;
    if (asOf === null || bucket.startDate > asOf) asOf = bucket.startDate;
    tokens += finiteNonNegative(bucket.tokens);
    if (bucket.startDate === day) {
      hasDayBucket = true;
      dayTokens += finiteNonNegative(bucket.tokens);
    }
  }
  if (asOf === null) {
    throw new Error(`codex token activity: no daily bucket for ${month}`);
  }
  return {
    tokens,
    ...(typeof day === 'string' ? { day_tokens: hasDayBucket ? dayTokens : null } : {}),
    as_of: asOf,
  };
}

function usableLocal(local) {
  return local?.ok === true
    && typeof local.tokens === 'number'
    && Number.isFinite(local.tokens);
}

function usableLocalDay(local) {
  return usableLocal(local)
    && typeof local.day_tokens === 'number'
    && Number.isFinite(local.day_tokens);
}

// OpenAI publishes a token total per day for the whole account, which covers
// every machine and is the number the Codex app itself shows — but it only
// publishes a day once that day is behind it. Local session files are the
// opposite: current to the second, blind to other machines, and (measured
// against the published totals) roughly twice as large, because a day's
// published figure is not the sum of each turn's reported usage.
//
// So take the published days when they exist and let the local scan cover only
// today, which the account has not reported yet. `new_tokens` always comes from
// the local scan: the published buckets are a single number with no cached /
// uncached split to extract.
export function codexMonthlyActivity({ account, local, day }) {
  const newTokens = usableLocal(local)
    ? { new_tokens: local.new_tokens ?? null, day_new_tokens: local.day_new_tokens ?? null }
    : { new_tokens: null, day_new_tokens: null };

  // An account reading with no day behind it is not a month total — it is the
  // account saying it has nothing for this month yet, which the local scan can
  // answer. Only a reading anchored to a real published day displaces it.
  const accountReported = account?.ok === true
    && typeof account.tokens === 'number'
    && Number.isFinite(account.tokens)
    && typeof account.as_of === 'string';

  if (!accountReported) {
    if (!usableLocal(local)) {
      return {
        ok: false,
        error: account?.error ?? local?.error ?? 'codex token activity unavailable',
      };
    }
    return { ...local, ...newTokens, scope: 'local' };
  }

  // A published bucket for today means the account has already begun counting
  // it, so adding the local figure on top would count today twice.
  const accountReportedToday = typeof account.day_tokens === 'number'
    && Number.isFinite(account.day_tokens);
  const addLocalToday = !accountReportedToday && usableLocalDay(local);
  const localToday = addLocalToday ? Math.max(0, local.day_tokens) : 0;

  return {
    ok: true,
    stale: Boolean(account.stale) || Boolean(local?.stale),
    error: account.error ?? null,
    tokens: Math.max(0, account.tokens) + localToday,
    day_tokens: accountReportedToday
      ? Math.max(0, account.day_tokens)
      : addLocalToday ? localToday : null,
    ...newTokens,
    as_of: addLocalToday && typeof day === 'string' ? day : account.as_of ?? null,
    scope: accountReportedToday || !addLocalToday ? 'account' : 'account+local',
  };
}
