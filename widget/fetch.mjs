import { rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { describeClaudeFailure, fetchClaudeForLogin } from './lib/claude.mjs';
import { assembleClaudeLogins, findClaudeLogins } from './lib/claude-logins.mjs';
import {
  claimClaudeLogins, dueClaudeLogins, normalizeClaudeLoginState, settleClaudeLogin,
} from './lib/claude-login-refresh.mjs';
import {
  claudeAccountTag,
  normalizeClaudeAccounts,
  readClaudeAccount,
  rememberClaudeBlock,
  rememberedClaudeBlock,
} from './lib/claude-account.mjs';
import { claudeDormant, trackClaudePlan } from './lib/claude-plan.mjs';
import { fetchCodex } from './lib/codex.mjs';
import { fetchGitHubActions } from './lib/github.mjs';
import { detectSetUp } from './lib/setup-detect.mjs';
import { readClaudeMonthlyTokens } from './lib/claude-tokens.mjs';
import { readCodexMonthlyTokens } from './lib/codex-tokens.mjs';
import { codexMonthlyActivity } from './lib/token-activity.mjs';
import { readLiveSessions } from './lib/live-sessions.mjs';
import { resolveProvider, resolveTokenMetric } from './lib/resolve.mjs';
import { readCache, updateCache, writeCache } from './lib/cache.mjs';
import { withFileLock } from './lib/file-lock.mjs';
import { assembleOutput, mockOutput } from './lib/output.mjs';
import { readSpendHistory } from './lib/spend.mjs';
import { dayKey, monthKey } from './lib/month.mjs';
import {
  claimRemoteProviders,
  dueRemoteProviders,
  normalizeRemoteRefresh,
  releaseRefreshLock,
  remoteClaimCurrent,
  settleRemoteProvider,
  tryAcquireRefreshLock,
} from './lib/remote-refresh.mjs';

// The native app sets CCU_CACHE_DIR so readings stay in Application Support
// instead of inside the app bundle. Direct runs use the local cache folder.
export function defaultCachePaths() {
  const override = process.env.CCU_CACHE_DIR;
  const file = (name) => (
    typeof override === 'string' && override.trim()
      ? pathToFileURL(join(override.trim(), name))
      : new URL(`./cache/${name}`, import.meta.url)
  );
  return {
    cache: file('state.json'),
    claudeScan: file('claude-token-scan.json'),
    codexScan: file('codex-token-scan.json'),
    liveScan: file('live-session-scan.json'),
    spendScan: file('spend-scan.json'),
    remoteLock: file('remote-refresh.lock'),
  };
}
const LIVE_CHECKPOINT_GENERATION_FIELD = '_live_checkpoint_generation';

function currentEpochSec() {
  return Math.floor(Date.now() / 1000);
}

function unavailableLiveMetric(error, stale = false) {
  return {
    ok: false,
    stale,
    error: String(error?.message || error),
    window_tokens: null,
    window_new_tokens: null,
    delta_tokens: 0,
    active_sessions: 0,
    as_of: null,
  };
}

function unavailableLiveSnapshot(nowSec, error) {
  return {
    generated_at: nowSec,
    active_window_seconds: 900,
    window_tokens: 0,
    window_new_tokens: 0,
    active_sessions: 0,
    claude: unavailableLiveMetric(error),
    codex: unavailableLiveMetric(error),
  };
}

function markLiveSnapshotStale(snapshot, error) {
  const fallback = unavailableLiveSnapshot(snapshot?.generated_at, error);
  const markMetric = (metric) => ({
    ...metric,
    stale: true,
    error: String(error?.message || error),
    delta_tokens: 0,
  });
  return {
    ...fallback,
    ...snapshot,
    claude: markMetric(snapshot?.claude ?? fallback.claude),
    codex: markMetric(snapshot?.codex ?? fallback.codex),
  };
}

function pathText(path) {
  return typeof path === 'string' ? path : fileURLToPath(path);
}

function scannerLockPath(path) {
  return `${pathText(path)}.lock`;
}

function liveGenerationPath(path) {
  return `${pathText(path)}.generation.json`;
}

function liveRecoveryPath(path) {
  return `${pathText(path)}.recovery.json`;
}

function liveCheckpointGeneration(value) {
  const generation = value?.[LIVE_CHECKPOINT_GENERATION_FIELD];
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
}

function liveRecovery(value) {
  const generation = value?.generation;
  if (!Number.isSafeInteger(generation) || generation < 0
      || value?.state === null || typeof value?.state !== 'object') return null;
  return { generation, state: value.state };
}

function taggedLiveCheckpoint(state, generation) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return state;
  return { ...state, [LIVE_CHECKPOINT_GENERATION_FIELD]: generation };
}

function clearLiveRecovery(path) {
  try { rmSync(liveRecoveryPath(path), { force: true }); }
  catch { /* a stale recovery record loses to a newer primary generation */ }
}

function newerTimedLiveSnapshot(current, candidate) {
  return (current?.generated_at ?? -Infinity) > (candidate?.generated_at ?? -Infinity)
    ? current
    : candidate;
}

function liveSnapshotRevision(cache) {
  const revision = cache?.live_sessions_revision;
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

function reconcileLiveSnapshot(cache, candidate, candidateGeneration) {
  const current = cache.live_sessions;
  const currentRevision = liveSnapshotRevision(cache);
  const currentTime = current?.generated_at ?? -Infinity;
  const candidateTime = candidate?.generated_at ?? -Infinity;
  const unversionedNewerSnapshot = currentRevision === 0 && currentTime > candidateTime;
  const candidateWins = !current
    || (candidateGeneration > currentRevision && !unversionedNewerSnapshot);
  const snapshot = candidateWins ? candidate : current;
  return {
    snapshot,
    revision: Math.max(currentRevision, candidateGeneration),
  };
}

function liveGeneration(value) {
  const generation = value?.generation;
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
}

function usableLiveMetric(metric) {
  return metric?.ok === true
    && typeof metric.window_tokens === 'number'
    && Number.isFinite(metric.window_tokens)
    && typeof metric.window_new_tokens === 'number'
    && Number.isFinite(metric.window_new_tokens)
    && typeof metric.active_sessions === 'number'
    && Number.isFinite(metric.active_sessions);
}

function reconcileUnavailableLiveProviders(snapshot, cachedSnapshot) {
  const fallbackMetric = (current, cached) => {
    if (usableLiveMetric(current) || !usableLiveMetric(cached)) return current;
    return {
      ...cached,
      stale: true,
      error: current?.error ?? 'live session files could not be read',
      delta_tokens: 0,
    };
  };
  const claude = fallbackMetric(snapshot?.claude, cachedSnapshot?.claude);
  const codex = fallbackMetric(snapshot?.codex, cachedSnapshot?.codex);
  const usable = [claude, codex].filter(usableLiveMetric);
  return {
    ...snapshot,
    window_tokens: usable.reduce((sum, metric) => sum + metric.window_tokens, 0),
    window_new_tokens: usable.reduce((sum, metric) => sum + metric.window_new_tokens, 0),
    active_sessions: usable.reduce((sum, metric) => sum + metric.active_sessions, 0),
    claude,
    codex,
  };
}

function failedLiveResult(snapshot, error, generation) {
  return {
    snapshot: markLiveSnapshotStale(snapshot, error),
    generation,
    state: null,
    changed: false,
    partial: true,
    errors: [String(error?.message || error)],
  };
}

function commitLiveGeneration(paths, generation, snapshot) {
  try {
    writeCache(liveGenerationPath(paths.liveScan), { generation, snapshot });
    return generation;
  } catch {
    try {
      // The caller holds the scanner lock. This fallback is the sole scanner -> main-cache
      // nesting direction; main-cache transaction callbacks never acquire a scanner lock.
      let reservedGeneration = generation;
      const reserved = updateCache(paths.cache, (current) => {
        reservedGeneration = Math.max(generation, liveSnapshotRevision(current) + 1);
        const newestLive = reconcileLiveSnapshot(current, snapshot, reservedGeneration);
        return {
          ...current,
          live_sessions: newestLive.snapshot,
          live_sessions_revision: newestLive.revision,
        };
      });
      return liveSnapshotRevision(reserved) || reservedGeneration;
    } catch {
      return generation;
    }
  }
}

function readLocalLiveResult({
  nowSec, paths, readLiveSessionsImpl, cachedSnapshot, cachedGeneration,
}) {
  let observedGeneration = cachedGeneration;
  let fallbackSnapshot = cachedSnapshot;
  try {
    return withFileLock(scannerLockPath(paths.liveScan), () => {
      const generationState = readCache(liveGenerationPath(paths.liveScan));
      observedGeneration = Math.max(observedGeneration, liveGeneration(generationState));
      fallbackSnapshot = newerTimedLiveSnapshot(fallbackSnapshot, generationState?.snapshot);
      const primary = readCache(paths.liveScan);
      const recovery = liveRecovery(readCache(liveRecoveryPath(paths.liveScan)));
      const primaryGeneration = liveCheckpointGeneration(primary);
      const recoveryGeneration = recovery?.generation ?? 0;
      observedGeneration = Math.max(
        observedGeneration,
        primaryGeneration,
        recoveryGeneration,
      );
      const recoveryPending = recovery !== null && recoveryGeneration > primaryGeneration;
      const previous = recoveryPending ? recovery.state : primary;
      if (recovery !== null && !recoveryPending) clearLiveRecovery(paths.liveScan);
      const generation = observedGeneration + 1;
      let result;
      try {
        result = readLiveSessionsImpl(previous, nowSec);
      } catch (error) {
        const failed = failedLiveResult(
          fallbackSnapshot ?? unavailableLiveSnapshot(nowSec, error),
          error,
          generation,
        );
        return {
          ...failed,
          generation: commitLiveGeneration(paths, generation, failed.snapshot),
        };
      }
      const snapshot = reconcileUnavailableLiveProviders(result.snapshot, fallbackSnapshot);
      if (result.changed || result.partial || recoveryPending) {
        try {
          writeCache(paths.liveScan, taggedLiveCheckpoint(result.state, generation));
          clearLiveRecovery(paths.liveScan);
        } catch {
          try {
            writeCache(liveRecoveryPath(paths.liveScan), {
              generation,
              state: result.state,
            });
          } catch { /* a valid live reading does not depend on checkpoint durability */ }
        }
      }
      const committedGeneration = commitLiveGeneration(paths, generation, snapshot);
      return { ...result, snapshot, generation: committedGeneration };
    });
  } catch (error) {
    return failedLiveResult(
      fallbackSnapshot ?? unavailableLiveSnapshot(nowSec, error),
      error,
      observedGeneration,
    );
  }
}

function readLocalClaudeMonthlyResult({
  legacyPrevious, nowSec, paths, readClaudeMonthlyTokensImpl,
}) {
  try {
    return withFileLock(scannerLockPath(paths.claudeScan), () => {
      const separatePrevious = readCache(paths.claudeScan);
      const previous = separatePrevious ?? legacyPrevious ?? null;
      const reading = readClaudeMonthlyTokensImpl(previous, nowSec);
      const metric = {
        ok: true,
        stale: reading.partial,
        error: reading.partial
          ? `${reading.errors.length} Claude transcript file(s) could not be read`
          : null,
        tokens: reading.tokens,
        new_tokens: reading.new_tokens,
        day_tokens: reading.day_tokens,
        day_new_tokens: reading.day_new_tokens,
        as_of: reading.as_of,
      };
      let checkpointReady = separatePrevious !== null;
      if (reading.changed || separatePrevious === null) {
        try {
          writeCache(paths.claudeScan, reading.state);
          checkpointReady = true;
        } catch { /* scan cache is best-effort */ }
      }
      return { metric, state: reading.state, checkpointReady };
    });
  } catch (error) {
    return {
      metric: { ok: false, error: String(error?.message || error) },
      state: legacyPrevious,
      checkpointReady: readCache(paths.claudeScan) !== null,
    };
  }
}

function readLocalCodexMonthlyResult({ nowSec, paths, readCodexMonthlyTokensImpl }) {
  try {
    return withFileLock(scannerLockPath(paths.codexScan), () => {
      const previous = readCache(paths.codexScan);
      const reading = readCodexMonthlyTokensImpl(previous, nowSec);
      const metric = {
        ok: true,
        stale: reading.partial,
        error: reading.partial
          ? `${reading.errors.length} Codex session file(s) could not be read`
          : null,
        tokens: reading.tokens,
        new_tokens: reading.new_tokens,
        day_tokens: reading.day_tokens,
        day_new_tokens: reading.day_new_tokens,
        as_of: reading.as_of,
      };
      if (reading.changed || previous === null) {
        try { writeCache(paths.codexScan, reading.state); }
        catch { /* scan cache is best-effort */ }
      }
      return { metric };
    });
  } catch (error) {
    return { metric: { ok: false, error: String(error?.message || error) } };
  }
}

function emptySpendPayload(error = null) {
  return {
    ok: false,
    stale: false,
    error,
    pricing_as_of: null,
    approximate: false,
    days: [],
  };
}

// The year-long transcript walk. Live sessions and monthly totals still run on
// every widget tick; this one does not, unless its checkpoint file is gone.
export const SPEND_SCAN_INTERVAL_SEC = 300;

export function spendScanDue({ checkpointPresent, spend, scannedAt, nowSec }) {
  if (!checkpointPresent) return true;
  if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return true;
  if (!Number.isSafeInteger(scannedAt) || scannedAt < 0) return true;
  if (!Number.isSafeInteger(nowSec) || nowSec < 0) return true;
  const age = nowSec - scannedAt;
  return age < 0 || age >= SPEND_SCAN_INTERVAL_SEC;
}

function spendCheckpointPresent(path) {
  if (!path) return false;
  try { return statSync(pathText(path)).isFile(); }
  catch { return false; }
}

function readLocalSpendResult({ nowSec, paths, readSpendHistoryImpl }) {
  if (!paths.spendScan || typeof readSpendHistoryImpl !== 'function') return emptySpendPayload();
  try {
    return withFileLock(scannerLockPath(paths.spendScan), () => {
      const previous = readCache(paths.spendScan);
      const reading = readSpendHistoryImpl(previous, nowSec);
      if ((reading?.changed || previous === null) && reading?.state) {
        try { writeCache(paths.spendScan, reading.state); }
        catch { /* scan cache is best-effort */ }
      }
      return reading?.payload ?? emptySpendPayload();
    });
  } catch (error) {
    return emptySpendPayload(String(error?.message || error));
  }
}

// GitHub's billing figures move slowly and cost three gh calls, so they are
// asked for every fifteen minutes, and straight away once the month resets.
export const GITHUB_REFRESH_SEC = 900;

export function githubRefreshDue({ github, checkedAt, nowSec }) {
  if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) return true;
  if (!Number.isSafeInteger(nowSec) || nowSec < 0) return true;
  const age = nowSec - checkedAt;
  if (age < 0 || age >= GITHUB_REFRESH_SEC) return true;
  return typeof github?.resets_at === 'number' && nowSec >= github.resets_at;
}

async function readGitHubResult(fetchGitHubImpl, nowSec) {
  try { return { ok: true, reading: await fetchGitHubImpl(nowSec) }; }
  catch (error) { return { ok: false, error: String(error?.message || error).slice(0, 240) }; }
}

// A failed check keeps the last reading, dimmed, while it is still this
// billing month. A reading from a month that has reset is dropped instead.
export function resolveGitHub(result, cached, nowSec) {
  if (result.ok) return result.reading ?? null;
  if (cached?.ok && typeof cached.resets_at === 'number' && nowSec < cached.resets_at) {
    return { ...cached, stale: true, error: result.error };
  }
  return { ok: false, stale: false, error: result.error };
}

function claudeRemoteFailure(value) {
  const descriptor = describeClaudeFailure(value);
  const failure = Object.create(null);
  failure.ok = false;
  failure.error = descriptor?.error ?? 'claude usage request failed';
  for (const field of ['error_status', 'retry_after_sec', 'request_id']) {
    if (descriptor && Object.hasOwn(descriptor, field)) failure[field] = descriptor[field];
  }
  return failure;
}

function codexRemoteFailure(value) {
  const error = typeof value === 'string' && value.length
    ? value.slice(0, 240)
    : 'codex usage request failed';
  const failure = Object.create(null);
  failure.ok = false;
  failure.error = error;
  return failure;
}

// One Claude usage read, for the signed-in login or another one.
async function readClaudeResult(login, fetchClaudeImpl, completionNowSecImpl) {
  let bars;
  let error;
  let failed = false;
  try { bars = await fetchClaudeImpl(login); }
  catch (caught) { failed = true; error = caught; }
  return {
    completedAt: completionNowSecImpl('claude'),
    result: failed ? claudeRemoteFailure(error) : {
      ok: true,
      bars,
      extra_usage: bars?.extra_usage ?? null,
      ...(bars && Object.hasOwn(bars, 'resets') ? { resets: bars.resets } : {}),
    },
  };
}

async function readClaudeLoginResults({ logins, fetchClaudeImpl, completionNowSecImpl }) {
  const entries = await Promise.all(logins.map(async (login) => [
    login.id, await readClaudeResult(login, fetchClaudeImpl, completionNowSecImpl),
  ]));
  return new Map(entries);
}

// A broken profile must never take the card down; it just means no other logins.
function readClaudeLogins(findClaudeLoginsImpl, nowSec) {
  let logins;
  try { logins = findClaudeLoginsImpl({ nowSec }); } catch { return []; }
  return Array.isArray(logins)
    ? logins.filter((login) => typeof login?.id === 'string' && Array.isArray(login.services))
    : [];
}

// Other logins are claimed under the same lock as the main refresh, so two
// overlapping runs never both ask Anthropic for the same account.
function claimDueClaudeLogins({ paths, nowSec, ids, operations = {} }) {
  if (ids.length === 0) return [];
  const acquire = operations.tryAcquireRefreshLockImpl ?? tryAcquireRefreshLock;
  const update = operations.updateCacheImpl ?? updateCache;
  const release = operations.releaseRefreshLockImpl ?? releaseRefreshLock;
  let lock;
  try { lock = acquire(paths.remoteLock, nowSec); } catch { return []; }
  if (!lock) return [];
  try {
    let claimed = [];
    update(paths.cache, (current) => {
      const state = normalizeClaudeLoginState(current.claude_login_state, ids);
      claimed = dueClaudeLogins(state, nowSec);
      if (!claimed.length) return undefined;
      return { ...current, claude_login_state: claimClaudeLogins(state, claimed, nowSec) };
    });
    return claimed;
  } catch {
    return [];
  } finally {
    release(lock);
  }
}

async function readRemoteResults({
  providers, fetchClaudeImpl, fetchCodexImpl, completionNowSecImpl, nowSec, claudeLogin = null,
}) {
  const entries = await Promise.all(providers.map(async (provider) => {
    if (provider === 'claude') {
      return ['claude', await readClaudeResult(claudeLogin, fetchClaudeImpl, completionNowSecImpl)];
    }
    let response;
    let error;
    let failed = false;
    try {
      response = await fetchCodexImpl(nowSec);
    } catch (caught) {
      failed = true;
      error = caught;
    }
    const completedAt = completionNowSecImpl(provider);
    if (failed) {
      const failure = codexRemoteFailure(error);
      failure.tokenActivity = { ok: false, error: failure.error };
      failure.resets = null;
      return ['codex', {
        completedAt,
        result: failure,
      }];
    }
    return ['codex', {
      completedAt,
      result: {
        ok: response.ok,
        bars: response.bars,
        stale: response.stale,
        error: response.error,
        tokenActivity: response.tokenActivity,
        resets: response.resets ?? null,
        ...(typeof response.account === 'string' ? { account: response.account } : {}),
        ...(response && Object.hasOwn(response, 'credits_balance')
          ? { credits_balance: response.credits_balance }
          : {}),
      },
    }];
  }));
  return Object.fromEntries(entries);
}

function claimDueRemoteProviders({
  initialCache, paths, nowSec, liveResult, operations = {},
}) {
  if (!dueRemoteProviders(initialCache.remote_refresh, nowSec).length) return {};
  const acquire = operations.tryAcquireRefreshLockImpl ?? tryAcquireRefreshLock;
  const update = operations.updateCacheImpl ?? updateCache;
  const release = operations.releaseRefreshLockImpl ?? releaseRefreshLock;
  const lock = acquire(paths.remoteLock, nowSec);
  if (!lock) return {};
  try {
    let remoteClaims = {};
    update(paths.cache, (current) => {
      const claimedProviders = dueRemoteProviders(current.remote_refresh, nowSec);
      if (!claimedProviders.length) return undefined;
      const newestLive = reconcileLiveSnapshot(
        current,
        liveResult.snapshot,
        liveResult.generation,
      );
      const remoteRefresh = claimRemoteProviders(
        current.remote_refresh,
        claimedProviders,
        nowSec,
        operations.claimIdFactory,
      );
      remoteClaims = Object.fromEntries(claimedProviders.map((provider) => [provider, {
        attemptedAt: remoteRefresh[provider].attempted_at,
        claimId: remoteRefresh[provider].claim_id,
      }]));
      return {
        ...current,
        live_sessions: newestLive.snapshot,
        live_sessions_revision: newestLive.revision,
        remote_refresh: remoteRefresh,
      };
    });
    return remoteClaims;
  } finally {
    release(lock);
  }
}

function unavailableProvider() {
  return {
    ok: false,
    stale: false,
    error: 'remote usage has not been refreshed yet',
    bars: [],
  };
}

// Before the account total was kept unmixed, a cache written while the local
// scan was failing already held a pure account reading under `codex`. Reusing it
// spares the first run after an upgrade from showing nothing until the next
// remote refresh. Anything with local tokens folded in carries a different
// scope, so it can never be mistaken for one.
function legacyCodexAccountActivity(metric) {
  return metric?.scope === 'account' ? metric : null;
}

function unavailableCodexActivity(nowSec) {
  return {
    ok: false,
    stale: false,
    error: 'remote usage has not been refreshed yet',
    month: monthKey(nowSec),
    day: dayKey(nowSec),
    scope: 'account',
    tokens: null,
    new_tokens: null,
    day_tokens: null,
    day_new_tokens: null,
    as_of: null,
  };
}

// Bars belonging to the previously signed-in account are kept visible while the
// newly signed-in one has yet to report, but flagged stale so the widget never
// presents another account's plan usage as this account's own.
function staleClaudeBlock(block) {
  if (!Array.isArray(block?.bars) || block.bars.length === 0) return null;
  return { ...block, ok: true, stale: true };
}

function safeCodexPlan(value) {
  return typeof value === 'string' && /^[A-Z]{1,16}$/.test(value) ? value : null;
}

// Each other login keeps its own last block between refreshes, the way the main
// Claude block does, and its own clock for a lapsed plan.
function settleClaudeLogins({
  latestCache, extraLogins, loginClaims, loginResults, claudeAccounts, nowSec,
}) {
  let accounts = claudeAccounts;
  let state = normalizeClaudeLoginState(
    latestCache.claude_login_state,
    extraLogins.map((login) => login.id),
  );
  const logins = extraLogins.map((login) => {
    const remembered = rememberedClaudeBlock(accounts, login.id);
    let block = state[login.id].block
      ?? (remembered ? { ...remembered, stale: true } : unavailableProvider());
    const completed = loginClaims.includes(login.id) ? loginResults.get(login.id) : null;
    if (completed?.result) {
      state = settleClaudeLogin(state, login.id, completed.result, completed.completedAt);
      const result = completed.result.error_status === 429
        ? { ...completed.result, retry_at: state[login.id].next_attempt_at }
        : completed.result;
      block = resolveProvider(result, block);
      accounts = rememberClaudeBlock(accounts, login.id, block, completed.completedAt, {
        email: login.email, plan: login.plan,
      });
    }
    const plan = trackClaudePlan(state[login.id].plan, { accountId: login.id, block }, nowSec);
    state[login.id] = { ...state[login.id], block, plan };
    return { login, block, dormant: claudeDormant(plan, block, nowSec) };
  });
  return { logins, state, claudeAccounts: accounts };
}

function reconcileRemoteState({
  latestCache, remoteResults, remoteClaims, nowSec, claudeAccount,
  primaryLogin = null, extraLogins = [], loginClaims = [], loginResults = new Map(),
}) {
  let remoteRefresh = normalizeRemoteRefresh(latestCache.remote_refresh);
  const accountId = claudeAccount?.id ?? null;
  let claudeAccounts = normalizeClaudeAccounts(latestCache.claude_accounts);
  const rememberedClaude = rememberedClaudeBlock(claudeAccounts, accountId);
  // The card runs every 30 seconds but asks Anthropic every two minutes. In
  // between, the last block keeps a stale, expired, or rate-limited state that
  // the remembered bars alone would lose, so it is reused when it belongs to the
  // same account.
  const sameAccountBlock = accountId !== null && latestCache.claude_plan?.account === accountId
    ? latestCache.claude ?? null
    : null;
  const blocks = {
    // An unreadable config file means "account unknown"; fall back to the single
    // shared block so behaviour matches what it was before per-account memory.
    claude: accountId === null
      ? latestCache.claude ?? unavailableProvider()
      : sameAccountBlock
        ?? rememberedClaude
        ?? staleClaudeBlock(latestCache.claude)
        ?? unavailableProvider(),
    codex: latestCache.codex ?? unavailableProvider(),
  };
  let codexTokenActivity = latestCache.token_activity?.codex_account
    ?? legacyCodexAccountActivity(latestCache.token_activity?.codex)
    ?? unavailableCodexActivity(nowSec);
  let codexPlan = safeCodexPlan(latestCache.codex_plan);

  for (const [provider, claim] of Object.entries(remoteClaims)) {
    const completed = remoteResults[provider];
    const result = completed?.result;
    if (!result || !remoteClaimCurrent(
      remoteRefresh, provider, claim.attemptedAt, claim.claimId,
    )) continue;
    remoteRefresh = settleRemoteProvider(
      remoteRefresh,
      provider,
      claim.attemptedAt,
      claim.claimId,
      result,
      completed.completedAt,
    );
    const resolvedResult = provider === 'claude' && result.error_status === 429
      ? { ...result, retry_at: remoteRefresh.claude.next_attempt_at }
      : result;
    // A failed Claude refresh falls back to this account's own remembered bars,
    // never to whatever account happened to report last.
    const cachedBlock = provider === 'claude' && accountId !== null
      ? sameAccountBlock ?? rememberedClaude
      : latestCache[provider];
    blocks[provider] = resolveProvider(resolvedResult, cachedBlock);
    if (provider === 'claude') {
      claudeAccounts = rememberClaudeBlock(
        claudeAccounts,
        accountId,
        blocks.claude,
        completed.completedAt,
        { email: primaryLogin?.email, plan: claudeAccount?.plan },
      );
    }
    if (provider === 'codex') {
      // Only a fresh answer can say the plan changed; a failed one keeps the last.
      if (result.ok && !result.stale) codexPlan = safeCodexPlan(result.account);
      codexTokenActivity = resolveTokenMetric(
        result.tokenActivity ?? { ok: false, error: result.error ?? 'unavailable' },
        latestCache.token_activity?.codex_account,
        { month: monthKey(nowSec), day: dayKey(nowSec), scope: 'account' },
      );
    }
  }

  // Both are recomputed from the live account and the live reading every run, so
  // neither a tag nor a retired subscription outlives the state that produced it.
  const {
    account: _previousTag, dormant: _previousDormant, last_read_at: _previousReadAt, ...claudeBlock
  } = blocks.claude;
  const { dormant: _previousCodexDormant, ...codexBlock } = blocks.codex;
  const tag = claudeAccountTag(claudeAccount, claudeBlock.bars);
  const claudePlan = trackClaudePlan(
    latestCache.claude_plan,
    { accountId, block: claudeBlock },
    nowSec,
  );

  // A stale reading says when this account was last read, so the card can tell
  // how old the bars it still shows are.
  const lastReadAt = claudeBlock.stale === true && accountId !== null
    ? claudeAccounts[accountId]?.updated_at ?? null
    : null;
  const claude = {
    ...claudeBlock,
    ...(tag === null ? {} : { account: tag }),
    ...(lastReadAt === null ? {} : { last_read_at: lastReadAt }),
    ...(claudeDormant(claudePlan, claudeBlock, nowSec) ? { dormant: true } : {}),
  };
  const others = settleClaudeLogins({
    latestCache, extraLogins, loginClaims, loginResults, claudeAccounts, nowSec,
  });

  return {
    ...blocks,
    claude,
    // A Codex on the free plan has been cancelled. The card drops it until a
    // paid plan is reported again.
    codex: { ...codexBlock, ...(codexPlan === 'FREE' ? { dormant: true } : {}) },
    codexPlan,
    claudeLogins: assembleClaudeLogins({
      primary: { account: claudeAccount, email: primaryLogin?.email ?? null, block: claude },
      extras: others.logins,
      memory: others.claudeAccounts,
      nowSec,
    }),
    claudeLoginState: others.state,
    codexTokenActivity,
    remoteRefresh,
    claudeAccounts: others.claudeAccounts,
    claudePlan,
  };
}

export async function runFetch(options = {}) {
  const nowSecWasProvided = options.nowSec !== undefined;
  const nowSec = nowSecWasProvided ? options.nowSec : currentEpochSec();
  const {
    paths = defaultCachePaths(),
    fetchClaudeImpl = fetchClaudeForLogin,
    fetchCodexImpl = fetchCodex,
    readClaudeMonthlyTokensImpl = readClaudeMonthlyTokens,
    readCodexMonthlyTokensImpl = readCodexMonthlyTokens,
    readLiveSessionsImpl = readLiveSessions,
    readSpendHistoryImpl = null,
    fetchGitHubImpl = null,
    readClaudeAccountImpl = readClaudeAccount,
    findClaudeLoginsImpl = findClaudeLogins,
    remoteClaimOps = {},
    completionNowSecImpl = nowSecWasProvided ? () => nowSec : currentEpochSec,
    finalUpdateCacheImpl = updateCache,
    detectSetUpImpl = null,
  } = options;
  // Without a check, both services count as set up.
  const setUp = detectSetUpImpl ? detectSetUpImpl() : { claude: true, codex: true };
  const cache = readCache(paths.cache) || {};
  const cachedGeneration = liveSnapshotRevision(cache);
  const liveResult = readLocalLiveResult({
    nowSec,
    paths,
    readLiveSessionsImpl,
    cachedSnapshot: cache.live_sessions,
    cachedGeneration,
  });

  let reconciliationFallback = cache;
  let remoteClaims = {};
  try {
    remoteClaims = claimDueRemoteProviders({
      initialCache: cache,
      paths,
      nowSec,
      liveResult,
      operations: remoteClaimOps,
    });
  } catch {
    reconciliationFallback = readCache(paths.cache) || cache;
  }
  // Read next to the usage request so the identity and the keychain credential
  // it uses cannot straddle an account switch.
  const claudeAccount = readClaudeAccountImpl();
  const claudeLogins = readClaudeLogins(findClaudeLoginsImpl, nowSec);
  const primaryLogin = claudeAccount
    ? claudeLogins.find((login) => login.id === claudeAccount.id) ?? null
    : null;
  // Other accounts are read only when the signed-in one is known, so they can
  // never change the single-account card, and only subscriptions get a column.
  const extraLogins = claudeAccount
    ? claudeLogins.filter((login) => login.id !== claudeAccount.id && login.plan !== null)
    : [];
  const loginClaims = claimDueClaudeLogins({
    paths,
    nowSec,
    ids: extraLogins.map((login) => login.id),
    operations: remoteClaimOps,
  });
  const claimedProviders = Object.keys(remoteClaims);
  // Asked alongside the remote reads and settled before the local scans below.
  // Those scans block Node, and a gh reply waiting behind them loses the race
  // to its own timeout, so a finished call would be reported as timed out.
  const githubPending = fetchGitHubImpl && githubRefreshDue({
    github: cache.github,
    checkedAt: cache.github_checked_at,
    nowSec,
  })
    ? readGitHubResult(fetchGitHubImpl, nowSec)
    : null;
  const [remoteResults, loginResults] = await Promise.all([
    claimedProviders.length
      ? readRemoteResults({
        providers: claimedProviders,
        fetchClaudeImpl,
        fetchCodexImpl,
        completionNowSecImpl,
        nowSec,
        claudeLogin: primaryLogin,
      })
      : {},
    readClaudeLoginResults({
      logins: extraLogins.filter((login) => loginClaims.includes(login.id)),
      fetchClaudeImpl,
      completionNowSecImpl,
    }),
  ]);
  const githubResult = githubPending ? await githubPending : null;

  const claudeTokenResult = readLocalClaudeMonthlyResult({
    legacyPrevious: cache.claude_token_scan ?? null,
    nowSec,
    paths,
    readClaudeMonthlyTokensImpl,
  });
  const codexTokenResult = readLocalCodexMonthlyResult({
    nowSec,
    paths,
    readCodexMonthlyTokensImpl,
  });
  const scanSpend = Boolean(readSpendHistoryImpl) && spendScanDue({
    checkpointPresent: spendCheckpointPresent(paths.spendScan),
    spend: cache.spend,
    scannedAt: cache.spend_scanned_at,
    nowSec,
  });
  const spendPayload = !readSpendHistoryImpl
    ? emptySpendPayload()
    : scanSpend
      ? readLocalSpendResult({ nowSec, paths, readSpendHistoryImpl })
      : cache.spend;

  const reconcile = (latestCache) => {
    const remote = reconcileRemoteState({
      latestCache,
      remoteResults,
      remoteClaims,
      nowSec,
      claudeAccount,
      primaryLogin,
      extraLogins,
      loginClaims,
      loginResults,
    });
    const month = monthKey(nowSec);
    const day = dayKey(nowSec);
    const tokenActivity = {
      month,
      day,
      claude: resolveTokenMetric(
        claudeTokenResult.metric,
        latestCache.token_activity?.claude,
        { month, day, scope: 'local' },
      ),
      // The two providers no longer have to be counted the same way to stay
      // comparable, because the row both totals are built from — new_tokens — is
      // measured locally for both. That frees the Codex month total to come from
      // the account, which counts every machine and is the figure Codex itself
      // shows, with the local scan covering only today (the account publishes a
      // day only once it is over).
      codex: resolveTokenMetric(
        codexMonthlyActivity({
          account: remote.codexTokenActivity,
          local: codexTokenResult.metric,
          day,
        }),
        latestCache.token_activity?.codex,
        { month, day, scope: 'account' },
      ),
      // Kept unmixed so the next run can fold a fresh local today into the same
      // published days instead of adding today twice.
      codex_account: remote.codexTokenActivity,
    };
    const newestLive = reconcileLiveSnapshot(
      latestCache,
      liveResult.snapshot,
      liveResult.generation,
    );
    const cacheBase = { ...latestCache };
    if (claudeTokenResult.checkpointReady) delete cacheBase.claude_token_scan;
    // Drop the reset-tracking history a previous version accumulated.
    delete cacheBase.history;
    return {
      ...cacheBase,
      claude: remote.claude,
      claude_accounts: remote.claudeAccounts,
      claude_login_state: remote.claudeLoginState,
      claude_logins: remote.claudeLogins,
      claude_plan: remote.claudePlan,
      codex: remote.codex,
      codex_plan: remote.codexPlan,
      token_activity: tokenActivity,
      live_sessions: newestLive.snapshot,
      live_sessions_revision: newestLive.revision,
      remote_refresh: remote.remoteRefresh,
      spend: spendPayload,
      ...(scanSpend ? { spend_scanned_at: nowSec } : {}),
      github: !fetchGitHubImpl
        ? null
        : githubResult
          ? resolveGitHub(githubResult, latestCache.github, nowSec)
          : latestCache.github ?? null,
      ...(githubResult ? { github_checked_at: nowSec } : {}),
    };
  };

  let finalCache;
  try { finalCache = finalUpdateCacheImpl(paths.cache, reconcile); }
  catch { finalCache = reconcile(readCache(paths.cache) || reconciliationFallback); }
  // A service this Mac has never had set up leaves the card the same way a
  // lapsed plan does. Only the output says so; the cache keeps its readings.
  const notSetUp = (block) => ({ ...block, dormant: true, not_set_up: true });
  return assembleOutput({
    claude: setUp.claude ? finalCache.claude : notSetUp(finalCache.claude),
    claudeLogins: setUp.claude ? finalCache.claude_logins ?? null : null,
    codex: setUp.codex ? finalCache.codex : notSetUp(finalCache.codex),
    tokenActivity: finalCache.token_activity,
    liveSessions: finalCache.live_sessions,
    spend: finalCache.spend ?? null,
    github: finalCache.github ?? null,
    nowSec,
  });
}

async function main() {
  const { values } = parseArgs({ options: { mock: { type: 'boolean', default: false } } });
  const nowSec = currentEpochSec();
  const out = values.mock
    ? mockOutput(nowSec)
    : await runFetch({
      nowSec,
      completionNowSecImpl: currentEpochSec,
      readSpendHistoryImpl: readSpendHistory,
      fetchGitHubImpl: fetchGitHubActions,
      detectSetUpImpl: detectSetUp,
    });
  process.stdout.write(JSON.stringify(out));
}

const invokedAsScript = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  main().catch((error) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const message = String(error);
    const dead = { ok: false, stale: false, error: message, bars: [] };
    const month = monthKey(nowSec);
    const day = dayKey(nowSec);
    const deadToken = (scope) => ({
      ok: false,
      stale: false,
      error: message,
      month,
      day,
      scope,
      tokens: null,
      day_tokens: null,
      as_of: null,
    });
    process.stdout.write(JSON.stringify({
      generated_at: nowSec,
      claude: dead,
      codex: dead,
      token_activity: {
        month,
        day,
        claude: deadToken('local'),
        codex: deadToken('account'),
      },
      live_sessions: unavailableLiveSnapshot(nowSec, error),
      spend: null,
      github: null,
    }));
  });
}
