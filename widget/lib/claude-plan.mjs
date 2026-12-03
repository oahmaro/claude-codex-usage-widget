import { reportsPlanUsage } from './normalize.mjs';

// A lapsed subscription does not fail the usage request — it answers it with no
// session or weekly window at all, exactly as an API-billed account does. That
// absence is the only automatic signal there is, so the widget waits an hour of
// consistent no-plan answers before acting on it. Coming back needs no wait: a
// single reading that reports a plan clears the clock.
export const CLAUDE_DORMANT_HOLD_SEC = 3600;

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function safeAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value) ? value : null;
}

function safeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Only a fresh reading moves the clock. A stale block is the previous answer
// shown again, and a failed one is no answer at all; letting either start the
// clock would let a network outage retire the subscription.
function freshBars(block) {
  if (block?.ok !== true || block.stale === true) return null;
  return Array.isArray(block.bars) && block.bars.length ? block.bars : null;
}

export function trackClaudePlan(previous, { accountId = null, block } = {}, nowSec) {
  const account = safeAccountId(accountId);
  // The clock belongs to one account. A switch starts the new one over rather
  // than retiring it on the strength of the account it replaced.
  const carried = safeAccountId(previous?.account) === account
    ? safeEpoch(previous?.planless_since)
    : null;
  const bars = freshBars(block);
  if (bars === null) return { account, planless_since: carried };
  if (reportsPlanUsage(bars)) return { account, planless_since: null };
  return { account, planless_since: carried ?? safeEpoch(nowSec) };
}

// Retiring Claude takes a live answer as well as an expired clock. Otherwise an
// outage that outlasts the hold would finish what a single odd response started,
// and the subscription would vanish while Anthropic was simply unreachable.
export function claudeDormant(state, block, nowSec, holdSec = CLAUDE_DORMANT_HOLD_SEC) {
  const since = safeEpoch(state?.planless_since);
  if (since === null || !Number.isFinite(nowSec)) return false;
  if (freshBars(block) === null) return false;
  return nowSec - since >= holdSec;
}
