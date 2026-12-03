import { spawn } from 'node:child_process';

// GitHub publishes each plan's monthly Actions allowance, but its billing API
// reports only what was used, not the allowance. The plan name it does report
// is mapped here. Only Enterprise is listed: that is the plan this line is for.
export const INCLUDED_MINUTES_BY_PLAN = { enterprise: 50_000 };

// The runners the monthly allowance pays for. Larger runners are always billed
// and never draw on it. GitHub's 2026 pricing notes say Windows and macOS use
// up the allowance at their list price, so each of their minutes counts as that
// many Linux 2-core minutes: a macOS minute is about 10, a Windows one about 1.7.
const STANDARD_RUNNER_SKUS = new Set([
  'actions_linux',
  'actions_linux_slim',
  'actions_linux_arm',
  'actions_windows',
  'actions_windows_arm',
  'actions_macos',
]);
const LINUX_SKU = 'actions_linux';
const DEFAULT_LINUX_PRICE = 0.006;

const GH_TIMEOUT_MS = 15000;
const ORG_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function firstLine(text) {
  return String(text || '').trim().split('\n')[0].slice(0, 200);
}

// Runs `gh` with its own stored login and parses what it prints as JSON. The
// prompt and update notice are switched off: nobody is there to answer them.
export function runGh(args, { timeoutMs = GH_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl('gh', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
      });
    } catch (error) {
      reject(error);
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(reject, new Error(`gh ${args.join(' ')}: timed out`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => done(reject, error));
    child.on('close', (code) => {
      if (code !== 0) {
        done(reject, new Error(`gh ${args.join(' ')}: exited ${code}${err ? `: ${firstLine(err)}` : ''}`));
        return;
      }
      try { done(resolve, JSON.parse(out)); }
      catch { done(reject, new Error(`gh ${args.join(' ')}: reply was not JSON`)); }
    });
  });
}

// This month's standard-runner minutes, in Linux 2-core minutes at list price.
// Gross, not just the part the allowance covered, so a month that runs past
// the allowance shows how far past.
export function actionsMinutesUsed(summary) {
  const items = Array.isArray(summary?.usageItems) ? summary.usageItems : [];
  const skuOf = (item) => String(item?.sku ?? '').toLowerCase();
  const linuxPrice = positive(items.find((item) => skuOf(item) === LINUX_SKU)?.pricePerUnit)
    ?? DEFAULT_LINUX_PRICE;
  let used = 0;
  for (const item of items) {
    if (!STANDARD_RUNNER_SKUS.has(skuOf(item))) continue;
    const minutes = item.grossQuantity;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) continue;
    used += minutes * ((positive(item.pricePerUnit) ?? linuxPrice) / linuxPrice);
  }
  return Math.round(used);
}

// GitHub's billing month runs on UTC: minutes reset at midnight UTC on the 1st.
export function billingMonth(summary, nowSec) {
  const period = summary?.timePeriod;
  const fromReply = Number.isSafeInteger(period?.year) && Number.isSafeInteger(period?.month)
    && period.month >= 1 && period.month <= 12;
  const now = new Date(nowSec * 1000);
  const year = fromReply ? period.year : now.getUTCFullYear();
  const month = fromReply ? period.month : now.getUTCMonth() + 1;
  return {
    month: `${year}-${String(month).padStart(2, '0')}`,
    resets_at: Date.UTC(year, month, 1) / 1000,
  };
}

// Asks GitHub, through the gh CLI's login, for this month's Actions minutes in
// the first Enterprise organization whose billing this account can read.
// Resolves to null when there is nothing to show: no Enterprise organization,
// or none whose billing is readable. Throws when a request failed, so a
// passing outage keeps the last reading instead of hiding the line.
export async function fetchGitHubActions(nowSec = Math.floor(Date.now() / 1000), {
  ghApi = (path) => runGh(['api', path]),
} = {}) {
  const orgs = await ghApi('user/orgs?per_page=100');
  const logins = (Array.isArray(orgs) ? orgs : [])
    .map((org) => org?.login)
    .filter((login) => typeof login === 'string' && ORG_LOGIN.test(login));
  let failure = null;
  for (const login of logins) {
    let org;
    try { org = await ghApi(`orgs/${login}`); }
    catch (error) { failure = error; continue; }
    const plan = org?.plan?.name;
    const included = Object.hasOwn(INCLUDED_MINUTES_BY_PLAN, plan) ? INCLUDED_MINUTES_BY_PLAN[plan] : null;
    if (!included) continue;
    let summary;
    try { summary = await ghApi(`organizations/${login}/settings/billing/usage/summary`); }
    catch (error) { failure = error; continue; }
    return {
      ok: true,
      stale: false,
      error: null,
      org: login,
      plan,
      used_minutes: actionsMinutesUsed(summary),
      included_minutes: included,
      ...billingMonth(summary, nowSec),
      as_of: nowSec,
    };
  }
  if (failure) throw failure;
  return null;
}
