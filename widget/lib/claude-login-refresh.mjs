import { safeAccountId, safeClaudeBars } from './claude-account.mjs';
import { REMOTE_REFRESH_TTL_SEC, claudeBackoffSeconds } from './remote-refresh.mjs';
import { usableExtraUsage, usableResets } from './resolve.mjs';

// Claude logins other than the signed-in one each keep their own clock, their
// own rate-limit backoff, their last block, and their own lapsed-plan clock, so
// one account being rate limited or expired never holds back another.
const MAX_ERROR_TEXT = 240;

function safeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeBlock(block) {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return null;
  const bars = Array.isArray(block.bars) && block.bars.length === 0 ? [] : safeClaudeBars(block.bars);
  if (bars === null) return null;
  const extraUsage = usableExtraUsage(block.extra_usage);
  const resets = usableResets(block.resets);
  return {
    ok: block.ok === true,
    stale: block.stale === true,
    error: typeof block.error === 'string' ? block.error.slice(0, MAX_ERROR_TEXT) : null,
    ...(Number.isFinite(block.error_status) ? { error_status: block.error_status } : {}),
    ...(Number.isFinite(block.retry_at) ? { retry_at: block.retry_at } : {}),
    bars,
    ...(extraUsage ? { extra_usage: extraUsage } : {}),
    ...(resets ? { resets } : {}),
  };
}

// Parsed from a file on disk, and an account id may look like "__proto__", so
// the state lives on a null-prototype object and only the given ids are read.
export function normalizeClaudeLoginState(raw, ids) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const state = Object.create(null);
  for (const id of Array.isArray(ids) ? ids : []) {
    if (safeAccountId(id) === null || Object.hasOwn(state, id)) continue;
    const entry = Object.hasOwn(source, id) ? source[id] : null;
    const plan = entry?.plan;
    state[id] = {
      next_attempt_at: safeEpoch(entry?.next_attempt_at),
      consecutive_rate_limits: safeCount(entry?.consecutive_rate_limits),
      block: safeBlock(entry?.block),
      plan: plan !== null && typeof plan === 'object' && !Array.isArray(plan)
        ? { account: id, planless_since: safeEpoch(plan.planless_since) }
        : null,
    };
  }
  return state;
}

function copyState(state) {
  const next = Object.create(null);
  for (const [id, entry] of Object.entries(state)) next[id] = entry;
  return next;
}

export function dueClaudeLogins(state, nowSec) {
  return Object.keys(state).filter((id) => {
    const next = state[id].next_attempt_at;
    return next === null || nowSec >= next;
  });
}

export function claimClaudeLogins(state, ids, nowSec) {
  const next = copyState(state);
  for (const id of ids) {
    if (!Object.hasOwn(next, id)) continue;
    next[id] = { ...next[id], next_attempt_at: nowSec + REMOTE_REFRESH_TTL_SEC };
  }
  return next;
}

export function settleClaudeLogin(state, id, result, nowSec) {
  if (!Object.hasOwn(state, id)) return state;
  const next = copyState(state);
  const current = next[id];
  if (result?.error_status === 429) {
    const count = current.consecutive_rate_limits + 1;
    next[id] = {
      ...current,
      consecutive_rate_limits: count,
      next_attempt_at: nowSec + claudeBackoffSeconds(count, result.retry_after_sec),
    };
    return next;
  }
  next[id] = {
    ...current,
    next_attempt_at: nowSec + REMOTE_REFRESH_TTL_SEC,
    consecutive_rate_limits: result?.ok === true ? 0 : current.consecutive_rate_limits,
  };
  return next;
}
