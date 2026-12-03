import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { decodeAccountUsageMessage, decodeReadMessage, fetchCodexOnce } from '../widget/lib/codex.mjs';

const NOW = 1783634629;
const win = (usedPercent, mins, resetsAt) => ({ usedPercent, windowDurationMins: mins, resetsAt });
const reply = (rateLimits) => ({ id: 1, result: { rateLimits } });

// Regression: a genuine 0%-usage account reports every window at 0% with a reset
// rolled to now+window (windows anchor only once usage is spent). That is
// indistinguishable from a synthetic "unloaded" snapshot, and the old two-read
// heuristic rejected it — so the widget painted stale disk numbers over a correct
// live 0%. A valid live read is now trusted as-is.
test('decodeReadMessage: genuine all-zero rolling read → 0%/0% bars, not rejected', () => {
  const bars = decodeReadMessage(reply({
    primary: win(0, 300, NOW + 300 * 60),
    secondary: win(0, 10080, NOW + 10080 * 60),
  }));
  assert.deepEqual(bars, [
    { key: '5h', label: '5-hour', percent: 0, resets_at: NOW + 300 * 60 },
    { key: 'weekly', label: 'Weekly', percent: 0, resets_at: NOW + 10080 * 60 },
  ]);
});

test('decodeReadMessage: real usage passes straight through', () => {
  const bars = decodeReadMessage(reply({
    primary: win(11, 300, 1783676657),
    secondary: win(2, 10080, 1784263457),
  }));
  assert.deepEqual(bars, [
    { key: '5h', label: '5-hour', percent: 11, resets_at: 1783676657 },
    { key: 'weekly', label: 'Weekly', percent: 2, resets_at: 1784263457 },
  ]);
});

test('decodeReadMessage: weekly-only account remains available', () => {
  const bars = decodeReadMessage(reply({
    primary: win(17, 10080, 1784263457),
    secondary: null,
  }));
  assert.deepEqual(bars, [
    { key: 'weekly', label: 'Weekly', percent: 17, resets_at: 1784263457 },
  ]);
});

// Hard failures must throw so fetchCodex() falls back to the on-disk capture.
test('decodeReadMessage: rpc error → throws', () => {
  assert.throws(() => decodeReadMessage({ id: 1, error: { code: -1, message: 'nope' } }));
});

test('decodeReadMessage: reply with no rateLimits → throws', () => {
  assert.throws(() => decodeReadMessage({ id: 1, result: {} }));
});

test('decodeReadMessage: reply missing a window → throws', () => {
  assert.throws(() => decodeReadMessage(reply({ primary: win(0, 300, NOW) })));
});

test('decodeAccountUsageMessage keeps the documented account activity shape', () => {
  assert.deepEqual(decodeAccountUsageMessage({ id: 2, result: {
    summary: { lifetimeTokens: 1_234_567, peakDailyTokens: 45_678 },
    dailyUsageBuckets: [
      { startDate: '2026-07-15', tokens: 100 },
      { startDate: '2026-07-16', tokens: 250 },
    ],
  } }), {
    summary: { lifetimeTokens: 1_234_567, peakDailyTokens: 45_678 },
    dailyUsageBuckets: [
      { startDate: '2026-07-15', tokens: 100 },
      { startDate: '2026-07-16', tokens: 250 },
    ],
  });
});

test('decodeAccountUsageMessage rejects rpc errors and missing summaries', () => {
  assert.throws(() => decodeAccountUsageMessage({ id: 2, error: { code: -1, message: 'nope' } }), /rpc error/);
  assert.throws(() => decodeAccountUsageMessage({ id: 2, result: {} }), /no summary/);
});

function replyingSpawn(messages) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = { write() {} };
    child.kill = () => {};
    queueMicrotask(() => {
      for (const message of messages) child.stdout.emit('data', `${JSON.stringify(message)}\n`);
    });
    return child;
  };
}

function partiallyReplyingSpawn(message, event, detail) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = { write() {} };
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(message)}\n`);
      child.emit(event, detail);
    });
    return child;
  };
}

// codex 0.154.0 removed `untrusted` from --ask-for-approval. The CLI rejects an
// unknown value by exiting 2 before it reads a single request, so the widget lost
// every live reading to the disk fallback and sat frozen on a stale capture —
// wrong percentages, and no banked reset credits, which only the live reply
// carries. Pin the spawn to values the CLI still accepts.
test('fetchCodexOnce asks codex for a read-only app-server that never prompts', async () => {
  let spawned = null;
  await fetchCodexOnce(1000, (command, args, options) => {
    spawned = { command, args, options };
    return replyingSpawn([reply({
      primary: win(11, 300, 1783676657),
      secondary: win(2, 10080, 1784263457),
    })])();
  });

  assert.equal(spawned.command, 'codex');
  assert.deepEqual(spawned.args, ['-s', 'read-only', '-a', 'never', 'app-server']);
});

test('fetchCodexOnce keeps account usage when the rate-limit rpc fails first', async () => {
  const usage = {
    summary: { lifetimeTokens: 300 },
    dailyUsageBuckets: [{ startDate: '2026-07-16', tokens: 300 }],
  };
  const result = await fetchCodexOnce(1000, replyingSpawn([
    { id: 1, error: { code: -1, message: 'rate unavailable' } },
    { id: 2, result: usage },
  ]));

  assert.equal(result.rateLimits.ok, false);
  assert.match(result.rateLimits.error, /rate unavailable/);
  assert.deepEqual(result.accountUsage, { ok: true, value: usage });
});

test('fetchCodexOnce keeps rate limits when account usage fails first', async () => {
  const result = await fetchCodexOnce(1000, replyingSpawn([
    { id: 2, error: { code: -1, message: 'usage unavailable' } },
    reply({
      primary: win(11, 300, 1783676657),
      secondary: win(2, 10080, 1784263457),
    }),
  ]));

  assert.deepEqual(result.rateLimits.value.map((bar) => bar.percent), [11, 2]);
  assert.equal(result.accountUsage.ok, false);
  assert.match(result.accountUsage.error, /usage unavailable/);
});

test('fetchCodexOnce keeps a partial account reply when the subprocess errors', async () => {
  const usage = { summary: { lifetimeTokens: 300 }, dailyUsageBuckets: [] };
  const result = await fetchCodexOnce(1000, partiallyReplyingSpawn(
    { id: 2, result: usage },
    'error',
    new Error('transport failed'),
  ));

  assert.equal(result.rateLimits.ok, false);
  assert.match(result.rateLimits.error, /transport failed/);
  assert.deepEqual(result.accountUsage, { ok: true, value: usage });
});

test('fetchCodexOnce keeps banked reset credits from the rate-limit reply', async () => {
  const result = await fetchCodexOnce(1000, replyingSpawn([
    {
      id: 1,
      result: {
        rateLimits: {
          primary: win(11, 300, 1783676657),
          secondary: win(2, 10080, 1784263457),
        },
        rateLimitResetCredits: {
          availableCount: 1,
          credits: [{
            id: 'RateLimitResetCredit_keep-out-of-output',
            resetType: 'codexRateLimits',
            status: 'available',
            grantedAt: 1,
            expiresAt: 1784263457,
            title: 'Full reset',
          }],
        },
      },
    },
    { id: 2, result: { summary: { lifetimeTokens: 1 }, dailyUsageBuckets: [] } },
  ]));

  assert.deepEqual(result.rateLimits.resets, {
    available: 1,
    expires_at: 1784263457,
    title: 'Full reset',
    credits: [{ expires_at: 1784263457, title: 'Full reset' }],
  });
  assert.equal(JSON.stringify(result).includes('RateLimitResetCredit_keep-out-of-output'), false);
  assert.equal(result.rateLimits.credits_balance, undefined);
});

test('fetchCodexOnce keeps the plan and prepaid balance from the rate-limit reply', async () => {
  const result = await fetchCodexOnce(1000, replyingSpawn([
    {
      id: 1,
      result: {
        rateLimits: {
          planType: 'pro',
          primary: win(11, 300, 1783676657),
          secondary: win(2, 10080, 1784263457),
        },
        credits: { balance: '18.20' },
        rateLimitResetCredits: { availableCount: 2 },
      },
    },
    { id: 2, result: { summary: { lifetimeTokens: 1 }, dailyUsageBuckets: [] } },
  ]));

  assert.equal(result.rateLimits.credits_balance, 18.2);
  assert.equal(result.rateLimits.resets.available, 2);
  assert.equal(result.rateLimits.account, 'PRO');
});
