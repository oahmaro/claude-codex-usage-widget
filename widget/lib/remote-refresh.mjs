import {
  chmodSync, lstatSync, readdirSync, rmSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFileLock, tryAcquireFileLock } from './file-lock.mjs';

export const REMOTE_PROVIDERS = ['claude', 'codex'];
export const REMOTE_REFRESH_TTL_SEC = 120;
export const CLAUDE_BACKOFF_SEC = [300, 600, 1200, 2400, 3600];
export const REFRESH_LOCK_STALE_SEC = 60;
const MAX_CLAIM_ID_LENGTH = 128;

function safeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeAdd(epoch, seconds) {
  return Math.min(Number.MAX_SAFE_INTEGER, epoch + seconds);
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function ownSafeEpoch(source, field) {
  return Object.prototype.hasOwnProperty.call(source, field)
    ? safeEpoch(source[field])
    : null;
}

function safeClaimIdentity(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_CLAIM_ID_LENGTH
    && /^[A-Za-z0-9._:-]+$/.test(value)
    ? value
    : null;
}

function ownClaimIdentity(source, field) {
  return Object.prototype.hasOwnProperty.call(source, field)
    ? safeClaimIdentity(source[field])
    : null;
}

function normalizeProvider(raw, legacyAttempt, provider, providerPresent) {
  const source = objectValue(raw);
  const providerAttempt = ownSafeEpoch(source, 'attempted_at');
  const providerNextAttempt = ownSafeEpoch(source, 'next_attempt_at');
  const attemptedAt = providerPresent ? providerAttempt : legacyAttempt;
  const nextAttemptAt = providerPresent
    ? providerAttempt !== null && providerNextAttempt !== null
      ? providerNextAttempt
      : null
    : legacyAttempt === null
      ? null
      : safeAdd(legacyAttempt, REMOTE_REFRESH_TTL_SEC);
  const normalized = {
    ...source,
    attempted_at: attemptedAt,
    next_attempt_at: nextAttemptAt,
    settled_at: Object.prototype.hasOwnProperty.call(source, 'settled_at')
      ? safeEpoch(source.settled_at)
      : null,
    claim_id: ownClaimIdentity(source, 'claim_id'),
    settled_claim_id: ownClaimIdentity(source, 'settled_claim_id'),
  };
  if (provider === 'claude') {
    normalized.consecutive_rate_limits = Number.isSafeInteger(source.consecutive_rate_limits)
      && source.consecutive_rate_limits >= 0
      ? source.consecutive_rate_limits
      : 0;
  }
  return normalized;
}

export function normalizeRemoteRefresh(refresh) {
  const source = objectValue(refresh);
  const legacyAttempt = ownSafeEpoch(source, 'attempted_at');
  const claudePresent = Object.prototype.hasOwnProperty.call(source, 'claude');
  const codexPresent = Object.prototype.hasOwnProperty.call(source, 'codex');
  const { attempted_at: _legacyAttempt, claude, codex, ...unknown } = source;
  return {
    ...unknown,
    claude: normalizeProvider(claude, legacyAttempt, 'claude', claudePresent),
    codex: normalizeProvider(codex, legacyAttempt, 'codex', codexPresent),
  };
}

export function dueRemoteProviders(refresh, nowSec) {
  const now = safeEpoch(nowSec);
  if (now === null) return [];
  const normalized = normalizeRemoteRefresh(refresh);
  return REMOTE_PROVIDERS.filter((provider) => {
    const next = normalized[provider].next_attempt_at;
    return next === null || now >= next;
  });
}

export function remoteRefreshDue(refresh, nowSec) {
  return dueRemoteProviders(refresh, nowSec).length > 0;
}

export function claimRemoteProviders(
  refresh,
  providers,
  nowSec,
  claimIdFactory = () => randomUUID(),
) {
  const now = safeEpoch(nowSec);
  const normalized = normalizeRemoteRefresh(refresh);
  if (now === null) return normalized;
  for (const provider of REMOTE_PROVIDERS) {
    if (!providers.includes(provider)) continue;
    const current = normalized[provider];
    const claimId = typeof claimIdFactory === 'function'
      ? safeClaimIdentity(claimIdFactory(provider))
      : null;
    if (claimId === null
        || claimId === current.claim_id
        || claimId === current.settled_claim_id) {
      throw new Error('invalid or reused remote claim identity');
    }
    normalized[provider] = {
      ...current,
      attempted_at: now,
      next_attempt_at: safeAdd(now, REMOTE_REFRESH_TTL_SEC),
      settled_at: null,
      claim_id: claimId,
      settled_claim_id: null,
    };
  }
  return normalized;
}

export function remoteClaimCurrent(refresh, provider, attemptedAt, claimId) {
  if (!REMOTE_PROVIDERS.includes(provider)) return false;
  const expected = safeEpoch(attemptedAt);
  const expectedClaimId = safeClaimIdentity(claimId);
  if (expected === null || expectedClaimId === null) return false;
  const current = normalizeRemoteRefresh(refresh)[provider];
  return current.attempted_at === expected
    && current.claim_id === expectedClaimId
    && current.settled_claim_id !== expectedClaimId;
}

export function claudeBackoffSeconds(consecutiveRateLimits, retryAfterSec) {
  if (Number.isSafeInteger(retryAfterSec) && retryAfterSec > 0) {
    return retryAfterSec;
  }
  const index = Math.min(
    CLAUDE_BACKOFF_SEC.length - 1,
    Math.max(0, consecutiveRateLimits - 1),
  );
  return CLAUDE_BACKOFF_SEC[index];
}

export function settleRemoteProvider(refresh, provider, attemptedAt, claimId, result, nowSec) {
  const normalized = normalizeRemoteRefresh(refresh);
  const now = safeEpoch(nowSec);
  const claimAt = safeEpoch(attemptedAt);
  const currentClaimId = safeClaimIdentity(claimId);
  if (!REMOTE_PROVIDERS.includes(provider) || now === null
      || claimAt === null
      || currentClaimId === null
      || !remoteClaimCurrent(normalized, provider, claimAt, currentClaimId)) return normalized;

  const current = normalized[provider];
  if (provider === 'claude' && result?.error_status === 429) {
    const count = Math.min(Number.MAX_SAFE_INTEGER, current.consecutive_rate_limits + 1);
    const delay = claudeBackoffSeconds(count, result?.retry_after_sec);
    normalized.claude = {
      ...current,
      consecutive_rate_limits: count,
      next_attempt_at: safeAdd(now, delay),
      settled_at: claimAt,
      settled_claim_id: currentClaimId,
    };
    return normalized;
  }

  normalized[provider] = {
    ...current,
    next_attempt_at: safeAdd(now, REMOTE_REFRESH_TTL_SEC),
    settled_at: claimAt,
    settled_claim_id: currentClaimId,
    ...(provider === 'claude' && result?.ok ? { consecutive_rate_limits: 0 } : {}),
  };
  return normalized;
}

function toPath(path) {
  return typeof path === 'string' ? path : fileURLToPath(path);
}

function cleanupLegacyMarkers(path) {
  const leaseDir = `${path}.d`;
  let leaseStat;
  try { leaseStat = lstatSync(leaseDir); }
  catch { return; }
  if (leaseStat.isSymbolicLink() || !leaseStat.isDirectory()) return;
  let entries;
  try { entries = readdirSync(leaseDir, { withFileTypes: true }); }
  catch { return; }
  chmodSync(leaseDir, 0o700);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const markerPath = join(leaseDir, entry.name);
    if (/^(?:0|[1-9]\d*)\.json$/.test(entry.name)) rmSync(markerPath, { force: true });
    else chmodSync(markerPath, 0o600);
  }
}

export function tryAcquireRefreshLock(path, nowSec, _staleAfterSec = REFRESH_LOCK_STALE_SEC) {
  const target = toPath(path);
  cleanupLegacyMarkers(target);
  return tryAcquireFileLock(target, {
    acquired_at: nowSec,
    observed_at: nowSec,
    recover_after_sec: _staleAfterSec,
  });
}

export function releaseRefreshLock(handle) {
  releaseFileLock(handle);
}
