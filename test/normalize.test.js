import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasReportedPercent, normalizeClaude, normalizeClaudeExtraUsage, normalizeClaudeResets, normalizeCodex,
  normalizeCodexCreditBalance, normalizeCodexResetCredits, reportsPlanUsage,
} from '../widget/lib/normalize.mjs';

const SAMPLE = {
  five_hour: { utilization: 54.0, resets_at: '2026-07-07T14:50:00+00:00' },
  seven_day: { utilization: 3.0, resets_at: '2026-07-14T11:00:00+00:00' },
  seven_day_opus: null,
  limits: [
    { kind: 'session', group: 'session', percent: 54, scope: null, resets_at: '2026-07-07T14:50:00+00:00' },
    { kind: 'weekly_all', group: 'weekly', percent: 3, scope: null, resets_at: '2026-07-14T11:00:00+00:00' },
    { kind: 'weekly_scoped', group: 'weekly', percent: 2, scope: { model: { display_name: 'Fable' } } }
  ]
};

function recordTrimInputLengths(callback) {
  const originalTrim = String.prototype.trim;
  const inputLengths = [];
  String.prototype.trim = function trimProbe() {
    inputLengths.push(this.length);
    return originalTrim.call(this);
  };
  try {
    return { result: callback(), inputLengths };
  } finally {
    String.prototype.trim = originalTrim;
  }
}

test('normalizeClaude maps the three bars with epoch-second resets', () => {
  const bars = normalizeClaude(SAMPLE);
  assert.equal(bars.length, 3);
  assert.deepEqual(bars.map(b => b.key), ['session', 'weekly', 'top']);
  assert.equal(bars[0].label, 'Session');
  assert.equal(bars[0].percent, 54);
  assert.equal(bars[0].resets_at, Math.floor(Date.parse('2026-07-07T14:50:00+00:00') / 1000));
  assert.equal(bars[1].percent, 3);
  assert.equal(bars[2].label, 'Fable');
  assert.equal(bars[2].percent, 2);
});

test('normalizeClaude falls back to flat fields when limits[] is empty', () => {
  const bars = normalizeClaude({ five_hour: { utilization: 12, resets_at: '2026-07-07T14:50:00+00:00' }, seven_day: { utilization: 7, resets_at: '2026-07-14T11:00:00+00:00' }, limits: [] });
  assert.equal(bars.length, 2);
  assert.equal(bars[0].percent, 12);
  assert.equal(bars[1].percent, 7);
});

test('normalizeClaude reports an account with no plan windows as unknown, not zero', () => {
  // An API-billed account answers the usage endpoint without any plan limits.
  // Recording 0% would look like a real "idle" reading and overwrite the
  // subscription account's numbers the next time bars are cached.
  const bars = normalizeClaude({ limits: [] });
  assert.deepEqual(bars, [
    { key: 'session', label: 'Session', percent: null, resets_at: null },
    { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
  ]);
  assert.equal(reportsPlanUsage(bars), false);
});

test('normalizeClaude keeps a genuine zero distinct from an absent plan', () => {
  const bars = normalizeClaude({
    limits: [
      { kind: 'session', group: 'session', percent: 0, resets_at: '2026-07-07T14:50:00+00:00' },
    ],
  });
  assert.equal(bars[0].percent, 0);
  assert.equal(bars[1].percent, null);
  assert.equal(reportsPlanUsage(bars), true);
  assert.equal(hasReportedPercent(bars[0]), true);
  assert.equal(hasReportedPercent(bars[1]), false);
});

test('normalizeClaude leaves an unusable scoped percent unreported', () => {
  const bars = normalizeClaude({
    limits: [{
      kind: 'weekly_scoped', group: 'weekly', percent: 'not-a-number',
      scope: { model: { display_name: 'Fable' } },
    }],
  });
  assert.deepEqual(bars[2], { key: 'top', label: 'Fable', percent: null, resets_at: null });
});

test('reportsPlanUsage rejects anything that is not a bar list with a finite percent', () => {
  assert.equal(reportsPlanUsage(null), false);
  assert.equal(reportsPlanUsage([]), false);
  assert.equal(reportsPlanUsage([{ percent: Number.NaN }]), false);
  assert.equal(reportsPlanUsage([{ percent: '20' }]), false);
  assert.equal(reportsPlanUsage([{ percent: null }, { percent: 3 }]), true);
});

test('normalizeClaude bounds all-whitespace scoped-label validation', () => {
  const displayName = ' '.repeat(1_000_000);
  const { result: bars, inputLengths } = recordTrimInputLengths(() => normalizeClaude({
    limits: [{
      kind: 'weekly_scoped', group: 'weekly', percent: 30,
      scope: { model: { display_name: displayName } },
    }],
  }));

  assert.deepEqual(bars.map((bar) => bar.key), ['session', 'weekly']);
  assert.equal(inputLengths.length > 0, true);
  assert.equal(Math.max(...inputLengths) <= 240, true);
});

test('normalizeClaude safely omits a label beyond a bounded whitespace prefix', () => {
  const displayName = `${' '.repeat(1_000_000)}Hidden model`;
  const { result: bars, inputLengths } = recordTrimInputLengths(() => normalizeClaude({
    limits: [{
      kind: 'weekly_scoped', group: 'weekly', percent: 30,
      scope: { model: { display_name: displayName } },
    }],
  }));

  assert.deepEqual(bars.map((bar) => bar.key), ['session', 'weekly']);
  assert.equal(inputLengths.length > 0, true);
  assert.equal(Math.max(...inputLengths) <= 240, true);
});

test('normalizeCodex maps primary→5h and secondary→weekly', () => {
  const bars = normalizeCodex({
    limitId: 'codex',
    primary: { usedPercent: 8, windowDurationMins: 300, resetsAt: 1783435887 },
    secondary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1784007849 },
  });
  assert.deepEqual(bars, [
    { key: '5h', label: '5-hour', percent: 8, resets_at: 1783435887 },
    { key: 'weekly', label: 'Weekly', percent: 6, resets_at: 1784007849 },
  ]);
});

test('normalizeCodex throws when a window is missing', () => {
  assert.throws(() => normalizeCodex({ primary: { usedPercent: 8 } }));
});

test('normalizeCodex accepts the newer weekly-only shape', () => {
  const bars = normalizeCodex({
    primary: { usedPercent: 17, windowDurationMins: 10080, resetsAt: 1784007849 },
    secondary: null,
  });
  assert.deepEqual(bars, [
    { key: 'weekly', label: 'Weekly', percent: 17, resets_at: 1784007849 },
  ]);
});

test('normalizeCodex maps a 0% window straight through (detection is the caller job)', () => {
  const now = 1783634629;
  const bars = normalizeCodex({
    limitId: 'codex',
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + 300 * 60 },
    secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1784007849 },
  });
  assert.deepEqual(bars, [
    { key: '5h', label: '5-hour', percent: 0, resets_at: now + 300 * 60 },
    { key: 'weekly', label: 'Weekly', percent: 25, resets_at: 1784007849 },
  ]);
});

test('normalizeCodexResetCredits keeps the count and soonest available expiry', () => {
  assert.deepEqual(normalizeCodexResetCredits({
    availableCount: 2,
    credits: [
      {
        id: 'RateLimitResetCredit_later',
        resetType: 'codexRateLimits',
        status: 'available',
        grantedAt: 1,
        expiresAt: 2000,
        title: 'Full reset',
      },
      {
        id: 'RateLimitResetCredit_soon',
        resetType: 'codexRateLimits',
        status: 'available',
        grantedAt: 1,
        expiresAt: 1500,
        title: 'Full reset (Weekly + 5 hr)',
      },
      {
        id: 'RateLimitResetCredit_used',
        resetType: 'codexRateLimits',
        status: 'redeemed',
        grantedAt: 1,
        expiresAt: 100,
        title: 'Already used',
      },
    ],
  }), {
    available: 2,
    expires_at: 1500,
    title: 'Full reset (Weekly + 5 hr)',
    credits: [
      { expires_at: 1500, title: 'Full reset (Weekly + 5 hr)' },
      { expires_at: 2000, title: 'Full reset' },
    ],
  });
});

test('normalizeCodexResetCredits accepts a count with no detail rows', () => {
  assert.deepEqual(normalizeCodexResetCredits({ availableCount: 1, credits: null }), {
    available: 1, expires_at: null,
  });
  assert.deepEqual(normalizeCodexResetCredits({ availableCount: 0 }), {
    available: 0, expires_at: null,
  });
});

test('normalizeCodexResetCredits ignores unusable summaries', () => {
  assert.equal(normalizeCodexResetCredits(null), null);
  assert.equal(normalizeCodexResetCredits({}), null);
  assert.equal(normalizeCodexResetCredits({ availableCount: -1 }), null);
  assert.equal(normalizeCodexResetCredits({ availableCount: '1' }), null);
});

test('normalizeClaudeExtraUsage reads cents and ignores a partial object', () => {
  assert.deepEqual(normalizeClaudeExtraUsage({
    extra_usage: { used_credits: 640.4, monthly_limit: 5000 },
  }), { used_credits: 640, monthly_limit: 5000 });
  assert.equal(normalizeClaudeExtraUsage({ extra_usage: { used_credits: 10 } }), null);
  assert.equal(normalizeClaudeExtraUsage({}), null);
});

// The block as /api/oauth/usage?cedar_ember=1 returned it on 2026-10-09.
const OPUS_LAUNCH_GRANT = {
  id: 'opus55-launch-promax-20260921',
  label: 'Claude Opus 5.5 launch: one usage-limit reset for Pro and Max',
  resets_total: 1,
  resets_left: 1,
  starts_at: '2026-09-22T16:00:00+00:00',
  ends_at: '2026-10-22T16:00:00+00:00',
  clears: ['five_hour', 'seven_day', 'seven_day_overage_included'],
  paused: false,
  usable_now: true,
  use_requires_limit: false,
  percent_used: { five_hour: 14, seven_day: 82, seven_day_overage_included: 0 },
  blocking: [],
  arm: null,
};
const claudeResets = (grants, extra = {}) => normalizeClaudeResets({
  cedar_ember: {
    eligible: true, ineligible_reason: null, grants, next_grant_id: grants[0]?.id ?? null, ...extra,
  },
});

test('normalizeClaudeResets reads a Claude limit reset as a full reset with its expiry', () => {
  assert.deepEqual(claudeResets([OPUS_LAUNCH_GRANT]), {
    available: 1,
    expires_at: 1792684800,
    title: 'Full reset',
    credits: [{ expires_at: 1792684800, title: 'Full reset' }],
  });
});

test('normalizeClaudeResets names a reset after the limits it refills', () => {
  const titleFor = (clears) => claudeResets([{ ...OPUS_LAUNCH_GRANT, clears }])?.title;
  assert.equal(titleFor(['five_hour']), '5-hour reset');
  assert.equal(titleFor(['seven_day', 'seven_day_overage_included']), 'Weekly reset');
  assert.equal(titleFor([]), 'Reset');
  assert.equal(titleFor('five_hour'), 'Reset');
});

test('normalizeClaudeResets counts every reset left, soonest expiry first', () => {
  const resets = claudeResets([
    { ...OPUS_LAUNCH_GRANT, id: 'later', resets_left: 2, ends_at: '2026-11-05T16:00:00+00:00', clears: ['five_hour'] },
    { ...OPUS_LAUNCH_GRANT, id: 'never', ends_at: null },
    OPUS_LAUNCH_GRANT,
  ]);
  assert.equal(resets.available, 4);
  assert.equal(resets.expires_at, 1792684800);
  assert.equal(resets.title, 'Full reset');
  assert.deepEqual(resets.credits, [
    { expires_at: 1792684800, title: 'Full reset' },
    { expires_at: 1793894400, title: '5-hour reset' },
    { expires_at: 1793894400, title: '5-hour reset' },
    { expires_at: null, title: 'Full reset' },
  ]);
});

test('normalizeClaudeResets reports nothing when no reset can be used', () => {
  assert.equal(normalizeClaudeResets({}), null);
  assert.equal(normalizeClaudeResets(null), null);
  assert.equal(normalizeClaudeResets({ cedar_ember: null }), null);
  // What the server sends a client it does not recognise, or an old Claude Code.
  assert.equal(normalizeClaudeResets({
    cedar_ember: { eligible: false, ineligible_reason: 'surface', grants: [] },
  }), null);
  assert.equal(claudeResets([OPUS_LAUNCH_GRANT], { eligible: false }), null);
  assert.equal(claudeResets([]), null);
  assert.equal(claudeResets([{ ...OPUS_LAUNCH_GRANT, resets_left: 0 }]), null);
  assert.equal(claudeResets([{ ...OPUS_LAUNCH_GRANT, paused: true }]), null);
  assert.equal(claudeResets([{ ...OPUS_LAUNCH_GRANT, resets_left: 1.5 }]), null);
  assert.equal(claudeResets([{ ...OPUS_LAUNCH_GRANT, resets_left: '1' }]), null);
  assert.equal(normalizeClaudeResets({ cedar_ember: { eligible: true, grants: 'many' } }), null);
});

test('normalizeClaudeResets keeps the count but lists only a few rows for a huge grant', () => {
  const resets = claudeResets([
    { ...OPUS_LAUNCH_GRANT, resets_left: 1_000_000_000, ends_at: '2026-11-05T16:00:00+00:00' },
    OPUS_LAUNCH_GRANT,
  ]);
  assert.equal(resets.available, 1_000_000_001);
  assert.equal(resets.credits.length, 10);
  // The sooner reset still leads, though the huge grant came first.
  assert.equal(resets.expires_at, 1792684800);
  assert.deepEqual(resets.credits[0], { expires_at: 1792684800, title: 'Full reset' });
});

test('normalizeCodexCreditBalance reads a credit balance and ignores reset credits', () => {
  assert.equal(normalizeCodexCreditBalance({ credits: { balance: '18.20' } }), 18.2);
  assert.equal(normalizeCodexCreditBalance({ rateLimits: { creditsBalance: 4 } }), 4);
  assert.equal(normalizeCodexCreditBalance({
    rateLimitResetCredits: { availableCount: 2 },
  }), null);
  assert.equal(normalizeCodexCreditBalance({}), null);
});
