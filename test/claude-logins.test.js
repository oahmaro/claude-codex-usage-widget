import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ABSENT_LOGIN_KEEP_SEC, PROFILE_RECENT_SEC, assembleClaudeLogins, claudeKeychainService,
  claudeLoginLabels, findClaudeLogins, isLoginError,
} from '../widget/lib/claude-logins.mjs';

const GMAIL = 'a1b2c3d4-0000-4000-8000-000000000001';
const WORK = 'c0ffee00-0000-4000-8000-000000000002';
const NOW = 2_000_000_000;

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'claude-logins-'));
  try { return fn(home); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

function signIn(configPath, id, email, { plan = 'claude_max', usedAt = NOW } = {}) {
  mkdirSync(dirname(configPath), { recursive: true });
  const oauthAccount = { accountUuid: id, organizationType: plan };
  if (email) oauthAccount.emailAddress = email;
  writeFileSync(configPath, JSON.stringify({ oauthAccount }));
  utimesSync(configPath, usedAt, usedAt);
}

test('a profile Keychain item is named after a fingerprint of its folder', () => {
  // Same rule Claude Code uses: the first 8 hex characters of SHA-256(path).
  assert.equal(claudeKeychainService('/Users/someone/.claude-work'), 'Claude Code-credentials-18cc900a');
});

test('each account is listed once, with the Keychain items to try for it', () => {
  withHome((home) => {
    signIn(join(home, '.claude.json'), GMAIL, 'you@gmail.com');
    const personal = join(home, '.claude-multi-direnv', 'personal');
    signIn(join(personal, '.claude.json'), GMAIL, 'you@gmail.com', { usedAt: NOW - 600 });
    const work = join(home, '.claude-work');
    signIn(join(work, '.claude.json'), WORK, 'you@work.example', { usedAt: NOW - 60 });
    // A profile folder nobody signed in to is not a login.
    mkdirSync(join(home, '.claude-multi-direnv', 'mavens'), { recursive: true });

    assert.deepEqual(findClaudeLogins({ home, env: {}, nowSec: NOW }), [
      {
        id: GMAIL,
        plan: 'MAX',
        email: 'you@gmail.com',
        services: ['Claude Code-credentials', claudeKeychainService(personal)],
      },
      { id: WORK, plan: 'MAX', email: 'you@work.example', services: [claudeKeychainService(work)] },
    ]);
  });
});

test('a profile idle for more than a day is not tried, but its account is still listed', () => {
  withHome((home) => {
    signIn(join(home, '.claude.json'), GMAIL, 'you@gmail.com', { usedAt: NOW - 30 * 86400 });
    const personal = join(home, '.claude-multi-direnv', 'personal');
    signIn(join(personal, '.claude.json'), GMAIL, 'you@gmail.com', {
      usedAt: NOW - PROFILE_RECENT_SEC - 1,
    });
    const work = join(home, '.claude-work');
    signIn(join(work, '.claude.json'), WORK, 'you@work.example', { usedAt: NOW - 3 * 86400 });

    const logins = findClaudeLogins({ home, env: {}, nowSec: NOW });
    // The default profile is always tried, however old its config file is.
    assert.deepEqual(logins.map((login) => [login.id, login.services]), [
      [GMAIL, ['Claude Code-credentials']],
      [WORK, []],
    ]);
  });
});

test('logins in profile folders are found without a default login', () => {
  withHome((home) => {
    const work = join(home, '.claude-work');
    signIn(join(work, '.claude.json'), WORK, null, { plan: 'api_console' });
    assert.deepEqual(findClaudeLogins({ home, env: {}, nowSec: NOW }), [
      { id: WORK, plan: null, email: null, services: [claudeKeychainService(work)] },
    ]);
  });
});

test('one login is just Claude; more are named after their email provider', () => {
  assert.deepEqual(claudeLoginLabels(['you@gmail.com']), ['Claude']);
  assert.deepEqual(claudeLoginLabels(['you@gmail.com', 'you@work.example']), ['Gmail', 'Work']);
  // Two on one provider are told apart by the part before the @.
  assert.deepEqual(claudeLoginLabels(['first@gmail.com', 'second@gmail.com']), ['first', 'second']);
  // An account remembered before emails were kept still gets a name.
  assert.deepEqual(claudeLoginLabels(['you@work.example', null]), ['Work', 'Claude']);
});

test('only a login that needs Claude Code opened counts as unreadable', () => {
  assert.equal(isLoginError('claude token expired — re-auth'), true);
  assert.equal(isLoginError('claude: keychain lookup failed'), true);
  assert.equal(isLoginError('claude: login not used recently — re-auth'), true);
  assert.equal(isLoginError('claude usage HTTP 503'), false);
  assert.equal(isLoginError(null), false);
});

const PLAN = (weekly) => [
  { key: 'session', label: 'Session', percent: 5, resets_at: 100 },
  { key: 'weekly', label: 'Weekly', percent: weekly, resets_at: 200 },
];
const NO_PLAN = [
  { key: 'session', label: 'Session', percent: null, resets_at: null },
  { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
];
const fresh = (bars) => ({ ok: true, stale: false, error: null, bars });
const GMAIL_ACCOUNT = { id: GMAIL, plan: 'MAX' };
const WORK_ACCOUNT = { id: WORK, plan: 'MAX' };
const GMAIL_EMAIL = 'you@gmail.com';
const WORK_EMAIL = 'you@work.example';
const memoryOf = (entries) => Object.fromEntries(entries);

test('two subscription logins become two columns, in the order first seen', () => {
  const logins = assembleClaudeLogins({
    primary: { account: WORK_ACCOUNT, email: WORK_EMAIL, block: fresh(PLAN(22)) },
    extras: [{ login: { ...GMAIL_ACCOUNT, email: GMAIL_EMAIL }, block: fresh(PLAN(74)), dormant: false }],
    memory: memoryOf([
      [WORK, { bars: PLAN(22), updated_at: 1000, email: WORK_EMAIL, first_seen: 500 }],
      [GMAIL, { bars: PLAN(74), updated_at: 1000, email: GMAIL_EMAIL, first_seen: 100 }],
    ]),
    nowSec: 1000,
  });
  assert.deepEqual(
    logins.map((login) => [login.label, login.account, login.bars[1].percent, login.unreadable]),
    [['Gmail', 'MAX', 74, false], ['Work', 'MAX', 22, false]],
  );
  assert.equal(logins[0].email, GMAIL_EMAIL);
  assert.equal(logins[0].last_read_at, 1000);
});

test("each login column carries that login's own limit resets", () => {
  const resets = { available: 1, expires_at: 1792684800, title: 'Full reset' };
  const logins = assembleClaudeLogins({
    primary: { account: WORK_ACCOUNT, email: WORK_EMAIL, block: fresh(PLAN(22)) },
    extras: [{
      login: { ...GMAIL_ACCOUNT, email: GMAIL_EMAIL }, block: { ...fresh(PLAN(74)), resets }, dormant: false,
    }],
    memory: memoryOf([
      [WORK, { bars: PLAN(22), updated_at: 1000, email: WORK_EMAIL, first_seen: 500 }],
      [GMAIL, { bars: PLAN(74), updated_at: 1000, email: GMAIL_EMAIL, first_seen: 100 }],
    ]),
    nowSec: 1000,
  });
  assert.deepEqual(logins.map((login) => [login.label, login.resets ?? null]), [
    ['Gmail', resets], ['Work', null],
  ]);
});

test('one login, or an unknown signed-in account, keeps the single Claude card', () => {
  assert.equal(assembleClaudeLogins({
    primary: { account: GMAIL_ACCOUNT, email: GMAIL_EMAIL, block: fresh(PLAN(74)) },
    extras: [], memory: {}, nowSec: 1000,
  }), null);
  assert.equal(assembleClaudeLogins({
    primary: { account: null, email: null, block: fresh(PLAN(74)) },
    extras: [{ login: { ...WORK_ACCOUNT, email: WORK_EMAIL }, block: fresh(PLAN(22)), dormant: false }],
    memory: {}, nowSec: 1000,
  }), null);
});

test('an expired login shows its last reading flagged unreadable; a brief failure does not', () => {
  const run = (error) => assembleClaudeLogins({
    primary: { account: GMAIL_ACCOUNT, email: GMAIL_EMAIL, block: fresh(PLAN(74)) },
    extras: [{
      login: { ...WORK_ACCOUNT, email: WORK_EMAIL },
      block: { ok: true, stale: true, error, bars: PLAN(22) },
      dormant: false,
    }],
    memory: memoryOf([[WORK, { bars: PLAN(22), updated_at: 900 }]]),
    nowSec: 1000,
  }).find((login) => login.label === 'Work');
  const expired = run('claude token expired — re-auth');
  assert.equal(expired.unreadable, true);
  assert.equal(expired.last_read_at, 900);
  assert.equal(run('claude usage request failed').unreadable, false);
});

test('an account signed out on this Mac stays for 7 days after its last reading', () => {
  const run = (nowSec) => assembleClaudeLogins({
    primary: { account: GMAIL_ACCOUNT, email: GMAIL_EMAIL, block: fresh(PLAN(74)) },
    extras: [],
    memory: memoryOf([
      [GMAIL, { bars: PLAN(74), updated_at: nowSec, email: GMAIL_EMAIL, first_seen: 100 }],
      [WORK, { bars: PLAN(22), updated_at: 1000, email: WORK_EMAIL, first_seen: 500 }],
    ]),
    nowSec,
  });
  const kept = run(1000 + ABSENT_LOGIN_KEEP_SEC);
  assert.deepEqual(kept.map((login) => [login.label, login.unreadable]), [['Gmail', false], ['Work', true]]);
  assert.equal(isLoginError(kept[1].error), true);
  assert.equal(run(1000 + ABSENT_LOGIN_KEEP_SEC + 1), null);
});

test('API-billed, lapsed, and never-read accounts get no column', () => {
  const extras = [
    { login: { ...GMAIL_ACCOUNT, email: GMAIL_EMAIL }, block: fresh(PLAN(74)), dormant: false },
    { login: { ...WORK_ACCOUNT, email: WORK_EMAIL }, block: fresh(PLAN(22)), dormant: false },
  ];
  const onApi = assembleClaudeLogins({
    primary: { account: { id: 'account-api', plan: null }, email: 'me@company.com', block: fresh(NO_PLAN) },
    extras,
    memory: memoryOf([['account-api', { bars: NO_PLAN, updated_at: 1000 }]]),
    nowSec: 1000,
  });
  assert.deepEqual(onApi.map((login) => login.label), ['Gmail', 'Work']);

  const lapsed = assembleClaudeLogins({
    primary: { account: GMAIL_ACCOUNT, email: GMAIL_EMAIL, block: fresh(PLAN(74)) },
    extras: [{ ...extras[1], dormant: true }],
    memory: {},
    nowSec: 1000,
  });
  assert.equal(lapsed, null);

  const neverRead = assembleClaudeLogins({
    primary: { account: GMAIL_ACCOUNT, email: GMAIL_EMAIL, block: fresh(PLAN(74)) },
    extras: [{ ...extras[1], block: { ok: false, stale: false, error: 'claude usage HTTP 503', bars: [] } }],
    memory: {},
    nowSec: 1000,
  });
  assert.equal(neverRead, null);
});

test("a newly signed-in account never shows the previous account's bars", () => {
  // Straight after /login to Work, before Work is read, the main block still
  // holds Gmail's bars flagged stale.
  const logins = assembleClaudeLogins({
    primary: {
      account: WORK_ACCOUNT, email: WORK_EMAIL, block: { ok: true, stale: true, error: null, bars: PLAN(74) },
    },
    extras: [],
    memory: memoryOf([[GMAIL, { bars: PLAN(74), updated_at: 1000, email: GMAIL_EMAIL }]]),
    nowSec: 1200,
  });
  assert.deepEqual(logins.map((login) => login.label), ['Gmail', 'Work']);
  assert.deepEqual(logins[1].bars, []);
  assert.equal(logins[1].ok, false);

  // The same moment on an API-billed account gives it no column: the Max
  // account switched away from keeps the Claude column, faded.
  const onApi = assembleClaudeLogins({
    primary: {
      account: { id: 'account-api', plan: null },
      email: 'me@company.com',
      block: { ok: true, stale: true, error: null, bars: PLAN(74) },
    },
    extras: [],
    memory: memoryOf([[GMAIL, { bars: PLAN(74), updated_at: 1000, email: GMAIL_EMAIL }]]),
    nowSec: 1200,
  });
  assert.deepEqual(onApi.map((login) => [login.label, login.email, login.unreadable]), [
    ['Claude', GMAIL_EMAIL, true],
  ]);
});

test('with an API-billed account signed in, a lone subscription elsewhere still gets the column', () => {
  const logins = assembleClaudeLogins({
    primary: { account: { id: 'account-api', plan: null }, email: 'me@company.com', block: fresh(NO_PLAN) },
    extras: [{ login: { ...GMAIL_ACCOUNT, email: GMAIL_EMAIL }, block: fresh(PLAN(74)), dormant: false }],
    memory: memoryOf([['account-api', { bars: NO_PLAN, updated_at: 1000 }]]),
    nowSec: 1000,
  });
  assert.deepEqual(
    logins.map((login) => [login.label, login.email, login.bars[1].percent]),
    [['Claude', GMAIL_EMAIL, 74]],
  );
});
