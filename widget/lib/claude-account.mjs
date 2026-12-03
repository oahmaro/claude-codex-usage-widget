import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hasReportedPercent } from './normalize.mjs';

// Claude Code records the signed-in account in ~/.claude.json and rewrites that
// file on every account switch, so it is the cheapest reliable answer to "whose
// usage did this reading belong to". Keying remembered bars by account keeps a
// subscription account's session/weekly numbers from being replaced by an
// API-billed account that has no plan windows to report.
const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_ORGANIZATION_TYPE_LENGTH = 64;

export const MAX_REMEMBERED_ACCOUNTS = 8;

const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

export function safeEmail(value) {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value)
    ? value
    : null;
}

const PLAN_TAGS = new Map([
  ['claude_max', 'MAX'],
  ['claude_pro', 'PRO'],
  ['claude_team', 'TEAM'],
  ['claude_enterprise', 'ENT'],
]);

export function safeAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value) ? value : null;
}

function safeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const PLAN_TAG_VALUES = new Set(PLAN_TAGS.values());

function safePlanTag(value) {
  return typeof value === 'string' && PLAN_TAG_VALUES.has(value) ? value : null;
}

function safeOptionalEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// email and plan name the column after the login is gone; first_seen keeps the
// columns in the order the card first met each account.
function rememberedEntry(bars, updatedAt, { email, plan, firstSeen }) {
  const entry = { bars, updated_at: updatedAt };
  if (email) entry.email = email;
  if (plan) entry.plan = plan;
  if (firstSeen !== null) entry.first_seen = firstSeen;
  return entry;
}

export function claudePlanTag(organizationType) {
  if (typeof organizationType !== 'string') return null;
  return PLAN_TAGS.get(organizationType.slice(0, MAX_ORGANIZATION_TYPE_LENGTH).toLowerCase())
    ?? null;
}

export function readClaudeAccount(options = {}) {
  const path = options.configPath ?? join(options.home ?? homedir(), '.claude.json');
  const readFileSyncImpl = options.readFileSyncImpl ?? readFileSync;
  let parsed;
  try {
    const raw = readFileSyncImpl(path, 'utf8');
    if (typeof raw !== 'string' || raw.length > MAX_CONFIG_BYTES) return null;
    parsed = JSON.parse(raw);
  } catch {
    // A missing, truncated, or mid-write config file just means "account
    // unknown"; the caller then behaves exactly as it did before accounts.
    return null;
  }
  const account = parsed?.oauthAccount;
  const id = safeAccountId(account?.accountUuid);
  if (id === null) return null;
  const result = { id, plan: claudePlanTag(account?.organizationType) };
  // The email names a column once there is more than one Claude login.
  if (options.withEmail === true) result.email = safeEmail(account?.emailAddress);
  return result;
}

// The header tag names the live account in one word. A known plan type wins;
// otherwise an account whose bars report no plan window at all is API-billed.
export function claudeAccountTag(account, bars) {
  if (!account) return null;
  if (account.plan) return account.plan;
  if (!Array.isArray(bars) || bars.length === 0) return null;
  return bars.some(hasReportedPercent) ? null : 'API';
}

function safeBar(bar) {
  if (bar === null || typeof bar !== 'object' || Array.isArray(bar)) return null;
  if (typeof bar.key !== 'string' || typeof bar.label !== 'string') return null;
  const percent = Number.isFinite(bar.percent) ? bar.percent : null;
  const resetsAt = Number.isFinite(bar.resets_at) ? bar.resets_at : null;
  return {
    key: bar.key, label: bar.label, percent, resets_at: resetsAt,
  };
}

export function safeClaudeBars(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const safe = bars.map(safeBar);
  return safe.every(Boolean) ? safe : null;
}

export function normalizeClaudeAccounts(accounts) {
  const source = accounts !== null && typeof accounts === 'object' && !Array.isArray(accounts)
    ? accounts
    : {};
  const normalized = Object.create(null);
  for (const [id, entry] of Object.entries(source)) {
    if (safeAccountId(id) === null) continue;
    const bars = safeClaudeBars(entry?.bars);
    if (bars === null) continue;
    normalized[id] = rememberedEntry(bars, safeEpoch(entry?.updated_at), {
      email: safeEmail(entry?.email),
      plan: safePlanTag(entry?.plan),
      firstSeen: safeOptionalEpoch(entry?.first_seen),
    });
  }
  return pruneAccounts(normalized);
}

function pruneAccounts(accounts) {
  const entries = Object.entries(accounts);
  if (entries.length <= MAX_REMEMBERED_ACCOUNTS) return accounts;
  entries.sort((left, right) => right[1].updated_at - left[1].updated_at);
  const pruned = Object.create(null);
  for (const [id, entry] of entries.slice(0, MAX_REMEMBERED_ACCOUNTS)) pruned[id] = entry;
  return pruned;
}

// The remembered bars for one account, shaped like a provider block so they can
// stand in for the cached block a failed refresh would otherwise fall back to.
export function rememberedClaudeBlock(accounts, accountId) {
  if (safeAccountId(accountId) === null) return null;
  const entry = normalizeClaudeAccounts(accounts)[accountId];
  if (!entry) return null;
  return {
    ok: true, stale: false, error: null, bars: entry.bars,
  };
}

export function rememberClaudeBlock(accounts, accountId, block, nowSec, details = {}) {
  const normalized = normalizeClaudeAccounts(accounts);
  const bars = safeClaudeBars(block?.bars);
  if (safeAccountId(accountId) === null || block?.ok !== true || block.stale === true
      || bars === null) return normalized;
  const previous = normalized[accountId];
  const updatedAt = safeEpoch(nowSec);
  normalized[accountId] = rememberedEntry(bars, updatedAt, {
    email: safeEmail(details?.email) ?? previous?.email ?? null,
    plan: safePlanTag(details?.plan) ?? previous?.plan ?? null,
    firstSeen: previous ? (previous.first_seen ?? previous.updated_at) : updatedAt,
  });
  return pruneAccounts(normalized);
}
