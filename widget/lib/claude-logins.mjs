import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeClaudeAccounts, readClaudeAccount } from './claude-account.mjs';
import { claudeProfileDirs } from './claude-dirs.mjs';
import { DEFAULT_CLAUDE_SERVICE } from './claude.mjs';
import { reportsPlanUsage } from './normalize.mjs';

// Claude Code keeps one login per profile folder. The default profile (~/.claude,
// account in ~/.claude.json) uses DEFAULT_CLAUDE_SERVICE. Every other profile
// folder D keeps its account in D/.claude.json and its login under the same name
// plus "-" and the first 8 hex characters of SHA-256(D). Checked on 2026-10-04:
// ~/.claude-multi-direnv/personal -> "Claude Code-credentials-ee953553".
export function claudeKeychainService(profileDir) {
  const digest = createHash('sha256').update(profileDir).digest('hex');
  return `${DEFAULT_CLAUDE_SERVICE}-${digest.slice(0, 8)}`;
}

// Claude Code only renews a login while it runs on that profile, so a profile
// whose config has not changed for a day has an expired login. Leaving it out
// saves a Keychain read and the macOS prompt a first read of an item brings.
export const PROFILE_RECENT_SEC = 24 * 60 * 60;

function modifiedSec(path, statSyncImpl) {
  try { return Math.floor(statSyncImpl(path).mtimeMs / 1000); } catch { return null; }
}

// Every account signed in to a Claude Code profile on this Mac, once each.
// services lists the Keychain items to try for its login: the default profile
// first, then the most recently used. An account whose profiles are all idle
// has none, which means no login of it can still be current.
export function findClaudeLogins(options = {}) {
  const home = options.home ?? homedir();
  const statSyncImpl = options.statSyncImpl ?? statSync;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const read = (configPath) => readClaudeAccount({
    configPath, withEmail: true, readFileSyncImpl: options.readFileSyncImpl,
  });

  const profiles = [];
  const defaultAccount = read(join(home, '.claude.json'));
  if (defaultAccount) {
    profiles.push({ account: defaultAccount, service: DEFAULT_CLAUDE_SERVICE, recent: true });
  }
  const others = [];
  for (const dir of claudeProfileDirs({ ...options, home })) {
    const configPath = join(dir, '.claude.json');
    const account = read(configPath);
    if (!account) continue;
    const usedAt = modifiedSec(configPath, statSyncImpl) ?? 0;
    others.push({
      account, service: claudeKeychainService(dir), recent: nowSec - usedAt <= PROFILE_RECENT_SEC, usedAt,
    });
  }
  others.sort((left, right) => right.usedAt - left.usedAt);
  profiles.push(...others);

  const byId = new Map();
  for (const { account, service, recent } of profiles) {
    let login = byId.get(account.id);
    if (!login) {
      login = { id: account.id, plan: account.plan, email: account.email, services: [] };
      byId.set(account.id, login);
    }
    login.plan ??= account.plan;
    login.email ??= account.email;
    if (recent) login.services.push(service);
  }
  return [...byId.values()];
}

// An account no longer signed in anywhere on this Mac, typically one switched
// away from with /login, keeps its column this long after its last reading.
export const ABSENT_LOGIN_KEEP_SEC = 7 * 24 * 60 * 60;
export const ABSENT_LOGIN_ERROR = 'claude: not signed in on this Mac — re-auth';
const NOT_READ_YET = {
  ok: false, stale: false, error: 'remote usage has not been refreshed yet', bars: [],
};
const SUBSCRIPTION_PLANS = new Set(['MAX', 'PRO', 'TEAM', 'ENT']);

function emailProvider(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  const name = email.slice(email.lastIndexOf('@') + 1).split('.')[0];
  return name ? name[0].toUpperCase() + name.slice(1) : null;
}

function emailUser(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  return email.slice(0, email.lastIndexOf('@')) || null;
}

// One login is just "Claude". More are told apart by email provider ("Gmail",
// "Work"), or by the part before the @ when two share a provider.
export function claudeLoginLabels(emails) {
  const list = Array.isArray(emails) ? emails : [];
  if (list.length <= 1) return list.map(() => 'Claude');
  const providers = list.map(emailProvider);
  return list.map((email, index) => {
    const provider = providers[index];
    const shared = provider !== null && providers.filter((other) => other === provider).length > 1;
    if (provider !== null && !shared) return provider;
    return emailUser(email) ?? 'Claude';
  });
}

// A login that can't be used until Claude Code is opened on that account again,
// as opposed to a brief network or server failure.
export function isLoginError(error) {
  const text = String(error || '');
  return text.includes('re-auth')
    || text.includes('keychain lookup failed')
    || text.includes('no access token')
    || text.includes('invalid access token');
}

function loginOutput(entry, label) {
  const { block } = entry;
  return {
    label,
    email: entry.email,
    ...(entry.plan ? { account: entry.plan } : {}),
    ok: block.ok === true,
    stale: block.stale === true,
    error: typeof block.error === 'string' ? block.error : null,
    ...(Number.isFinite(block.error_status) ? { error_status: block.error_status } : {}),
    ...(Number.isFinite(block.retry_at) ? { retry_at: block.retry_at } : {}),
    bars: Array.isArray(block.bars) ? block.bars : [],
    ...(block.extra_usage ? { extra_usage: block.extra_usage } : {}),
    ...(block.resets ? { resets: block.resets } : {}),
    unreadable: entry.absent || (block.stale === true && isLoginError(block.error)),
    last_read_at: entry.lastReadAt,
  };
}

// The Claude columns, or null when the only column would be the signed-in
// account. Null keeps the card exactly as it was before logins were told apart,
// and so does an unknown signed-in account. Only subscriptions get a column.
export function assembleClaudeLogins({ primary, extras = [], memory, nowSec }) {
  const account = primary?.account;
  if (!account?.id) return null;
  const remembered = normalizeClaudeAccounts(memory);
  const seen = new Set([account.id]);
  const entries = [];
  const add = (id, plan, email, block, absent = false) => {
    const entry = remembered[id];
    entries.push({
      id,
      plan: plan ?? entry?.plan ?? null,
      email: email ?? entry?.email ?? null,
      block,
      absent,
      order: entry?.first_seen ?? entry?.updated_at ?? nowSec,
      lastReadAt: entry?.updated_at ?? null,
    });
  };
  const subscribed = (plan, block) => SUBSCRIPTION_PLANS.has(plan) || reportsPlanUsage(block?.bars);

  const primaryBlock = primary.block;
  // Straight after /login to an account never read before, the main block still
  // holds the previous account's bars, flagged stale. They are not this account's.
  // Judging by those borrowed bars would also give an API-billed account a column
  // for the two minutes before it is first read.
  const own = Boolean(remembered[account.id])
    || (primaryBlock?.ok === true && primaryBlock.stale !== true);
  const shownBlock = own ? primaryBlock : NOT_READ_YET;
  if (primaryBlock && primaryBlock.dormant !== true && subscribed(account.plan, shownBlock)) {
    add(account.id, account.plan, primary.email ?? null, shownBlock);
  }
  for (const { login, block, dormant } of extras) {
    if (!login?.id || seen.has(login.id)) continue;
    seen.add(login.id);
    if (dormant || !Array.isArray(block?.bars) || block.bars.length === 0) continue;
    if (subscribed(login.plan, block)) add(login.id, login.plan, login.email ?? null, block);
  }
  for (const [id, entry] of Object.entries(remembered)) {
    if (seen.has(id) || !reportsPlanUsage(entry.bars)) continue;
    if (!Number.isFinite(nowSec) || nowSec - entry.updated_at > ABSENT_LOGIN_KEEP_SEC) continue;
    add(id, null, null, { ok: true, stale: true, error: ABSENT_LOGIN_ERROR, bars: entry.bars }, true);
  }
  // A lone entry from elsewhere means the signed-in account got no column (it
  // is API-billed or lapsed), so that subscription takes the Claude column.
  if (entries.length === 0 || (entries.length === 1 && entries[0].id === account.id)) return null;
  entries.sort((left, right) => left.order - right.order
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const labels = claudeLoginLabels(entries.map((entry) => entry.email));
  return entries.map((entry, index) => loginOutput(entry, labels[index]));
}
