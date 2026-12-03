import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  ClaudeUsageError, DEFAULT_CLAUDE_SERVICE, claudeCodeUserAgent, describeClaudeFailure, fetchClaude,
  fetchClaudeForLogin, getClaudeToken, parseCredentialBlob, readClaudeToken,
} from '../widget/lib/claude.mjs';

const TOKEN = { accessToken: 'AT', expiresAt: Date.now() + 60_000 };

function plainDescriptor(value) {
  return value === null ? null : Object.fromEntries(Object.entries(value));
}

function hostileFailureProxy(accessToken, trapCounts) {
  const target = Object.create(null);
  Object.defineProperty(target, 'toString', {
    value() {
      trapCounts.toString += 1;
      throw new Error(`toString leaked ${accessToken}`);
    },
  });
  return new Proxy(target, {
    get() {
      trapCounts.get += 1;
      throw new Error(`get leaked ${accessToken}`);
    },
    getOwnPropertyDescriptor() {
      trapCounts.getOwnPropertyDescriptor += 1;
      throw new Error(`descriptor leaked ${accessToken}`);
    },
    getPrototypeOf() {
      trapCounts.getPrototypeOf += 1;
      throw new Error(`prototype leaked ${accessToken}`);
    },
  });
}

function guardDefaultSecurityRunner(callback) {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = () => {
    throw new Error('default security runner must not be called by this test');
  };
  syncBuiltinESMExports();
  try { return callback(); } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

test('parseCredentialBlob extracts the oauth fields', () => {
  const blob = JSON.stringify({
    claudeAiOauth: { accessToken: 'AT', refreshToken: 'RT', expiresAt: 1783430000000, scopes: ['user:profile'] },
  });
  assert.deepEqual(parseCredentialBlob(blob), {
    accessToken: 'AT', refreshToken: 'RT', expiresAt: 1783430000000, scopes: ['user:profile'],
  });
});

test('getClaudeToken bounds the injected security process', () => {
  guardDefaultSecurityRunner(() => {
    let invocation = null;
    const token = getClaudeToken({
      execFileSyncImpl(command, args, options) {
        invocation = { command, args, options };
        return JSON.stringify({
          claudeAiOauth: {
            accessToken: 'AT', refreshToken: 'RT', expiresAt: 1783430000000,
          },
        });
      },
    });

    assert.deepEqual(token, {
      accessToken: 'AT', refreshToken: 'RT', expiresAt: 1783430000000, scopes: [],
    });
    assert.deepEqual(invocation, {
      command: 'security',
      args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      options: {
        encoding: 'utf8',
        timeout: 3_000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024,
      },
    });
  });
});

test('getClaudeToken reports injected security failures generically', () => {
  guardDefaultSecurityRunner(() => {
    const timeoutError = Object.assign(new Error('spawnSync security ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      signal: 'SIGKILL',
    });
    let failure;
    try { getClaudeToken({ execFileSyncImpl: () => { throw timeoutError; } }); }
    catch (error) { failure = error; }
    assert.equal(failure.message, 'claude: keychain lookup failed');
    assert.deepEqual(plainDescriptor(describeClaudeFailure(failure)), {
      error: 'claude: keychain lookup failed',
    });
  });
});

test('getClaudeToken never reflects on an arbitrary thrown object', () => {
  guardDefaultSecurityRunner(() => {
    const accessToken = 'oauth-keychain-proxy-secret-731';
    const trapCounts = {
      get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
    };
    const hostileFailure = hostileFailureProxy(accessToken, trapCounts);

    assert.throws(
      () => getClaudeToken({ execFileSyncImpl: () => { throw hostileFailure; } }),
      (error) => {
        assert.equal(error.message, 'claude: keychain lookup failed');
        assert.equal(String(error).includes(accessToken), false);
        return true;
      },
    );
    assert.deepEqual(trapCounts, {
      get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
    });
  });
});

test('fetchClaude exposes safe 429 retry metadata', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    type: 'error',
    error: { type: 'rate_limit_error', message: 'Slow down' },
    request_id: 'body-request-id',
  }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '420', 'request-id': 'req_header' },
  });

  await assert.rejects(
    fetchClaude({ token: TOKEN, fetchImpl }),
    (error) => {
      assert.ok(error instanceof ClaudeUsageError);
      assert.equal(error.message, 'Claude usage is rate limited');
      assert.equal(error.status, 429);
      assert.equal(error.errorType, 'rate_limit_error');
      assert.equal(error.retryAfterSec, 420);
      assert.equal(error.requestId, 'req_header');
      assert.equal(String(error).includes('AT'), false);
      return true;
    },
  );
});

test('trusted Claude failure descriptors are bounded immutable flat copies', () => {
  const error = new ClaudeUsageError(429, {
    errorType: 'rate_limit_error',
    providerMessage: 'Slow down',
    retryAfterSec: 30,
    requestId: `req_${'x'.repeat(300)}`,
  });
  const first = describeClaudeFailure(error);
  const second = describeClaudeFailure(error);

  assert.deepEqual(plainDescriptor(first), {
    error: 'Claude usage is rate limited',
    error_status: 429,
    retry_after_sec: 30,
    request_id: `req_${'x'.repeat(236)}`,
  });
  assert.equal(Object.getPrototypeOf(first), null);
  assert.equal(Object.isFrozen(first), true);
  assert.notEqual(first, second);
  assert.deepEqual(second, first);
  assert.equal(Object.values(first).every((value) => (
    typeof value !== 'string' || value.length <= 240
  )), true);
  assert.throws(() => { first.error = 'mutated'; }, TypeError);

  error.status = 500;
  error.retryAfterSec = 999;
  error.requestId = 'mutated';
  assert.deepEqual(describeClaudeFailure(error), first);
  assert.equal(describeClaudeFailure(new Error('untrusted')), null);
});

test('trusted Claude descriptors ignore polluted Object.prototype fields', async () => {
  let failure;
  await assert.rejects(fetchClaude({ token: {} }), (error) => {
    failure = error;
    return true;
  });
  const keys = ['error_status', 'retry_after_sec', 'request_id'];
  const previous = new Map(keys.map((key) => [
    key, Object.getOwnPropertyDescriptor(Object.prototype, key),
  ]));
  const accessToken = 'oauth-prototype-descriptor-secret-537';
  let getterReads = 0;
  Object.defineProperties(Object.prototype, {
    error_status: { configurable: true, value: 429 },
    retry_after_sec: { configurable: true, value: 600 },
    request_id: {
      configurable: true,
      get() { getterReads += 1; return `req_${accessToken}`; },
    },
  });
  try {
    const descriptor = describeClaudeFailure(failure);

    assert.equal(getterReads, 0);
    assert.equal(Object.getPrototypeOf(descriptor), null);
    assert.deepEqual(Object.entries(descriptor), [
      ['error', 'claude: no access token in keychain'],
    ]);
    assert.equal(Object.hasOwn(descriptor, 'error_status'), false);
    assert.equal(Object.hasOwn(descriptor, 'retry_after_sec'), false);
    assert.equal(Object.hasOwn(descriptor, 'request_id'), false);
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
      else delete Object.prototype[key];
    }
  }
});

test('fetchClaude registers local credential failures without provider work', async () => {
  const cases = [
    [{}, 'claude: no access token in keychain'],
    [{ accessToken: 42 }, 'claude: invalid access token'],
    [{ accessToken: 'AT', expiresAt: Date.now() - 1 }, 'claude token expired — re-auth'],
  ];

  for (const [token, expected] of cases) {
    let fetchCalls = 0;
    await assert.rejects(fetchClaude({
      token,
      fetchImpl: async () => { fetchCalls += 1; return new Response('{}'); },
    }), (error) => {
      assert.deepEqual(plainDescriptor(describeClaudeFailure(error)), { error: expected });
      return true;
    });
    assert.equal(fetchCalls, 0);
  }
});

test('fetchClaude treats invalid retry metadata and non-JSON bodies as absent', async () => {
  const fetchImpl = async () => new Response('<html>limited</html>', {
    status: 429,
    headers: { 'retry-after': '-1' },
  });

  await assert.rejects(fetchClaude({ token: TOKEN, fetchImpl }), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.errorType, null);
    assert.equal(error.retryAfterSec, null);
    assert.equal(error.requestId, null);
    assert.equal(error.message, 'Claude usage is rate limited');
    return true;
  });
});

test('fetchClaude preserves concise metadata for non-429 HTTP errors', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    error: { type: 'permission_error', message: 'Not allowed' },
  }), { status: 403, headers: { 'request-id': 'req_denied' } });

  await assert.rejects(fetchClaude({ token: TOKEN, fetchImpl }), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.errorType, 'permission_error');
    assert.equal(error.retryAfterSec, null);
    assert.equal(error.requestId, 'req_denied');
    assert.equal(error.message, 'claude usage HTTP 403: Not allowed');
    return true;
  });
});

test('fetchClaude redacts the OAuth token from every response diagnostic', async () => {
  const accessToken = 'oauth-token-secret-123';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    error: {
      type: `permission_${accessToken}_error`,
      message: `Denied ${accessToken}; safe reason remains`,
    },
    request_id: `body_${accessToken}`,
  }), {
    status: 403,
    headers: { 'request-id': `req_${accessToken}_safe` },
  });

  await assert.rejects(fetchClaude({ token, fetchImpl }), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.errorType.includes(accessToken), false);
    assert.equal(error.requestId.includes(accessToken), false);
    assert.equal(error.message.includes(accessToken), false);
    assert.match(error.errorType, /^permission_.*_error$/);
    assert.match(error.requestId, /^req_.*_safe$/);
    assert.match(error.message, /^claude usage HTTP 403: Denied .*; safe reason remains$/);
    assert.equal(String(error).includes(accessToken), false);
    return true;
  });
});

test('fetchClaude redacts a body-only request ID that echoes the OAuth token', async () => {
  const accessToken = 'oauth-body-request-secret-789';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    error: { type: 'permission_error', message: 'Safe provider message' },
    request_id: `body_${accessToken}_safe`,
  }), { status: 403 });

  await assert.rejects(fetchClaude({ token, fetchImpl }), (error) => {
    const ownProperties = Object.fromEntries(
      Object.getOwnPropertyNames(error).map((name) => [name, error[name]]),
    );
    assert.equal(error.requestId, 'body__safe');
    assert.equal(error.errorType, 'permission_error');
    assert.equal(error.message, 'claude usage HTTP 403: Safe provider message');
    assert.equal(String(error).includes(accessToken), false);
    assert.equal(JSON.stringify(ownProperties).includes(accessToken), false);
    return true;
  });
});

test('fetchClaude redacts and bounds every string in normalized success bars', async () => {
  const accessToken = 'oauth-success-secret-321';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const reflectedLabel = `${'x'.repeat(238)}${accessToken}SAFE${'y'.repeat(1_000_000)}`;
  const fetchImpl = async () => new Response(JSON.stringify({
    limits: [
      { kind: 'session', group: 'session', percent: 10 },
      { kind: 'weekly_all', group: 'weekly', percent: 20 },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 30,
        scope: { model: { display_name: reflectedLabel } },
      },
    ],
  }));

  const bars = await fetchClaude({ token, fetchImpl });
  const stringValues = bars.flatMap((bar) => Object.values(bar))
    .filter((value) => typeof value === 'string');

  assert.deepEqual(bars.slice(0, 2).map(({ key, label }) => ({ key, label })), [
    { key: 'session', label: 'Session' },
    { key: 'weekly', label: 'Weekly' },
  ]);
  assert.equal(bars[2].label, `${'x'.repeat(238)}SA`);
  assert.equal(bars[2].label.length, 240);
  assert.equal(stringValues.every((value) => !value.includes(accessToken)), true);
  assert.equal(stringValues.every((value) => value.length <= 240), true);
});

test('fetchClaude rejects object-valued success labels and returns flat bars', async () => {
  const accessToken = 'oauth-object-label-secret-824';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const fetchImpl = async () => new Response(JSON.stringify({
    limits: [
      { kind: 'session', group: 'session', percent: 'not-a-number' },
      { kind: 'weekly_all', group: 'weekly', percent: 20 },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 30,
        scope: { model: { display_name: { nested: accessToken } } },
      },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 40,
        scope: { model: { display_name: accessToken } },
      },
    ],
  }));

  const bars = await fetchClaude({ token, fetchImpl });

  // An unusable percent is reported as null ("no plan figure"), never coerced to
  // 0, which would read as a real "this account is idle" measurement.
  assert.deepEqual(bars, [
    { key: 'session', label: 'Session', percent: null, resets_at: null },
    { key: 'weekly', label: 'Weekly', percent: 20, resets_at: null },
    { key: 'top', label: 'Usage', percent: 40, resets_at: null },
  ]);
  assert.equal(JSON.stringify(bars).includes(accessToken), false);
  for (const bar of bars) {
    assert.deepEqual(Object.keys(bar), ['key', 'label', 'percent', 'resets_at']);
    assert.equal(typeof bar.key, 'string');
    assert.equal(typeof bar.label, 'string');
    assert.equal(bar.percent === null || Number.isFinite(bar.percent), true);
    assert.equal(bar.resets_at === null || Number.isFinite(bar.resets_at), true);
  }
});

test('fetchClaude rejects overlong OAuth credentials before provider work', async () => {
  const accessToken = 's'.repeat(100_000);
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  let fetchCalls = 0;

  await assert.rejects(fetchClaude({
    token,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ limits: [] }));
    },
  }), (error) => {
    assert.equal(error.message, 'claude: invalid access token');
    assert.equal(error.message.includes(accessToken), false);
    return true;
  });
  assert.equal(fetchCalls, 0);
});

test('fetchClaude redacts token-bearing fetch and success-parse failures', async () => {
  const accessToken = 'oauth-thrown-secret-654';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const cases = [
    async () => { throw `fetch failed ${accessToken}; safe fetch context`; },
    async () => ({
      ok: true,
      json: async () => { throw `parse failed ${accessToken}; safe parse context`; },
    }),
  ];

  for (const fetchImpl of cases) {
    await assert.rejects(fetchClaude({ token, fetchImpl }), (error) => {
      const ownProperties = Object.fromEntries(
        Object.getOwnPropertyNames(error).map((name) => [name, error[name]]),
      );
      assert.equal(error instanceof ClaudeUsageError, false);
      assert.equal(error.message.includes(accessToken), false);
      assert.equal(JSON.stringify(ownProperties).includes(accessToken), false);
      assert.match(error.message, /safe (?:fetch|parse) context$/);
      assert.deepEqual(plainDescriptor(describeClaudeFailure(error)), { error: error.message });
      return true;
    });
  }
});

test('fetchClaude degrades token-bearing native Error failures to a generic message', async () => {
  const accessToken = 'oauth-native-error-secret-642';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const cases = [
    async () => {
      throw new Error(`fetch failed ${accessToken}`, { cause: { nested: accessToken } });
    },
    async () => ({
      ok: true,
      json: async () => {
        throw new Error(`parse failed ${accessToken}`, { cause: { nested: accessToken } });
      },
    }),
  ];

  for (const fetchImpl of cases) {
    await assert.rejects(fetchClaude({ token, fetchImpl }), (error) => {
      const ownProperties = Object.fromEntries(
        Object.getOwnPropertyNames(error).map((name) => [name, error[name]]),
      );
      assert.equal(error.message, 'claude usage request failed');
      assert.equal(String(error).includes(accessToken), false);
      assert.equal(JSON.stringify(ownProperties).includes(accessToken), false);
      return true;
    });
  }
});

test('fetchClaude bounds a large boundary-straddling failure before redaction', async () => {
  const accessToken = 'oauth-large-error-secret-147';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  const message = `${'e'.repeat(238)}${accessToken}SAFE${'z'.repeat(1_000_000)}`;

  await assert.rejects(fetchClaude({
    token,
    fetchImpl: async () => { throw message; },
  }), (error) => {
    assert.equal(error.message, `${'e'.repeat(238)}SA`);
    assert.equal(error.message.length, 240);
    assert.equal(error.message.includes(accessToken), false);
    return true;
  });
});

test('fetchClaude never invokes a hostile failure message getter', async () => {
  const accessToken = 'oauth-getter-secret-258';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };
  let getterReads = 0;
  const hostileFailure = {};
  Object.defineProperty(hostileFailure, 'message', {
    get() {
      getterReads += 1;
      if (getterReads === 1) return 'apparently safe';
      throw new Error(`getter leaked ${accessToken}`);
    },
  });

  await assert.rejects(fetchClaude({
    token,
    fetchImpl: async () => { throw hostileFailure; },
  }), (error) => {
    const ownProperties = Object.fromEntries(
      Object.getOwnPropertyNames(error).map((name) => [name, error[name]]),
    );
    assert.equal(error.message, 'claude usage request failed');
    assert.equal(JSON.stringify(ownProperties).includes(accessToken), false);
    return true;
  });
  assert.equal(getterReads, 0);
});

test('fetchClaude never reflects on Proxy failures from fetch or success parsing', async () => {
  const accessToken = 'oauth-proxy-secret-913';
  const token = { accessToken, expiresAt: Date.now() + 60_000 };

  for (const stage of ['fetch', 'parse']) {
    const trapCounts = {
      get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
    };
    const hostileFailure = hostileFailureProxy(accessToken, trapCounts);
    const fetchImpl = stage === 'fetch'
      ? async () => { throw hostileFailure; }
      : async () => ({
        ok: true,
        json: async () => { throw hostileFailure; },
      });

    await assert.rejects(fetchClaude({ token, fetchImpl }), (error) => {
      const ownProperties = Object.fromEntries(
        Object.getOwnPropertyNames(error).map((name) => [name, error[name]]),
      );
      assert.equal(error.message, 'claude usage request failed');
      assert.equal(JSON.stringify(ownProperties).includes(accessToken), false);
      return true;
    });
    assert.deepEqual(trapCounts, {
      get: 0, getOwnPropertyDescriptor: 0, getPrototypeOf: 0, toString: 0,
    });
  }
});

test('fetchClaude cancels a non-BYOB error stream before pulling one oversized chunk', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({
    error: { type: 'oversized_error', message: 'x'.repeat(100_000) },
    request_id: 'body-request-id',
  }));
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetchImpl = async () => new Response(body, {
    status: 503,
    headers: { 'retry-after': '120', 'request-id': 'req_header' },
  });

  await assert.rejects(fetchClaude({ token: TOKEN, fetchImpl }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.errorType, null);
    assert.equal(error.retryAfterSec, 120);
    assert.equal(error.requestId, 'req_header');
    assert.equal(error.message, 'claude usage HTTP 503');
    assert.equal(cancelled, true);
    assert.equal(pulls, 0);
    return true;
  });
});

test('fetchClaude attaches extra usage beside the bars', async () => {
  const bars = await fetchClaude({
    token: TOKEN,
    fetchImpl: async () => new Response(JSON.stringify({
      limits: [{ kind: 'weekly_all', group: 'weekly', percent: 12 }],
      extra_usage: { used_credits: 640, monthly_limit: 5000 },
    })),
  });
  assert.equal(bars[1].percent, 12);
  assert.deepEqual(bars.extra_usage, { used_credits: 640, monthly_limit: 5000 });
  assert.equal(JSON.stringify(bars).includes('640'), false);
});

test('fetchClaude asks for limit resets as the installed Claude Code', async () => {
  let request = null;
  await fetchClaude({
    token: TOKEN,
    userAgent: 'claude-cli/2.1.286 (external, cli)',
    fetchImpl: async (url, init) => {
      request = { url, headers: init.headers };
      return new Response('{}');
    },
  });
  // skip_spend=1, which Claude Code adds, would also blank extra_usage.
  assert.equal(request.url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
  assert.equal(request.headers['User-Agent'], 'claude-cli/2.1.286 (external, cli)');
  assert.equal(request.headers.Authorization, 'Bearer AT');
});

test('fetchClaude attaches limit resets beside the bars', async () => {
  const bars = await fetchClaude({
    token: TOKEN,
    userAgent: 'claude-cli/2.1.286 (external, cli)',
    fetchImpl: async () => new Response(JSON.stringify({
      limits: [{ kind: 'weekly_all', group: 'weekly', percent: 82 }],
      cedar_ember: {
        eligible: true,
        grants: [{
          id: 'opus55-launch-promax-20260921',
          resets_left: 1,
          ends_at: '2026-10-22T16:00:00+00:00',
          clears: ['five_hour', 'seven_day'],
        }],
      },
    })),
  });
  assert.deepEqual(bars.resets, {
    available: 1,
    expires_at: 1792684800,
    title: 'Full reset',
    credits: [{ expires_at: 1792684800, title: 'Full reset' }],
  });
  assert.equal(JSON.stringify(bars).includes('1792684800'), false);
});

test('fetchClaude reports no resets when the server explicitly says the account is ineligible', async () => {
  const bars = await fetchClaude({
    token: TOKEN,
    fetchImpl: async () => new Response(JSON.stringify({
      cedar_ember: { eligible: false, ineligible_reason: 'cli_version', grants: [] },
    })),
  });
  assert.equal(bars.resets, null);
});

test('fetchClaude leaves reset data absent when the server omits the optional block', async () => {
  const bars = await fetchClaude({
    token: TOKEN,
    fetchImpl: async () => new Response('{}'),
  });
  assert.equal(Object.hasOwn(bars, 'resets'), false);
});

const versionLink = (target) => (path) => {
  assert.equal(path, '/Users/me/.local/bin/claude');
  if (target instanceof Error) throw target;
  return target;
};
const FALLBACK_AGENT = /^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/;

test('claudeCodeUserAgent names the version the claude command points at', () => {
  assert.equal(
    claudeCodeUserAgent({ home: '/Users/me', readlinkImpl: versionLink('/Users/me/.local/share/claude/versions/2.1.286') }),
    'claude-cli/2.1.286 (external, cli)',
  );
  assert.equal(
    claudeCodeUserAgent({ home: '/Users/me', readlinkImpl: versionLink('../share/claude/versions/2.2.0') }),
    'claude-cli/2.2.0 (external, cli)',
  );
});

test('claudeCodeUserAgent falls back to a known version when it cannot tell', () => {
  for (const target of [
    Object.assign(new Error('missing'), { code: 'ENOENT' }),
    '/opt/homebrew/bin/claude-code',
    '/Users/me/.local/share/claude/versions/2.1.286\r\nX-Injected: 1',
    '/Users/me/.local/share/claude/versions/2.1.286-beta',
  ]) {
    const agent = claudeCodeUserAgent({ home: '/Users/me', readlinkImpl: versionLink(target) });
    assert.match(agent, FALLBACK_AGENT, String(target));
  }
});

test('fetchClaude cancels a non-BYOB small view backed by an oversized buffer', async () => {
  const json = new TextEncoder().encode(JSON.stringify({
    error: { type: 'backing_buffer_error', message: 'Must stay private' },
    request_id: 'body-request-id',
  }));
  const backing = new ArrayBuffer(1_000_000);
  const smallView = new Uint8Array(backing, 0, json.byteLength);
  smallView.set(json);
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(smallView);
      controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetchImpl = async () => new Response(body, {
    status: 503,
    headers: { 'retry-after': '120', 'request-id': 'req_header' },
  });

  await assert.rejects(fetchClaude({ token: TOKEN, fetchImpl }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.errorType, null);
    assert.equal(error.retryAfterSec, 120);
    assert.equal(error.requestId, 'req_header');
    assert.equal(error.message, 'claude usage HTTP 503');
    assert.equal(cancelled, true);
    assert.equal(pulls, 0);
    return true;
  });
});

// A fake Keychain: each item is a login, anything else is "not found".
function keychain(items, failures = {}) {
  const asked = [];
  const execFileSyncImpl = (_command, args) => {
    const service = args[2];
    asked.push(service);
    if (Object.hasOwn(failures, service)) throw failures[service];
    if (!Object.hasOwn(items, service)) throw new Error('The specified item could not be found');
    return JSON.stringify({ claudeAiOauth: items[service] });
  };
  return { asked, execFileSyncImpl };
}

function failureText(run) {
  try { run(); } catch (error) { return describeClaudeFailure(error)?.error ?? 'unregistered'; }
  return 'no failure';
}

test('getClaudeToken reads the named Keychain item, the default one otherwise', () => {
  guardDefaultSecurityRunner(() => {
    const { asked, execFileSyncImpl } = keychain({
      [DEFAULT_CLAUDE_SERVICE]: { accessToken: 'MAIN' },
      'Claude Code-credentials-18cc900a': { accessToken: 'WORK' },
    });
    assert.equal(getClaudeToken({ execFileSyncImpl }).accessToken, 'MAIN');
    assert.equal(
      getClaudeToken({ execFileSyncImpl, service: 'Claude Code-credentials-18cc900a' }).accessToken,
      'WORK',
    );
    assert.deepEqual(asked, [DEFAULT_CLAUDE_SERVICE, 'Claude Code-credentials-18cc900a']);
  });
});

test('readClaudeToken uses the first login that has not expired and stops there', () => {
  guardDefaultSecurityRunner(() => {
    const { asked, execFileSyncImpl } = keychain({
      a: { accessToken: 'OLD', expiresAt: 1_000 },
      b: { accessToken: 'NEW', expiresAt: 9_000 },
      c: { accessToken: 'NEVER', expiresAt: 9_000 },
    });
    const token = readClaudeToken(['a', 'missing', 'b', 'c'], { execFileSyncImpl, nowMs: 5_000 });
    assert.equal(token.accessToken, 'NEW');
    assert.deepEqual(asked, ['a', 'missing', 'b']);
  });
});

test('a timed-out Keychain lookup is skipped and the next login is tried', () => {
  guardDefaultSecurityRunner(() => {
    const timedOut = Object.assign(new Error('spawnSync security ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const { execFileSyncImpl } = keychain(
      { b: { accessToken: 'NEXT', expiresAt: 9_000 } },
      { a: timedOut },
    );
    assert.equal(readClaudeToken(['a', 'b'], { execFileSyncImpl, nowMs: 5_000 }).accessToken, 'NEXT');
  });
});

test('readClaudeToken says why no login could be used', () => {
  guardDefaultSecurityRunner(() => {
    const { execFileSyncImpl } = keychain({ a: { accessToken: 'OLD', expiresAt: 1_000 } });
    const options = { execFileSyncImpl, nowMs: 5_000 };
    assert.equal(failureText(() => readClaudeToken(['a'], options)), 'claude token expired — re-auth');
    assert.equal(failureText(() => readClaudeToken(['missing'], options)), 'claude: keychain lookup failed');
    assert.equal(
      failureText(() => readClaudeToken([], options)),
      'claude: login not used recently — re-auth',
    );
  });
});

test('fetchClaudeForLogin asks Anthropic with the token of that login', async () => {
  let authorization = null;
  const { execFileSyncImpl } = keychain({
    second: { accessToken: 'SECOND', expiresAt: Date.now() + 60_000 },
  });
  const fetchImpl = async (_url, init) => {
    authorization = init.headers.Authorization;
    return new Response(JSON.stringify({
      five_hour: { utilization: 12, resets_at: null },
      seven_day: { utilization: 34, resets_at: null },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const bars = await fetchClaudeForLogin(
    { id: 'account-work', services: ['first', 'second'] },
    { execFileSyncImpl, fetchImpl },
  );
  assert.equal(authorization, 'Bearer SECOND');
  assert.deepEqual(bars.map((bar) => bar.percent), [12, 34]);
});
