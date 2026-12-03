import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// Codex writes a `rate_limits` snapshot into its session rollout files on every
// turn. That on-disk record is the reliable source of truth when the live
// app-server hands back a synthetic (unloaded-snapshot) read — it costs no quota
// and reflects real usage. We read the freshest capture and reconstruct the bars.
const DEFAULT_SESSIONS_DIR = join(homedir(), '.codex', 'sessions');
const MAX_FILES_SCANNED = 8;

// Disk data is only as current as codex's last turn. Beyond this age it may not
// reflect an out-of-band change (e.g. a server-side credit reset, or usage on
// another machine), so mark it stale so the widget dims it rather than presenting
// an old number as current fact.
export const STALE_AFTER_SEC = 3 * 3600;

export function isCaptureStale(asOfSec, nowSec = Math.floor(Date.now() / 1000)) {
  return typeof asOfSec !== 'number' || nowSec - asOfSec > STALE_AFTER_SEC;
}

function collectJsonlFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      try { out.push({ p, mtimeMs: statSync(p).mtimeMs }); } catch { /* skip */ }
    }
  }
  return out;
}

// The last (chronologically newest) rate_limits capture in one rollout file,
// paired with its capture time in epoch ms so callers can pick the freshest.
function lastCaptureInFile(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.indexOf('rate_limits') < 0) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const rl = d?.payload?.rate_limits;
    if (rl && (rl.primary || rl.secondary)) {
      const ts = typeof d.timestamp === 'string' ? Date.parse(d.timestamp) : NaN;
      return { rl, ts: Number.isFinite(ts) ? ts : 0 };
    }
  }
  return null;
}

function windowToBar(w, key, label, nowSec) {
  const resets = typeof w?.resets_at === 'number' ? w.resets_at : null;
  // A window whose reset time has already passed has rolled over since this
  // capture: with no usage since, current utilization is 0 and there is no live
  // countdown to show.
  if (resets != null && resets <= nowSec) return { key, label, percent: 0, resets_at: null };
  return { key, label, percent: Math.round(w?.used_percent ?? 0), resets_at: resets };
}

export function readCodexFromDisk(nowSec = Math.floor(Date.now() / 1000), root = DEFAULT_SESSIONS_DIR) {
  const files = collectJsonlFiles(root)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_FILES_SCANNED);
  let best = null;
  for (const { p } of files) {
    const cap = lastCaptureInFile(p);
    if (cap && (best === null || cap.ts > best.ts)) best = cap;
  }
  if (!best) throw new Error('codex: no rate-limit capture found on disk');
  const windows = [best.rl.primary, best.rl.secondary].filter(Boolean);
  const short = windows.find((window) => window.window_minutes === 300);
  const weekly = windows.find((window) => window.window_minutes === 10080);
  if (!weekly) throw new Error('codex: no weekly rate-limit capture found on disk');
  const bars = [];
  if (short) bars.push(windowToBar(short, '5h', '5-hour', nowSec));
  bars.push(windowToBar(weekly, 'weekly', 'Weekly', nowSec));
  return {
    bars,
    asOfSec: best.ts ? Math.floor(best.ts / 1000) : null,
  };
}
