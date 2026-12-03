import { execFileSync } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { normalizeClaude, normalizeClaudeExtraUsage, normalizeClaudeResets } from './normalize.mjs';

// cedar_ember asks for Claude's free limit resets, as Claude Code's /limit-reset
// does. The server leaves them out unless the request comes from a recent
// Claude Code in the terminal, so the reading goes out under that client's
// name and the version of the Claude Code installed here. Claude Code also adds
// skip_spend=1, which would blank extra_usage, so it is left off.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1';
// Used when the installed version can't be read. Bump it when the server starts
// calling it too old and resets disappear from the card.
const CLAUDE_CODE_FALLBACK_VERSION = '2.1.286';
const CLAUDE_CODE_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const MAX_ERROR_TEXT = 240;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const ERROR_BODY_READ_BYTES = 1024;
const MAX_ACCESS_TOKEN_LENGTH = 16 * 1024;
const trustedClaudeFailures = new WeakMap();

function trustedDescriptor({ error, errorStatus, retryAfterSec, requestId }) {
  const descriptor = Object.create(null);
  descriptor.error = typeof error === 'string' && error.length
    ? error.slice(0, MAX_ERROR_TEXT)
    : 'claude usage request failed';
  if (typeof errorStatus === 'number' && Number.isFinite(errorStatus)) {
    descriptor.error_status = errorStatus;
  }
  if (Number.isSafeInteger(retryAfterSec) && retryAfterSec > 0) {
    descriptor.retry_after_sec = retryAfterSec;
  }
  if (typeof requestId === 'string' && requestId.length) {
    descriptor.request_id = requestId.slice(0, MAX_ERROR_TEXT);
  }
  return Object.freeze(descriptor);
}

function registerClaudeFailure(error, details) {
  trustedClaudeFailures.set(error, trustedDescriptor(details));
  return error;
}

function localClaudeFailure(message) {
  return registerClaudeFailure(new Error(message), { error: message });
}

export function describeClaudeFailure(value) {
  const descriptor = trustedClaudeFailures.get(value);
  if (!descriptor) return null;
  const copy = Object.create(null);
  copy.error = descriptor.error;
  if (Object.hasOwn(descriptor, 'error_status')) {
    copy.error_status = descriptor.error_status;
  }
  if (Object.hasOwn(descriptor, 'retry_after_sec')) {
    copy.retry_after_sec = descriptor.retry_after_sec;
  }
  if (Object.hasOwn(descriptor, 'request_id')) {
    copy.request_id = descriptor.request_id;
  }
  return Object.freeze(copy);
}

// The Keychain item Claude Code uses for its default profile (~/.claude).
// Every other profile folder gets this name plus a suffix; see claude-logins.mjs.
export const DEFAULT_CLAUDE_SERVICE = 'Claude Code-credentials';

// Claude Code's installer links ~/.local/bin/claude to .../versions/<version>.
export function claudeCodeUserAgent(options = {}) {
  const readlinkImpl = options.readlinkImpl ?? readlinkSync;
  let version = null;
  try {
    version = basename(readlinkImpl(join(options.home ?? homedir(), '.local', 'bin', 'claude')));
  } catch { /* not installed this way */ }
  if (!CLAUDE_CODE_VERSION_PATTERN.test(version ?? '')) version = CLAUDE_CODE_FALLBACK_VERSION;
  return `claude-cli/${version} (external, cli)`;
}

export function parseCredentialBlob(str) {
  const o = (JSON.parse(str)?.claudeAiOauth) ?? {};
  return {
    accessToken: o.accessToken,
    refreshToken: o.refreshToken,
    expiresAt: o.expiresAt,
    scopes: o.scopes ?? [],
  };
}

export function getClaudeToken(options = {}) {
  const execFileSyncImpl = options.execFileSyncImpl ?? execFileSync;
  const service = typeof options.service === 'string' && options.service.length
    ? options.service
    : DEFAULT_CLAUDE_SERVICE;
  let blob;
  try {
    blob = execFileSyncImpl(
      'security',
      ['find-generic-password', '-s', service, '-w'],
      {
        encoding: 'utf8',
        timeout: 3_000,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024,
      },
    );
  } catch {
    throw localClaudeFailure('claude: keychain lookup failed');
  }
  return parseCredentialBlob(blob);
}

// An account can be signed in to several profiles, each with its own Keychain
// item. They are tried in order and the first login that has not expired is
// used, so the account stays readable while any one of them is current. Reading
// stops there: each item read for the first time brings up a macOS prompt.
export function readClaudeToken(services, options = {}) {
  const list = Array.isArray(services) ? services : [];
  if (list.length === 0) throw localClaudeFailure('claude: login not used recently — re-auth');
  const nowMs = options.nowMs ?? Date.now();
  let found = false;
  for (const service of list) {
    let token;
    try { token = getClaudeToken({ ...options, service }); } catch { continue; }
    if (!token.accessToken) continue;
    found = true;
    if (!token.expiresAt || nowMs < token.expiresAt) return token;
  }
  throw localClaudeFailure(found ? 'claude token expired — re-auth' : 'claude: keychain lookup failed');
}

// The usage reading for one login. With no login known, the default profile's
// Keychain item is used, exactly as before logins were told apart.
export async function fetchClaudeForLogin(login, options = {}) {
  const services = Array.isArray(login?.services) ? login.services : [DEFAULT_CLAUDE_SERVICE];
  return fetchClaude({ ...options, token: options.token ?? readClaudeToken(services, options) });
}

function boundedString(value) {
  return typeof value === 'string' && value.length
    ? value.slice(0, MAX_ERROR_TEXT)
    : null;
}

function boundedStringWithoutCredential(value, accessToken) {
  if (typeof value !== 'string') return null;
  const overlap = typeof accessToken === 'string' && accessToken.length
    ? accessToken.length
    : 0;
  let redacted = value.slice(0, MAX_ERROR_TEXT + overlap);
  if (typeof accessToken === 'string' && accessToken.length) {
    while (redacted.includes(accessToken)) {
      redacted = redacted.split(accessToken).join('');
    }
  }
  return redacted.slice(0, MAX_ERROR_TEXT);
}

function redactedResponseString(value, accessToken) {
  return boundedString(boundedStringWithoutCredential(value, accessToken));
}

function safeBarString(value, accessToken, fallback) {
  const sanitized = boundedStringWithoutCredential(value, accessToken);
  return sanitized && sanitized.trim().length ? sanitized : fallback;
}

function redactedUsageBars(bars, accessToken) {
  return bars.map((bar) => ({
    key: safeBarString(bar.key, accessToken, 'usage'),
    label: safeBarString(bar.label, accessToken, 'Usage'),
    // null is "no plan reported", not "0% used" — see normalize.mjs.
    percent: Number.isFinite(bar.percent) ? bar.percent : null,
    resets_at: Number.isFinite(bar.resets_at) ? bar.resets_at : null,
  }));
}

function redactedFailure(error, accessToken) {
  const message = typeof error === 'string' ? error : null;
  const safeMessage = redactedResponseString(message, accessToken)
    ?? 'claude usage request failed';
  return registerClaudeFailure(
    new Error(safeMessage),
    { error: safeMessage },
  );
}

function retryAfterSeconds(value) {
  if (!/^(?:0|[1-9]\d*)$/.test(String(value ?? ''))) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

async function boundedResponseJson(response) {
  const body = response.body;
  if (!body) return null;
  const declaredLength = response.headers.get('content-length');
  if (/^(?:0|[1-9]\d*)$/.test(String(declaredLength ?? ''))
      && Number(declaredLength) > MAX_ERROR_BODY_BYTES) {
    try { await body.cancel(); } catch { /* cancellation is best-effort */ }
    return null;
  }

  let reader;
  try {
    reader = body.getReader({ mode: 'byob' });
  } catch {
    try { await body.cancel(); } catch { /* cancellation is best-effort */ }
    return null;
  }

  const bytes = new Uint8Array(MAX_ERROR_BODY_BYTES);
  let totalBytes = 0;
  try {
    while (true) {
      const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
      const capacity = Math.min(ERROR_BODY_READ_BYTES, remaining || 1);
      const { done, value } = await reader.read(new Uint8Array(capacity));
      if (done) {
        return JSON.parse(new TextDecoder().decode(bytes.subarray(0, totalBytes)));
      }
      if (value.buffer.byteLength > capacity || value.byteLength > remaining) {
        try { await reader.cancel(); } catch { /* cancellation is best-effort */ }
        return null;
      }
      bytes.set(value, totalBytes);
      totalBytes += value.byteLength;
    }
  } catch {
    try { await reader.cancel(); } catch { /* cancellation is best-effort */ }
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function responseErrorDetails(response, accessToken) {
  const payload = await boundedResponseJson(response);
  return {
    errorType: redactedResponseString(payload?.error?.type, accessToken),
    providerMessage: redactedResponseString(payload?.error?.message, accessToken),
    retryAfterSec: retryAfterSeconds(response.headers.get('retry-after')),
    requestId: redactedResponseString(
      response.headers.get('request-id') ?? payload?.request_id,
      accessToken,
    ),
  };
}

export class ClaudeUsageError extends Error {
  constructor(status, details = {}) {
    const errorStatus = typeof status === 'number' && Number.isFinite(status) ? status : null;
    const providerMessage = boundedString(details?.providerMessage);
    const retryAfterSec = Number.isSafeInteger(details?.retryAfterSec)
      && details.retryAfterSec > 0
      ? details.retryAfterSec
      : null;
    const requestId = boundedString(details?.requestId);
    const message = errorStatus === 429
      ? 'Claude usage is rate limited'
      : errorStatus === null
        ? 'claude usage request failed'
        : `claude usage HTTP ${errorStatus}${providerMessage ? `: ${providerMessage}` : ''}`;
    super(message);
    this.name = 'ClaudeUsageError';
    this.status = errorStatus;
    this.errorType = boundedString(details?.errorType);
    this.retryAfterSec = retryAfterSec;
    this.requestId = requestId;
    registerClaudeFailure(this, {
      error: message,
      errorStatus,
      retryAfterSec,
      requestId,
    });
  }
}

export async function fetchClaude(options = {}) {
  const tok = options.token ?? getClaudeToken();
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!tok.accessToken) throw localClaudeFailure('claude: no access token in keychain');
  if (typeof tok.accessToken !== 'string'
      || tok.accessToken.length > MAX_ACCESS_TOKEN_LENGTH) {
    throw localClaudeFailure('claude: invalid access token');
  }
  if (tok.expiresAt && Date.now() >= tok.expiresAt) {
    throw localClaudeFailure('claude token expired — re-auth');
  }
  let res;
  try {
    res = await fetchImpl(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
        'User-Agent': options.userAgent ?? claudeCodeUserAgent(),
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw redactedFailure(error, tok.accessToken);
  }
  if (!res.ok) {
    throw new ClaudeUsageError(res.status, await responseErrorDetails(res, tok.accessToken));
  }
  try {
    const payload = await res.json();
    const bars = redactedUsageBars(normalizeClaude(payload), tok.accessToken);
    // Kept off the enumerable surface so a bars array still compares as bars.
    // readRemoteResults copies the value onto the provider result.
    Object.defineProperty(bars, 'extra_usage', {
      value: normalizeClaudeExtraUsage(payload),
      enumerable: false,
    });
    if (payload !== null && typeof payload === 'object' && Object.hasOwn(payload, 'cedar_ember')) {
      Object.defineProperty(bars, 'resets', {
        value: normalizeClaudeResets(payload),
        enumerable: false,
      });
    }
    return bars;
  } catch (error) {
    throw redactedFailure(error, tok.accessToken);
  }
}
