function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function dayKeyFromMs(timestampMs) {
  const date = new Date(timestampMs);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function projectLabel(cwd) {
  if (typeof cwd !== 'string') return null;
  const parts = cwd.split('/').filter(Boolean);
  if (!parts.length) return null;
  const worktrees = parts.lastIndexOf('worktrees');
  if (worktrees >= 0 && parts[worktrees + 2]) return parts[worktrees + 2].slice(0, 80);
  return parts[parts.length - 1].slice(0, 80);
}

function usableTimestamp(raw) {
  const timestampMs = Date.parse(raw);
  if (!Number.isFinite(timestampMs)) return null;
  // Ignore a clock that is more than a day ahead. A stale line is still usage.
  if (timestampMs > Date.now() + 26 * 60 * 60 * 1000) return null;
  return timestampMs;
}

// Last line for a message id wins: Claude rewrites the same assistant turn
// with a usage snapshot that grows while the response streams.
export function claudeSpendFromRecord(record) {
  if (record?.type !== 'assistant') return null;
  const message = record.message;
  const usage = message?.usage;
  const model = message?.model;
  if (!usage || typeof usage !== 'object' || typeof model !== 'string' || !model || model === '<synthetic>') {
    return null;
  }
  const timestampMs = usableTimestamp(record.timestamp);
  if (timestampMs === null) return null;
  const cacheWriteTotal = finiteNonNegative(usage.cache_creation_input_tokens);
  const write5m = finiteNonNegative(usage.cache_creation?.ephemeral_5m_input_tokens);
  const write1h = finiteNonNegative(usage.cache_creation?.ephemeral_1h_input_tokens);
  const id = message.id == null ? '' : String(message.id);
  const requestId = record.requestId == null ? '' : String(record.requestId);
  return {
    t: timestampMs,
    model,
    project: projectLabel(record.cwd),
    uncached: finiteNonNegative(usage.input_tokens),
    cached: finiteNonNegative(usage.cache_read_input_tokens),
    w5: write5m + write1h > 0 ? write5m : cacheWriteTotal,
    w1: write1h,
    output: finiteNonNegative(usage.output_tokens),
    key: id || requestId ? `${id}|${requestId}` : null,
  };
}

export function emptyCodexContext() {
  return { model: null, cwd: null, signature: null, lastTotal: null };
}

// `last_token_usage` is the per-turn delta. `total_token_usage` is cumulative
// and is only used to cap a first record whose delta exceeds the whole session.
export function codexSpendFromRecord(record, context) {
  const next = {
    model: context?.model ?? null,
    cwd: context?.cwd ?? null,
    signature: context?.signature ?? null,
    lastTotal: context?.lastTotal ?? null,
  };
  if (record?.type === 'turn_context' || record?.type === 'session_meta') {
    if (typeof record.payload?.model === 'string' && record.payload.model) next.model = record.payload.model;
    if (typeof record.payload?.cwd === 'string') next.cwd = record.payload.cwd;
    return { context: next, entry: null };
  }
  if (record?.type !== 'event_msg' || record?.payload?.type !== 'token_count') {
    return { context: next, entry: null };
  }
  const usage = record.payload.info?.last_token_usage;
  if (!usage || typeof usage !== 'object') return { context: next, entry: null };
  let signature;
  try { signature = JSON.stringify(usage); }
  catch { return { context: next, entry: null }; }
  if (signature === next.signature) return { context: next, entry: null };
  next.signature = signature;

  const timestampMs = usableTimestamp(record.timestamp);
  const total = record.payload.info?.total_token_usage?.total_tokens;
  if (typeof total === 'number' && Number.isFinite(total)) next.lastTotal = Math.max(0, total);
  if (timestampMs === null) return { context: next, entry: null };

  const input = finiteNonNegative(usage.input_tokens);
  const cached = Math.min(input, finiteNonNegative(usage.cached_input_tokens));
  let entry = {
    t: timestampMs,
    model: next.model || 'unknown',
    project: projectLabel(next.cwd),
    uncached: input - cached,
    cached,
    w5: finiteNonNegative(usage.cache_write_input_tokens),
    w1: 0,
    output: finiteNonNegative(usage.output_tokens),
  };
  const sum = entry.uncached + entry.cached + entry.w5 + entry.output;
  const opening = context?.lastTotal == null;
  if (opening && typeof next.lastTotal === 'number' && sum > next.lastTotal && sum > 0) {
    const scale = next.lastTotal / sum;
    entry = {
      ...entry,
      uncached: entry.uncached * scale,
      cached: entry.cached * scale,
      w5: entry.w5 * scale,
      output: entry.output * scale,
    };
  }
  const counted = entry.uncached + entry.cached + entry.w5 + entry.output;
  return { context: next, entry: counted > 0 ? entry : null };
}
