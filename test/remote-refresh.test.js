import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimRemoteProviders,
  dueRemoteProviders,
  normalizeRemoteRefresh,
  remoteClaimCurrent,
  remoteRefreshDue,
  releaseRefreshLock,
  settleRemoteProvider,
  tryAcquireRefreshLock,
} from '../widget/lib/remote-refresh.mjs';

const remoteRefreshModuleUrl = new URL(
  '../widget/lib/remote-refresh.mjs', import.meta.url,
).href;

function claimIds(...ids) {
  let index = 0;
  return () => ids[index++];
}

function settleCurrentClaim(refresh, provider, result, nowSec) {
  const claim = refresh[provider];
  return settleRemoteProvider(
    refresh,
    provider,
    claim.attempted_at,
    claim.claim_id,
    result,
    nowSec,
  );
}

const contenderScript = String.raw`
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const [moduleUrl, lockPath, nowText, staleText, coordinationDir, indexText, barrierText]
  = process.argv.slice(1);
const index = Number(indexText);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const originalOpenSync = fs.openSync;
const originalLinkSync = fs.linkSync;
const originalWriteFileSync = fs.writeFileSync;
let reachedBarrier = false;

function waitForFile(path) {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + path);
    Atomics.wait(sleeper, 0, 0, 10);
  }
}

function acquisitionBarrier() {
  if (barrierText !== 'true' || reachedBarrier) return;
  reachedBarrier = true;
  originalWriteFileSync(join(coordinationDir, 'ready-' + index), '');
  waitForFile(join(coordinationDir, 'go'));
}

fs.openSync = function openAtBarrier(target, flags, ...args) {
  if (flags === 'wx') acquisitionBarrier();
  return originalOpenSync(target, flags, ...args);
};
fs.linkSync = function linkAtBarrier(...args) {
  acquisitionBarrier();
  return originalLinkSync(...args);
};
syncBuiltinESMExports();

originalWriteFileSync(join(coordinationDir, 'started-' + index), '');
waitForFile(join(coordinationDir, 'start'));
const { tryAcquireRefreshLock } = await import(moduleUrl);
const handle = tryAcquireRefreshLock(lockPath, Number(nowText), Number(staleText));
process.stdout.write(handle ? 'won' : 'lost');
`;

async function waitFor(condition, description, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function startContender(path, nowSec, staleAfterSec, coordinationDir, index, barrier) {
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', contenderScript, remoteRefreshModuleUrl,
    path, String(nowSec), String(staleAfterSec), coordinationDir, String(index), String(barrier),
  ]);
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`contender ${index} exited ${code}: ${stderr}`));
      else resolve(stdout === 'won');
    });
  });
}

async function runContenders(path, nowValues, staleAfterSec, barrier = false) {
  const coordinationDir = `${path}.coord-${Date.now()}`;
  mkdirSync(coordinationDir, { recursive: true });
  const contenders = nowValues.map((nowSec, index) => startContender(
    path, nowSec, staleAfterSec, coordinationDir, index, barrier,
  ));
  await waitFor(
    () => readdirSync(coordinationDir).filter((entry) => entry.startsWith('started-')).length
      === contenders.length,
    `${contenders.length} contenders to reach the start barrier`,
  );
  writeFileSync(join(coordinationDir, 'start'), '');
  if (barrier) {
    await waitFor(
      () => readdirSync(coordinationDir).filter((entry) => entry.startsWith('ready-')).length
        === contenders.length,
      `${contenders.length} contenders to reach the acquisition barrier`,
    );
    writeFileSync(join(coordinationDir, 'go'), '');
  }
  return Promise.all(contenders);
}

test('remote refresh is due only after the two-minute attempt TTL', () => {
  assert.equal(remoteRefreshDue(null, 1000), true);
  assert.equal(remoteRefreshDue({ attempted_at: 900 }, 1000), false);
  assert.equal(remoteRefreshDue({ attempted_at: 880 }, 1000), true);
});

test('top-level legacy-only attempt migrates to independent two-minute throttles', () => {
  assert.deepEqual(normalizeRemoteRefresh({ attempted_at: 1000, retained: true }), {
    retained: true,
    claude: {
      attempted_at: 1000, next_attempt_at: 1120, settled_at: null,
      claim_id: null, settled_claim_id: null, consecutive_rate_limits: 0,
    },
    codex: {
      attempted_at: 1000, next_attempt_at: 1120, settled_at: null,
      claim_id: null, settled_claim_id: null,
    },
  });
  assert.deepEqual(dueRemoteProviders({ attempted_at: 1000 }, 1119), []);
  assert.deepEqual(dueRemoteProviders({ attempted_at: 1000 }, 1120), ['claude', 'codex']);
});

test('invalid provider attempt cannot retain a maximum future next attempt', () => {
  const refresh = {
    attempted_at: 900,
    claude: {
      attempted_at: 'invalid',
      next_attempt_at: Number.MAX_SAFE_INTEGER,
      claim_id: 'claude-malformed',
      settled_claim_id: 'claude-previous',
      retained: true,
    },
  };
  const normalized = normalizeRemoteRefresh(refresh);

  assert.equal(normalized.claude.attempted_at, null);
  assert.equal(normalized.claude.next_attempt_at, null);
  assert.equal(normalized.claude.claim_id, 'claude-malformed');
  assert.equal(normalized.claude.settled_claim_id, 'claude-previous');
  assert.equal(normalized.claude.retained, true);
  assert.deepEqual(dueRemoteProviders(refresh, 1000), ['claude']);
});

test('provider-specific valid attempt without next attempt becomes due', () => {
  const refresh = { attempted_at: 900, claude: { attempted_at: 1000 } };
  const normalized = normalizeRemoteRefresh(refresh);

  assert.equal(normalized.claude.attempted_at, 1000);
  assert.equal(normalized.claude.next_attempt_at, null);
  assert.deepEqual(dueRemoteProviders(refresh, 1000), ['claude']);
});

test('provider-specific next attempt without attempted time becomes due', () => {
  const refresh = {
    attempted_at: 900,
    claude: { next_attempt_at: Number.MAX_SAFE_INTEGER },
  };
  const normalized = normalizeRemoteRefresh(refresh);

  assert.equal(normalized.claude.attempted_at, null);
  assert.equal(normalized.claude.next_attempt_at, null);
  assert.deepEqual(dueRemoteProviders(refresh, 1000), ['claude']);
});

test('one malformed provider cannot invalidate another provider schedule', () => {
  const refresh = {
    claude: {
      attempted_at: 1000,
      next_attempt_at: 1600,
      claim_id: 'claude-valid',
      settled_claim_id: null,
    },
    codex: {
      attempted_at: null,
      next_attempt_at: Number.MAX_SAFE_INTEGER,
      retained: 'codex',
    },
  };
  const normalized = normalizeRemoteRefresh(refresh);

  assert.equal(normalized.claude.attempted_at, 1000);
  assert.equal(normalized.claude.next_attempt_at, 1600);
  assert.equal(normalized.claude.claim_id, 'claude-valid');
  assert.equal(normalized.codex.attempted_at, null);
  assert.equal(normalized.codex.next_attempt_at, null);
  assert.equal(normalized.codex.retained, 'codex');
  assert.deepEqual(dueRemoteProviders(refresh, 1120), ['codex']);
});

test('claims only due providers and fences ownership by time plus unique identity', () => {
  const initial = {
    claude: { attempted_at: 1000, next_attempt_at: 1600, consecutive_rate_limits: 1 },
    codex: { attempted_at: 1000, next_attempt_at: 1120 },
  };
  assert.deepEqual(dueRemoteProviders(initial, 1120), ['codex']);
  const claimed = claimRemoteProviders(initial, ['codex'], 1120, claimIds('codex-1120'));
  assert.equal(claimed.claude.next_attempt_at, 1600);
  assert.deepEqual(claimed.codex, {
    attempted_at: 1120, next_attempt_at: 1240, settled_at: null,
    claim_id: 'codex-1120', settled_claim_id: null,
  });
  assert.equal(remoteClaimCurrent(claimed, 'codex', 1120, 'codex-1120'), true);
  assert.equal(remoteClaimCurrent(claimed, 'codex', 1000, 'codex-1120'), false);
});

test('one durable claim can settle only once', () => {
  const claimed = claimRemoteProviders(null, ['claude'], 1000, claimIds('claude-1000'));
  const result = { ok: false, error_status: 429, retry_after_sec: null };
  const first = settleCurrentClaim(claimed, 'claude', result, 1000);
  const second = settleRemoteProvider(
    first, 'claude', 1000, 'claude-1000', result, 1000,
  );

  assert.equal(first.claude.next_attempt_at, 1300);
  assert.equal(first.claude.consecutive_rate_limits, 1);
  assert.equal(first.claude.settled_at, 1000);
  assert.equal(first.claude.settled_claim_id, 'claude-1000');
  assert.equal(remoteClaimCurrent(first, 'claude', 1000, 'claude-1000'), false);
  assert.deepEqual(second, first);
});

test('Claude 429 fallback grows 5 10 20 40 60 minutes and caps there', () => {
  const nextClaimId = claimIds(
    'claude-0', 'claude-1', 'claude-2', 'claude-3', 'claude-4', 'claude-5',
  );
  let refresh = claimRemoteProviders(null, ['claude'], 1000, nextClaimId);
  const delays = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    refresh = settleCurrentClaim(refresh, 'claude', {
      ok: false, error_status: 429, retry_after_sec: null,
    }, 1000 + attempt);
    delays.push(refresh.claude.next_attempt_at - (1000 + attempt));
    if (attempt < 5) {
      refresh = claimRemoteProviders(refresh, ['claude'], 1001 + attempt, nextClaimId);
    }
  }
  assert.deepEqual(delays, [300, 600, 1200, 2400, 3600, 3600]);
});

test('short server retry delay is authoritative and keeps Codex independent', () => {
  const initial = {
    claude: {
      attempted_at: 1000, next_attempt_at: 1120, claim_id: 'claude-short',
      settled_claim_id: null, consecutive_rate_limits: 2,
    },
    codex: { attempted_at: 900, next_attempt_at: 1020 },
  };
  const refresh = settleCurrentClaim(initial, 'claude', {
    ok: false, error_status: 429, retry_after_sec: 30,
  }, 1000);
  assert.equal(refresh.claude.next_attempt_at, 1030);
  assert.equal(refresh.claude.consecutive_rate_limits, 3);
  assert.deepEqual(refresh.codex, {
    ...initial.codex, settled_at: null, claim_id: null, settled_claim_id: null,
  });
  assert.equal(initial.claude.consecutive_rate_limits, 2);
});

test('server retry delay is authoritative and success resets Claude backoff', () => {
  let refresh = claimRemoteProviders(null, ['claude'], 1000, claimIds('claude-limited'));
  refresh = settleCurrentClaim(refresh, 'claude', {
    ok: false, error_status: 429, retry_after_sec: 7200,
  }, 1000);
  assert.equal(refresh.claude.next_attempt_at, 8200);
  assert.equal(refresh.claude.consecutive_rate_limits, 1);

  refresh = claimRemoteProviders(refresh, ['claude'], 8200, claimIds('claude-success'));
  refresh = settleCurrentClaim(refresh, 'claude', { ok: true }, 8200);
  assert.equal(refresh.claude.next_attempt_at, 8320);
  assert.equal(refresh.claude.consecutive_rate_limits, 0);
});

test('late provider result cannot change a newer claim', () => {
  const current = {
    claude: {
      attempted_at: 2000, next_attempt_at: 2120, claim_id: 'claude-new',
      settled_claim_id: null, consecutive_rate_limits: 0,
    },
    codex: { attempted_at: 2000, next_attempt_at: 2120 },
  };
  assert.deepEqual(
    settleRemoteProvider(
      current, 'claude', 1000, 'claude-old', { ok: false, error_status: 429 }, 1000,
    ),
    normalizeRemoteRefresh(current),
  );
});

test('a same-timestamp reclaim rejects the older unique claim identity', () => {
  let refresh = claimRemoteProviders(null, ['claude'], 1000, claimIds('claude-old'));
  refresh = settleCurrentClaim(refresh, 'claude', { ok: true }, 1000);
  assert.equal(remoteClaimCurrent(refresh, 'claude', 1000, 'claude-old'), false);

  refresh = claimRemoteProviders(refresh, ['claude'], 1000, claimIds('claude-new'));
  assert.equal(refresh.claude.attempted_at, 1000);
  assert.equal(refresh.claude.claim_id, 'claude-new');
  assert.equal(refresh.claude.settled_at, null);
  assert.equal(refresh.claude.settled_claim_id, null);
  assert.equal(remoteClaimCurrent(refresh, 'claude', 1000, 'claude-new'), true);
  assert.equal(remoteClaimCurrent(refresh, 'claude', 1000, 'claude-old'), false);

  const afterLateResult = settleRemoteProvider(
    refresh, 'claude', 1000, 'claude-old', { ok: false, error_status: 429 }, 1000,
  );
  assert.deepEqual(afterLateResult, refresh);
});

test('malformed schedule values become due without unsafe arithmetic', () => {
  const malformed = {
    claude: {
      attempted_at: NaN, next_attempt_at: -5, settled_at: -1,
      claim_id: 'x'.repeat(10_000), settled_claim_id: {},
      consecutive_rate_limits: -1, retained: true,
    },
    codex: {
      attempted_at: '1000', next_attempt_at: Infinity, settled_at: '1000',
      claim_id: 42, settled_claim_id: 'bad id with spaces',
    },
  };
  assert.deepEqual(dueRemoteProviders(malformed, 1000), ['claude', 'codex']);
  const normalized = normalizeRemoteRefresh(malformed);
  assert.equal(normalized.claude.consecutive_rate_limits, 0);
  assert.equal(normalized.claude.next_attempt_at, null);
  assert.equal(normalized.claude.settled_at, null);
  assert.equal(normalized.claude.claim_id, null);
  assert.equal(normalized.claude.settled_claim_id, null);
  assert.equal(normalized.claude.retained, true);
  assert.equal(normalized.codex.next_attempt_at, null);
  assert.equal(normalized.codex.settled_at, null);
  assert.equal(normalized.codex.claim_id, null);
  assert.equal(normalized.codex.settled_claim_id, null);
});

test('legacy schedules without claim identities migrate deterministically and safely', () => {
  const inheritedSettlement = Object.assign(Object.create({
    settled_at: 1000,
    claim_id: 'inherited-claim',
    settled_claim_id: 'inherited-claim',
  }), {
    attempted_at: 1000,
    next_attempt_at: 1120,
  });
  const legacy = normalizeRemoteRefresh({
    claude: inheritedSettlement,
    codex: { attempted_at: 1000, next_attempt_at: 1120, settled_at: 900 },
  });

  assert.equal(legacy.claude.settled_at, null);
  assert.equal(legacy.claude.claim_id, null);
  assert.equal(legacy.claude.settled_claim_id, null);
  assert.equal(remoteClaimCurrent(legacy, 'claude', 1000, 'inherited-claim'), false);
  assert.equal(legacy.codex.settled_at, 900);
  assert.equal(legacy.codex.claim_id, null);
  assert.equal(legacy.codex.settled_claim_id, null);
  assert.equal(remoteClaimCurrent(legacy, 'codex', 1000, 'codex-legacy'), false);

  const claimed = claimRemoteProviders(
    legacy, ['claude', 'codex'], 1120, claimIds('claude-migrated', 'codex-migrated'),
  );
  assert.equal(remoteClaimCurrent(claimed, 'claude', 1120, 'claude-migrated'), true);
  assert.equal(remoteClaimCurrent(claimed, 'codex', 1120, 'codex-migrated'), true);
});

test('claim identity factories cannot persist invalid or reused identities', () => {
  const first = claimRemoteProviders(null, ['claude'], 1000, claimIds('claude-first'));
  assert.throws(
    () => claimRemoteProviders(first, ['claude'], 1000, claimIds('claude-first')),
    /claim identity/,
  );
  assert.throws(
    () => claimRemoteProviders(first, ['claude'], 1000, claimIds('x'.repeat(10_000))),
    /claim identity/,
  );
});

test('default claim identities are fresh bounded UUIDs at the same timestamp', () => {
  const first = claimRemoteProviders(null, ['claude'], 1000);
  const second = claimRemoteProviders(first, ['claude'], 1000);

  assert.match(first.claude.claim_id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.match(second.claude.claim_id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(second.claude.claim_id, first.claude.claim_id);
  assert.ok(second.claude.claim_id.length <= 128);
});

test('fixed refresh ownership elects one process across adjacent time boundaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-boundary-lock-'));
  const path = join(dir, 'refresh.lock');
  try {
    const winners = await runContenders(path, [119, 120], 60, true);
    assert.equal(winners.filter(Boolean).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refresh ownership is released only by its token owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-token-lock-'));
  const path = join(dir, 'refresh.lock');
  try {
    const old = tryAcquireRefreshLock(path, 1000, 60);
    assert.ok(old);
    rmSync(old.path, { force: true });
    writeFileSync(path, JSON.stringify({ token: 'replacement', pid: process.pid }), { mode: 0o600 });
    releaseRefreshLock(old);
    assert.equal(existsSync(path), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('crashed refresh ownership recovers to exactly one contender', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-crashed-lock-'));
  const path = join(dir, 'refresh.lock');
  writeFileSync(path, JSON.stringify({
    token: 'dead-owner', pid: 2_147_483_647, acquired_at: 1000,
  }), { mode: 0o600 });
  try {
    const winners = await runContenders(path, [1061, 1061, 1061], 60, true);
    assert.equal(winners.filter(Boolean).length, 1);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy marker cleanup removes only canonical integer json names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-legacy-cleanup-'));
  const path = join(dir, 'refresh.lock');
  const legacyDir = `${path}.d`;
  mkdirSync(legacyDir, { mode: 0o755 });
  for (const entry of ['1.json', '01.json', 'notes.json', '2.json.bak']) {
    writeFileSync(join(legacyDir, entry), '{}', { mode: 0o644 });
  }
  try {
    const handle = tryAcquireRefreshLock(path, 1000, 60);
    assert.ok(handle);
    assert.deepEqual(readdirSync(legacyDir).sort(), ['01.json', '2.json.bak', 'notes.json']);
    assert.equal(statSync(legacyDir).mode & 0o777, 0o700);
    for (const entry of ['01.json', '2.json.bak', 'notes.json']) {
      assert.equal(statSync(join(legacyDir, entry)).mode & 0o777, 0o600);
    }
    releaseRefreshLock(handle);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy marker cleanup never follows the internal directory symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-legacy-symlink-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'remote-external-target-'));
  const path = join(dir, 'refresh.lock');
  const legacyDir = `${path}.d`;
  const canonical = join(externalDir, '1.json');
  const retained = join(externalDir, 'notes.json');
  chmodSync(externalDir, 0o755);
  writeFileSync(canonical, 'canonical-external', { mode: 0o644 });
  writeFileSync(retained, 'retained-external', { mode: 0o644 });
  symlinkSync(externalDir, legacyDir, 'dir');
  try {
    const handle = tryAcquireRefreshLock(path, 1000, 60);
    assert.ok(handle);
    assert.equal(statSync(externalDir).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(externalDir).sort(), ['1.json', 'notes.json']);
    assert.equal(readFileSync(canonical, 'utf8'), 'canonical-external');
    assert.equal(readFileSync(retained, 'utf8'), 'retained-external');
    assert.equal(statSync(canonical).mode & 0o777, 0o644);
    assert.equal(statSync(retained).mode & 0o777, 0o644);
    releaseRefreshLock(handle);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});
