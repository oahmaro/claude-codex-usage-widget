import { spawn } from 'node:child_process';
import { normalizeCodex, normalizeCodexCreditBalance, normalizeCodexResetCredits } from './normalize.mjs';
import { readCodexFromDisk, isCaptureStale } from './codex-disk.mjs';
import { dayKey, monthKey } from './month.mjs';
import { normalizeCodexMonthlyActivity } from './token-activity.mjs';

const PLAN_TAGS = new Map([
  ['free', 'FREE'], ['go', 'GO'], ['plus', 'PLUS'],
  ['pro', 'PRO'], ['prolite', 'PRO'],
  ['team', 'TEAM'],
  ['business', 'BUSINESS'],
  ['self_serve_business_prolite', 'BUSINESS'],
  ['self_serve_business_usage_based', 'BUSINESS'],
  ['enterprise', 'ENT'], ['ent26', 'ENT'],
  ['enterprise_cbp_automation', 'ENT'], ['enterprise_cbp_usage_based', 'ENT'],
  ['edu', 'EDU'], ['edu_plus', 'EDU'], ['edu_pro', 'EDU'],
]);

function codexPlanTag(planType) {
  return typeof planType === 'string' ? PLAN_TAGS.get(planType) ?? null : null;
}

// Get Codex usage the live way first — the app-server reflects server-side usage
// (including other machines) and, when a read succeeds, is the same source the
// ChatGPT/Codex app shows, so it is authoritative and never stale. Only fall back
// to the usage codex has written to its on-disk session files when the live read
// HARD-fails (timeout, rpc error, or a reply carrying no rateLimits) — flagged
// stale when the capture is old enough to possibly miss an out-of-band change.
//
// We deliberately do NOT reject a low/zero live read anymore: a genuine 0%-usage
// account reports every window at 0% with a reset rolled to now+window (windows
// only anchor once usage is spent), which is indistinguishable from an unloaded
// "synthetic" snapshot. Guessing "synthetic" made the widget paint stale disk
// numbers over a correct live 0%; trusting the live read fixes that, and a rare
// transient synthetic zero self-heals on the next refresh.
// Rate-limit bars and account token activity are independent RPCs. Keep either
// successful result even when the other endpoint fails.
export async function fetchCodex(nowSec = Math.floor(Date.now() / 1000)) {
  let live;
  try {
    live = await fetchCodexLive();
  } catch (appErr) {
    const error = String(appErr.message || appErr);
    live = {
      rateLimits: { ok: false, error },
      accountUsage: { ok: false, error: `codex token activity: ${error}` },
    };
  }

  let tokenActivity;
  if (live.accountUsage.ok) {
    try {
      tokenActivity = {
        ok: true,
        ...normalizeCodexMonthlyActivity(live.accountUsage.value, monthKey(nowSec), dayKey(nowSec)),
      };
    } catch (error) {
      tokenActivity = { ok: false, error: String(error.message || error) };
    }
  } else {
    tokenActivity = live.accountUsage;
  }

  const resets = live.rateLimits.resets ?? null;
  const credits = live.rateLimits.credits_balance == null
    ? {}
    : { credits_balance: live.rateLimits.credits_balance };
  if (live.rateLimits.ok) {
    const account = live.rateLimits.account == null ? {} : { account: live.rateLimits.account };
    return { ok: true, bars: live.rateLimits.value, stale: false, tokenActivity, resets, ...credits, ...account };
  }

  try {
    const { bars, asOfSec } = readCodexFromDisk();
    return { ok: true, bars, stale: isCaptureStale(asOfSec), tokenActivity, resets };
  } catch (diskErr) {
    return {
      ok: false,
      bars: [],
      stale: false,
      error: `app-server: ${live.rateLimits.error}; disk: ${diskErr.message}`,
      tokenActivity,
      resets,
    };
  }
}

// Retry a couple of times so a transient spawn/rpc failure doesn't needlessly
// drop us to the (possibly staler) disk fallback.
export async function fetchCodexAppServer(timeoutMs = 12000, attempts = 2) {
  const result = await fetchCodexLive(timeoutMs, attempts);
  if (!result.rateLimits.ok) throw new Error(result.rateLimits.error);
  return result.rateLimits.value;
}

async function fetchCodexLive(timeoutMs = 12000, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchCodexOnce(timeoutMs);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// Pure accept/reject policy for a JSON-RPC read reply, split out so it is
// testable without spawning codex. Returns the usage bars, or throws on a hard
// failure (rpc error, or a reply missing rateLimits / its weekly window) so the caller
// falls back to disk. A valid reply is trusted as-is — including an all-zero one.
export function decodeReadMessage(msg) {
  if (msg.error) throw new Error('codex rpc error: ' + JSON.stringify(msg.error));
  const rl = msg.result?.rateLimits;
  if (!rl) throw new Error('codex rpc: no rateLimits');
  return normalizeCodex(rl);
}

export function decodeAccountUsageMessage(msg) {
  if (msg.error) throw new Error('codex usage rpc error: ' + JSON.stringify(msg.error));
  if (!msg.result?.summary) throw new Error('codex usage rpc: no summary');
  return msg.result;
}

// `-a untrusted` was dropped from the CLI in codex 0.154.0, which left only
// `on-request` and `never`. It exits 2 on the unknown value before reading a
// single request, so the widget lost every live reading to the disk fallback.
// `never` is the honest replacement here: nothing is ever approved because
// nothing is ever run — this spawn only issues read-only account RPCs, over a
// pipe that could not answer a prompt anyway.
export function fetchCodexOnce(timeoutMs, spawnImpl = spawn) {
  const child = spawnImpl('codex', ['-s', 'read-only', '-a', 'never', 'app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  child.stdin.write([
    { id: 0, method: 'initialize', params: { clientInfo: { name: 'usage-widget', version: '0.1.0' } } },
    { method: 'initialized', params: {} },
    { id: 1, method: 'account/rateLimits/read', params: {} },
    { id: 2, method: 'account/usage/read' },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n');

  return new Promise((resolve, reject) => {
    let buf = '';
    let settled = false;
    let rateLimits = null;
    let accountUsage = null;
    const done = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); child.kill('SIGKILL'); fn(arg); } };
    const finishIfReady = () => {
      if (rateLimits && accountUsage) done(resolve, { rateLimits, accountUsage });
    };
    const finishPartial = (reason) => {
      if (!rateLimits && !accountUsage) return false;
      done(resolve, {
        rateLimits: rateLimits ?? { ok: false, error: `codex rate limits: ${reason}` },
        accountUsage: accountUsage ?? { ok: false, error: `codex token activity: ${reason}` },
      });
      return true;
    };
    const timer = setTimeout(() => {
      if (!finishPartial('app-server timeout')) {
        done(reject, new Error('codex app-server timeout'));
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          try {
            const creditsBalance = normalizeCodexCreditBalance(msg.result);
            const account = codexPlanTag(msg.result?.rateLimits?.planType);
            rateLimits = {
              ok: true,
              value: decodeReadMessage(msg),
              resets: normalizeCodexResetCredits(msg.result?.rateLimitResetCredits),
              ...(creditsBalance == null ? {} : { credits_balance: creditsBalance }),
              ...(account == null ? {} : { account }),
            };
          } catch (error) {
            rateLimits = { ok: false, error: String(error.message || error) };
          }
          finishIfReady();
        } else if (msg.id === 2) {
          try {
            accountUsage = { ok: true, value: decodeAccountUsageMessage(msg) };
          } catch (error) {
            accountUsage = { ok: false, error: String(error.message || error) };
          }
          finishIfReady();
        }
      }
    });
    child.on('error', (err) => {
      if (!finishPartial(`app-server error: ${err.message}`)) done(reject, err);
    });
    child.on('close', (code) => {
      if (!finishPartial(`app-server exited: ${code}`)) {
        done(reject, new Error('codex app-server exited: ' + code));
      }
    });
  });
}
