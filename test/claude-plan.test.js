import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_DORMANT_HOLD_SEC,
  claudeDormant,
  trackClaudePlan,
} from '../widget/lib/claude-plan.mjs';

const ACCOUNT = 'acct-1';
const withPlan = {
  ok: true,
  stale: false,
  bars: [
    { key: 'session', label: 'Session', percent: 12, resets_at: null },
    { key: 'weekly', label: 'Weekly', percent: 40, resets_at: null },
  ],
};
const withoutPlan = {
  ok: true,
  stale: false,
  bars: [
    { key: 'session', label: 'Session', percent: null, resets_at: null },
    { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
  ],
};

test('a first reading with no plan limits starts the clock', () => {
  const state = trackClaudePlan(null, { accountId: ACCOUNT, block: withoutPlan }, 1000);
  assert.deepEqual(state, { account: ACCOUNT, planless_since: 1000 });
});

test('later no-plan readings leave the running clock where it started', () => {
  const started = trackClaudePlan(null, { accountId: ACCOUNT, block: withoutPlan }, 1000);
  const later = trackClaudePlan(started, { accountId: ACCOUNT, block: withoutPlan }, 9000);
  assert.equal(later.planless_since, 1000);
});

test('a reading that reports a plan clears the clock', () => {
  const started = trackClaudePlan(null, { accountId: ACCOUNT, block: withoutPlan }, 1000);
  const cleared = trackClaudePlan(started, { accountId: ACCOUNT, block: withPlan }, 2000);
  assert.deepEqual(cleared, { account: ACCOUNT, planless_since: null });
});

test('a stale reading neither starts nor clears the clock', () => {
  const stale = { ...withoutPlan, stale: true };
  assert.equal(
    trackClaudePlan(null, { accountId: ACCOUNT, block: stale }, 1000).planless_since,
    null,
  );
  const started = { account: ACCOUNT, planless_since: 1000 };
  assert.equal(
    trackClaudePlan(started, { accountId: ACCOUNT, block: { ...withPlan, stale: true } }, 2000)
      .planless_since,
    1000,
  );
});

test('a failed reading neither starts nor clears the clock', () => {
  const failed = { ok: false, stale: false, error: 'claude usage request failed', bars: [] };
  assert.equal(
    trackClaudePlan(null, { accountId: ACCOUNT, block: failed }, 1000).planless_since,
    null,
  );
  const started = { account: ACCOUNT, planless_since: 1000 };
  assert.equal(
    trackClaudePlan(started, { accountId: ACCOUNT, block: failed }, 2000).planless_since,
    1000,
  );
});

test('switching accounts starts the new account over with no clock', () => {
  const started = { account: ACCOUNT, planless_since: 1000 };
  const failed = { ok: false, stale: false, error: 'unavailable', bars: [] };
  const switched = trackClaudePlan(started, { accountId: 'acct-2', block: failed }, 2000);
  assert.deepEqual(switched, { account: 'acct-2', planless_since: null });
});

test('an unknown account keeps its own clock rather than borrowing another account\'s', () => {
  const started = { account: ACCOUNT, planless_since: 1000 };
  const unknown = trackClaudePlan(started, { accountId: null, block: withoutPlan }, 2000);
  assert.deepEqual(unknown, { account: null, planless_since: 2000 });
});

test('a malformed stored clock is discarded rather than trusted', () => {
  const junk = { account: { nested: true }, planless_since: 'soon' };
  const state = trackClaudePlan(junk, { accountId: ACCOUNT, block: withoutPlan }, 1000);
  assert.deepEqual(state, { account: ACCOUNT, planless_since: 1000 });
});

test('claudeDormant stays false until the clock has run the full hold', () => {
  const state = { account: ACCOUNT, planless_since: 1000 };
  assert.equal(claudeDormant(state, withoutPlan, 1000), false);
  assert.equal(claudeDormant(state, withoutPlan, 1000 + CLAUDE_DORMANT_HOLD_SEC - 1), false);
  assert.equal(claudeDormant(state, withoutPlan, 1000 + CLAUDE_DORMANT_HOLD_SEC), true);
});

test('claudeDormant is false without a running clock', () => {
  assert.equal(claudeDormant(null, withPlan, 9_999_999), false);
  assert.equal(
    claudeDormant({ account: ACCOUNT, planless_since: null }, withPlan, 9_999_999),
    false,
  );
});

test('claudeDormant ignores a clock that claims to start in the future', () => {
  assert.equal(claudeDormant({ account: ACCOUNT, planless_since: 9_000_000 }, withoutPlan, 1000),
    false);
});

// An outage that outlasts the hold must not finish what one odd answer started:
// silence is not a reading, so the run-out clock waits for a live one.
test('claudeDormant needs a live reading, not just an expired clock', () => {
  const state = { account: ACCOUNT, planless_since: 1000 };
  const elapsed = 1000 + CLAUDE_DORMANT_HOLD_SEC;
  assert.equal(claudeDormant(state, { ...withoutPlan, stale: true }, elapsed), false);
  assert.equal(
    claudeDormant(state, { ok: false, stale: false, error: 'down', bars: [] }, elapsed),
    false,
  );
  assert.equal(claudeDormant(state, withoutPlan, elapsed), true);
});

test('the hold is one hour', () => {
  assert.equal(CLAUDE_DORMANT_HOLD_SEC, 3600);
});
