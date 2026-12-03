import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_REMEMBERED_ACCOUNTS,
  claudeAccountTag,
  claudePlanTag,
  normalizeClaudeAccounts,
  readClaudeAccount,
  rememberClaudeBlock,
  rememberedClaudeBlock,
} from '../widget/lib/claude-account.mjs';

const MAX_ACCOUNT = '11111111-1111-4111-8111-111111111111';
const API_ACCOUNT = 'e1f2a3b4-c5d6-47e8-9012-3456789abcde';

function bars(percent) {
  return [{ key: 'weekly', label: 'Weekly', percent, resets_at: 2000 }];
}

function withConfig(contents, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-account-'));
  const configPath = join(dir, '.claude.json');
  if (contents !== null) writeFileSync(configPath, contents);
  try { return fn(configPath); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test('readClaudeAccount reports the signed-in account and its plan tag', () => {
  withConfig(JSON.stringify({
    oauthAccount: { accountUuid: MAX_ACCOUNT, organizationType: 'claude_max' },
  }), (configPath) => {
    assert.deepEqual(readClaudeAccount({ configPath }), { id: MAX_ACCOUNT, plan: 'MAX' });
  });
});

test('readClaudeAccount reports an unrecognised organisation type without a plan tag', () => {
  withConfig(JSON.stringify({
    oauthAccount: { accountUuid: API_ACCOUNT, organizationType: 'api_console' },
  }), (configPath) => {
    assert.deepEqual(readClaudeAccount({ configPath }), { id: API_ACCOUNT, plan: null });
  });
});

test('readClaudeAccount treats a missing, truncated, or identity-less config as unknown', () => {
  withConfig(null, (configPath) => {
    assert.equal(readClaudeAccount({ configPath }), null);
  });
  withConfig('{"oauthAccount":{"accountUuid":"b94b46', (configPath) => {
    assert.equal(readClaudeAccount({ configPath }), null);
  });
  withConfig(JSON.stringify({ oauthAccount: {} }), (configPath) => {
    assert.equal(readClaudeAccount({ configPath }), null);
  });
  withConfig(JSON.stringify({ oauthAccount: { accountUuid: 'has spaces and / slashes' } }), (configPath) => {
    assert.equal(readClaudeAccount({ configPath }), null);
  });
});

test('claudePlanTag maps known subscription organisations only', () => {
  assert.equal(claudePlanTag('claude_max'), 'MAX');
  assert.equal(claudePlanTag('CLAUDE_PRO'), 'PRO');
  assert.equal(claudePlanTag('claude_team'), 'TEAM');
  assert.equal(claudePlanTag('claude_enterprise'), 'ENT');
  assert.equal(claudePlanTag('api'), null);
  assert.equal(claudePlanTag(undefined), null);
});

test('claudeAccountTag names an API-billed account only once its bars report no plan', () => {
  const account = { id: API_ACCOUNT, plan: null };
  assert.equal(claudeAccountTag(account, bars(null)), 'API');
  assert.equal(claudeAccountTag(account, bars(20)), null);
  // Empty bars mean "not read yet", which must not be mistaken for API billing.
  assert.equal(claudeAccountTag(account, []), null);
  assert.equal(claudeAccountTag(null, bars(null)), null);
  // A known plan wins even while a refresh has yet to report anything.
  assert.equal(claudeAccountTag({ id: MAX_ACCOUNT, plan: 'MAX' }, []), 'MAX');
});

test('remembering a Claude block keeps each account own bars apart', () => {
  let accounts = rememberClaudeBlock({}, MAX_ACCOUNT, {
    ok: true, stale: false, error: null, bars: bars(93),
  }, 1000);
  accounts = rememberClaudeBlock(accounts, API_ACCOUNT, {
    ok: true, stale: false, error: null, bars: bars(null),
  }, 1010);

  assert.deepEqual(rememberedClaudeBlock(accounts, MAX_ACCOUNT), {
    ok: true, stale: false, error: null, bars: bars(93),
  });
  assert.deepEqual(rememberedClaudeBlock(accounts, API_ACCOUNT), {
    ok: true, stale: false, error: null, bars: bars(null),
  });
  assert.equal(rememberedClaudeBlock(accounts, 'never-seen'), null);
  assert.equal(rememberedClaudeBlock(accounts, null), null);
});

// Remembered accounts are held on a null-prototype object so a hostile cache key
// such as "__proto__" stays an ordinary entry, so assertions compare a plain copy.
const plain = (accounts) => ({ ...accounts });

test('remembering ignores unknown accounts and readings that are not fresh successes', () => {
  const fresh = { ok: true, stale: false, error: null, bars: bars(93) };
  assert.deepEqual(plain(rememberClaudeBlock({}, null, fresh, 1000)), {});
  assert.deepEqual(plain(rememberClaudeBlock({}, MAX_ACCOUNT, { ...fresh, stale: true }, 1000)), {});
  assert.deepEqual(plain(rememberClaudeBlock({}, MAX_ACCOUNT, { ok: false, bars: [] }, 1000)), {});
  assert.deepEqual(plain(rememberClaudeBlock({}, MAX_ACCOUNT, { ...fresh, bars: [] }, 1000)), {});
});

test('a hostile remembered-account key cannot reach Object.prototype', () => {
  const accounts = normalizeClaudeAccounts(JSON.parse(
    `{"__proto__":{"bars":[{"key":"weekly","label":"Weekly","percent":99,"resets_at":1}]}}`,
  ));
  assert.deepEqual(rememberedClaudeBlock(accounts, '__proto__').bars, [
    { key: 'weekly', label: 'Weekly', percent: 99, resets_at: 1 },
  ]);
  assert.equal(Object.getPrototypeOf(accounts), null);
  assert.equal({}.bars, undefined);
});

test('remembered accounts are validated and capped at the newest few', () => {
  assert.deepEqual(plain(normalizeClaudeAccounts(null)), {});
  assert.deepEqual(plain(normalizeClaudeAccounts('nope')), {});
  assert.deepEqual(plain(normalizeClaudeAccounts({ 'bad id': { bars: bars(1) } })), {});
  assert.deepEqual(plain(normalizeClaudeAccounts({ [MAX_ACCOUNT]: { bars: 'nope' } })), {});
  assert.deepEqual(
    plain(normalizeClaudeAccounts({ [MAX_ACCOUNT]: { bars: [{ key: 1, label: 'x' }] } })),
    {},
  );
  assert.deepEqual(plain(normalizeClaudeAccounts({
    [MAX_ACCOUNT]: { bars: [{ key: 'weekly', label: 'Weekly', percent: 'x', resets_at: 'y' }] },
  })), {
    [MAX_ACCOUNT]: {
      bars: [{ key: 'weekly', label: 'Weekly', percent: null, resets_at: null }],
      updated_at: 0,
    },
  });

  let accounts = {};
  for (let index = 0; index <= MAX_REMEMBERED_ACCOUNTS; index += 1) {
    accounts = rememberClaudeBlock(accounts, `account-${index}`, {
      ok: true, stale: false, error: null, bars: bars(index),
    }, 1000 + index);
  }
  const ids = Object.keys(accounts);
  assert.equal(ids.length, MAX_REMEMBERED_ACCOUNTS);
  assert.equal(ids.includes('account-0'), false);
  assert.equal(ids.includes(`account-${MAX_REMEMBERED_ACCOUNTS}`), true);
});

test('remembering keeps the email, plan, and when the account was first seen', () => {
  const fresh = { ok: true, stale: false, error: null, bars: bars(40) };
  let accounts = rememberClaudeBlock({}, MAX_ACCOUNT, fresh, 1000, {
    email: 'you@gmail.com', plan: 'MAX',
  });
  accounts = rememberClaudeBlock(accounts, MAX_ACCOUNT, fresh, 2000);
  assert.deepEqual(accounts[MAX_ACCOUNT], {
    bars: bars(40), updated_at: 2000, email: 'you@gmail.com', plan: 'MAX', first_seen: 1000,
  });
});

test('an account remembered before first-seen was kept dates from its last reading', () => {
  const legacy = { [MAX_ACCOUNT]: { bars: bars(40), updated_at: 900 } };
  const accounts = rememberClaudeBlock(legacy, MAX_ACCOUNT, {
    ok: true, stale: false, error: null, bars: bars(41),
  }, 2000);
  assert.equal(accounts[MAX_ACCOUNT].first_seen, 900);
});

test('remembered details are validated like everything else from disk', () => {
  assert.deepEqual(plain(normalizeClaudeAccounts({
    [MAX_ACCOUNT]: {
      bars: bars(1), updated_at: 5, email: 'not an email', plan: 'GOLD', first_seen: -1,
    },
  })), { [MAX_ACCOUNT]: { bars: bars(1), updated_at: 5 } });
});
