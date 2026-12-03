import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  collectJsonlFiles, JsonlSnapshotChangedError, scanJsonlSnapshot,
} from './jsonl-scan.mjs';
import { resolveClaudeProjectDirs } from './claude-dirs.mjs';
import { codexNewTokens } from './token-activity.mjs';

const DEFAULT_CODEX_DIR = join(homedir(), '.codex', 'sessions');
const SCAN_VERSION = 3;

export const ACTIVE_WINDOW_SEC = 15 * 60;

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function timestampMs(record) {
  const parsed = Date.parse(record?.timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

export function claudeLiveUsageFromRecord(record) {
  const usage = record?.message?.usage;
  const at = timestampMs(record);
  if (record?.message?.role !== 'assistant' || !usage || at === null) return null;
  const id = record.message.id ?? record.requestId ?? record.uuid;
  if (id == null) return null;
  const newTokens = finiteNonNegative(usage.input_tokens)
    + finiteNonNegative(usage.output_tokens)
    + finiteNonNegative(usage.cache_creation_input_tokens);
  return {
    id: String(id),
    session_id: record.sessionId == null ? null : String(record.sessionId),
    timestamp_ms: at,
    tokens: newTokens + finiteNonNegative(usage.cache_read_input_tokens),
    new_tokens: newTokens,
  };
}

export function codexLiveUsageFromRecord(record) {
  const at = timestampMs(record);
  const totalUsage = record?.payload?.info?.total_token_usage;
  const tokens = totalUsage?.total_tokens;
  if (record?.payload?.type !== 'token_count' || at === null
      || typeof tokens !== 'number' || !Number.isFinite(tokens)) return null;
  const turnUsage = record?.payload?.info?.last_token_usage;
  const turn = turnUsage?.total_tokens;
  return {
    timestamp_ms: at,
    tokens: Math.max(0, tokens),
    new_tokens: codexNewTokens(totalUsage),
    turn_tokens: typeof turn === 'number' && Number.isFinite(turn) ? Math.max(0, turn) : null,
    turn_new_tokens: typeof turn === 'number' && Number.isFinite(turn)
      ? codexNewTokens(turnUsage)
      : null,
  };
}

function errorRecord(provider, path, error) {
  return { provider, path, error: String(error?.message || error) };
}

function newClaudeFile(path) {
  return {
    dev: null,
    ino: null,
    offset: 0,
    boundary: '',
    session_id: path,
    last_event_sec: null,
    items: [],
  };
}

function newCodexFile(path) {
  return {
    dev: null,
    ino: null,
    offset: 0,
    boundary: '',
    session_id: path,
    last_event_sec: null,
    tokens: 0,
    last_tokens: null,
    last_new_tokens: null,
    recent: [],
  };
}

// What the widget calls "live" is the work of the last fifteen minutes, so only
// events inside that window are worth carrying. Dropping the rest is what makes
// the reading mean what its label says, and it keeps the checkpoint small
// instead of accumulating every event of every session forever.
function pruneToWindow(files, cutoffMs) {
  const cutoffSec = Math.floor(cutoffMs / 1000);
  let pruned = false;
  for (const file of Object.values(files)) {
    if (Array.isArray(file.items)) {
      const kept = file.items.filter(([, item]) => item.timestamp_ms >= cutoffMs);
      if (kept.length !== file.items.length) {
        file.items = kept;
        pruned = true;
      }
    }
    if (Array.isArray(file.recent)) {
      const kept = file.recent.filter(([sec]) => sec >= cutoffSec);
      if (kept.length !== file.recent.length) {
        file.recent = kept;
        pruned = true;
      }
    }
  }
  return pruned;
}

function parseLine(line) {
  if (!line.length) return null;
  try { return JSON.parse(line.toString('utf8')); } catch { return null; }
}

// A provider can have several transcript roots (one per Claude config dir), so
// the reading is only "root unavailable" when none of them could be listed.
function discover(roots, providerName, errors) {
  const paths = [];
  const seen = new Set();
  let discoveryFailed = false;
  let readableRoots = 0;
  for (const root of roots) {
    let rootFailed = false;
    const found = collectJsonlFiles(root, {
      onError(path, error) {
        discoveryFailed = true;
        if (path === root) rootFailed = true;
        errors.push(errorRecord(providerName, path, error));
      },
    });
    if (!rootFailed) readableRoots += 1;
    for (const path of found) {
      if (seen.has(path)) continue;
      seen.add(path);
      paths.push(path);
    }
  }
  return { paths, rootUnavailable: readableRoots === 0, discoveryFailed };
}

function removeMissingFiles(files, paths) {
  const existingPaths = new Set(paths);
  let changed = false;
  for (const path of Object.keys(files)) {
    if (!existingPaths.has(path)) {
      delete files[path];
      changed = true;
    }
  }
  return changed;
}

function scanClaude(provider, roots, cutoffMs, countDeltas, options, errors) {
  const discovery = discover(roots, 'claude', errors);
  let changed = !discovery.discoveryFailed && removeMissingFiles(provider.files, discovery.paths);
  const seen = new Map(Array.isArray(provider.seen) ? provider.seen : []);
  let delta = 0;

  for (const path of discovery.paths) {
    const known = provider.files[path];
    try {
      options.beforeFile?.(path);
      let candidate;
      let resumeHint = known;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let file;
          let items;
          let pendingSeen;
          let pendingDelta;
          const scan = scanJsonlSnapshot(path, resumeHint, (line) => {
            const record = parseLine(line);
            const item = claudeLiveUsageFromRecord(record);
            if (!item) return;
            const oldItem = items.get(item.id);
            if (!oldItem || item.tokens > oldItem.tokens) {
              items.set(item.id, {
                tokens: item.tokens, new_tokens: item.new_tokens, timestamp_ms: item.timestamp_ms,
              });
            }
            file.last_event_sec = Math.max(
              file.last_event_sec ?? 0,
              Math.floor(item.timestamp_ms / 1000),
            );
            const previousTokens = pendingSeen.has(item.id)
              ? pendingSeen.get(item.id)
              : seen.get(item.id);
            if (previousTokens == null || item.tokens > previousTokens) {
              if (countDeltas) pendingDelta += item.tokens - (previousTokens ?? 0);
              pendingSeen.set(item.id, item.tokens);
            }
          }, {
            beforeCommit: options.beforeCommit,
            shouldScan: (fileStat) => Boolean(known) || fileStat.mtimeMs >= cutoffMs,
            onStart(resume) {
              file = resume
                ? { ...resume, session_id: path, items: Array.isArray(resume.items) ? resume.items : [] }
                : newClaudeFile(path);
              items = new Map(file.items);
              pendingSeen = new Map();
              pendingDelta = 0;
            },
          });
          candidate = scan.skipped
            ? null
            : scan.unchanged
              ? { scan, unchanged: true }
              : { scan, file, items, pendingSeen, pendingDelta };
          break;
        } catch (error) {
          if (!(error instanceof JsonlSnapshotChangedError) || attempt > 0) throw error;
          resumeHint = null;
        }
      }
      if (!candidate) continue;
      if (candidate.unchanged) continue;
      const { scan, file, items, pendingSeen, pendingDelta } = candidate;
      provider.files[path] = {
        dev: scan.fileStat.dev,
        ino: scan.fileStat.ino,
        size: scan.fileStat.size,
        mtime_ns: scan.fileStat.mtime_ns,
        ctime_ns: scan.fileStat.ctime_ns,
        offset: scan.offset,
        boundary: scan.boundary,
        prefix_sha256: scan.prefix_sha256,
        session_id: path,
        last_event_sec: file.last_event_sec,
        items: [...items],
      };
      for (const [id, tokens] of pendingSeen) seen.set(id, tokens);
      delta += pendingDelta;
      if (!scan.resume || scan.offset !== scan.resume.offset) changed = true;
    } catch (error) {
      errors.push(errorRecord('claude', path, error));
    }
  }

  provider.seen = [...seen];
  return { changed, delta, rootUnavailable: discovery.rootUnavailable };
}

function scanCodex(provider, roots, cutoffMs, countDeltas, options, errors) {
  const discovery = discover(roots, 'codex', errors);
  let changed = !discovery.discoveryFailed && removeMissingFiles(provider.files, discovery.paths);
  const seen = new Map(Array.isArray(provider.seen) ? provider.seen : []);
  let delta = 0;

  for (const path of discovery.paths) {
    const known = provider.files[path];
    try {
      options.beforeFile?.(path);
      let candidate;
      let resumeHint = known;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let file;
          let pendingSeen;
          let pendingDelta;
          let baselineTokens;
          let runningTokens;
          let runningNewTokens;
          const scan = scanJsonlSnapshot(path, resumeHint, (line) => {
            const item = codexLiveUsageFromRecord(parseLine(line));
            if (!item) return;
            // Codex reports a session's running total rather than each turn, so
            // a turn's own cost is the step between two reports. A rollout that
            // resumes another one opens at its parent's balance, which belongs
            // to the parent, so its first step is only what that turn spent.
            const increment = runningTokens === null
              ? Math.min(item.tokens, item.turn_tokens ?? item.tokens)
              : Math.max(0, item.tokens - runningTokens);
            const newIncrement = runningNewTokens === null
              ? Math.min(item.new_tokens, item.turn_new_tokens ?? item.new_tokens)
              : Math.max(0, item.new_tokens - runningNewTokens);
            runningTokens = item.tokens;
            runningNewTokens = item.new_tokens;
            file.last_tokens = item.tokens;
            file.last_new_tokens = item.new_tokens;
            if (increment > 0 || newIncrement > 0) {
              file.recent.push([Math.floor(item.timestamp_ms / 1000), increment, newIncrement]);
            }
            file.tokens = item.tokens;
            file.last_event_sec = Math.max(
              file.last_event_sec ?? 0,
              Math.floor(item.timestamp_ms / 1000),
            );
            const previousTokens = pendingSeen.has(path)
              ? pendingSeen.get(path)
              : seen.has(path)
                ? seen.get(path)
                : baselineTokens;
            if (previousTokens == null || item.tokens > previousTokens) {
              if (countDeltas) pendingDelta += item.tokens - (previousTokens ?? 0);
              pendingSeen.set(path, item.tokens);
            }
          }, {
            beforeCommit: options.beforeCommit,
            shouldScan: (fileStat) => Boolean(known) || fileStat.mtimeMs >= cutoffMs,
            onStart(resume) {
              file = resume
                ? { ...newCodexFile(path), ...resume, session_id: path,
                    recent: Array.isArray(resume.recent) ? [...resume.recent] : [] }
                : newCodexFile(path);
              baselineTokens = resume?.tokens;
              runningTokens = resume && typeof resume.last_tokens === 'number'
                ? resume.last_tokens
                : null;
              runningNewTokens = resume && typeof resume.last_new_tokens === 'number'
                ? resume.last_new_tokens
                : null;
              pendingSeen = new Map();
              pendingDelta = 0;
            },
          });
          candidate = scan.skipped
            ? null
            : scan.unchanged
              ? { scan, unchanged: true }
              : { scan, file, pendingSeen, pendingDelta };
          break;
        } catch (error) {
          if (!(error instanceof JsonlSnapshotChangedError) || attempt > 0) throw error;
          resumeHint = null;
        }
      }
      if (!candidate) continue;
      if (candidate.unchanged) continue;
      const { scan, file, pendingSeen, pendingDelta } = candidate;
      provider.files[path] = {
        dev: scan.fileStat.dev,
        ino: scan.fileStat.ino,
        size: scan.fileStat.size,
        mtime_ns: scan.fileStat.mtime_ns,
        ctime_ns: scan.fileStat.ctime_ns,
        offset: scan.offset,
        boundary: scan.boundary,
        prefix_sha256: scan.prefix_sha256,
        session_id: path,
        last_event_sec: file.last_event_sec,
        tokens: file.tokens,
        last_tokens: file.last_tokens,
        last_new_tokens: file.last_new_tokens,
        recent: file.recent,
      };
      for (const [id, tokens] of pendingSeen) seen.set(id, tokens);
      delta += pendingDelta;
      if (!scan.resume || scan.offset !== scan.resume.offset) changed = true;
    } catch (error) {
      errors.push(errorRecord('codex', path, error));
    }
  }

  provider.seen = [...seen];
  return { changed, delta, rootUnavailable: discovery.rootUnavailable };
}

// A session that answered a minute ago is active; what it spent over its whole
// lifetime is not a live reading, so only the events inside the window count.
// Messages are deduplicated by id first, because one message is revised in place
// as it streams and can also be replayed into a second transcript file.
function windowClaudeMetric(provider, cutoffMs, delta, errors) {
  const items = new Map();
  const sessions = new Set();
  let asOf = null;
  for (const file of Object.values(provider.files)) {
    if (file.last_event_sec * 1000 >= cutoffMs) {
      sessions.add(file.session_id);
      asOf = Math.max(asOf ?? 0, file.last_event_sec);
    }
    for (const [id, item] of file.items ?? []) {
      if (item.timestamp_ms < cutoffMs) continue;
      const old = items.get(id);
      if (!old || item.tokens > old.tokens) items.set(id, item);
    }
  }
  return {
    ok: true, stale: errors.length > 0,
    error: errors.length ? `${errors.length} Claude session file(s) could not be read` : null,
    window_tokens: [...items.values()].reduce((sum, item) => sum + item.tokens, 0),
    window_new_tokens: [...items.values()].reduce((sum, item) => sum + item.new_tokens, 0),
    delta_tokens: delta,
    active_sessions: sessions.size,
    as_of: asOf,
  };
}

function windowCodexMetric(provider, cutoffMs, delta, errors) {
  const cutoffSec = Math.floor(cutoffMs / 1000);
  let windowTokens = 0;
  let windowNewTokens = 0;
  let sessions = 0;
  let asOf = null;
  for (const file of Object.values(provider.files)) {
    if (file.last_event_sec * 1000 >= cutoffMs) {
      sessions += 1;
      asOf = Math.max(asOf ?? 0, file.last_event_sec);
    }
    for (const [sec, increment, newIncrement] of file.recent ?? []) {
      if (sec >= cutoffSec) {
        windowTokens += increment;
        windowNewTokens += Number.isFinite(newIncrement) ? Math.max(0, newIncrement) : 0;
      }
    }
  }
  return {
    ok: true, stale: errors.length > 0,
    error: errors.length ? `${errors.length} Codex session file(s) could not be read` : null,
    window_tokens: windowTokens,
    window_new_tokens: windowNewTokens,
    delta_tokens: delta,
    active_sessions: sessions,
    as_of: asOf,
  };
}

function unavailableMetric(providerName, errors) {
  const label = providerName === 'claude' ? 'Claude' : 'Codex';
  return {
    ok: false,
    stale: true,
    error: errors.length
      ? `${errors.length} ${label} session file(s) could not be read`
      : `${label} session files could not be read`,
    window_tokens: null,
    window_new_tokens: null,
    delta_tokens: 0,
    active_sessions: 0,
    as_of: null,
  };
}

export function readLiveSessions(previous, nowSec = Math.floor(Date.now() / 1000), options = {}) {
  const canResume = previous?.version === SCAN_VERSION;
  const hadClaudeState = canResume
    && (Object.keys(previous?.claude?.files ?? {}).length > 0
      || (previous?.claude?.seen?.length ?? 0) > 0);
  const hadCodexState = canResume
    && (Object.keys(previous?.codex?.files ?? {}).length > 0
      || (previous?.codex?.seen?.length ?? 0) > 0);
  const state = {
    version: SCAN_VERSION,
    claude: {
      files: canResume ? { ...(previous?.claude?.files ?? {}) } : {},
      seen: canResume && Array.isArray(previous?.claude?.seen) ? previous.claude.seen : [],
    },
    codex: {
      files: canResume ? { ...(previous?.codex?.files ?? {}) } : {},
      seen: canResume && Array.isArray(previous?.codex?.seen) ? previous.codex.seen : [],
    },
  };
  const cutoffMs = (nowSec - ACTIVE_WINDOW_SEC) * 1000;
  const claudeErrors = [];
  const codexErrors = [];
  const claudeScan = scanClaude(
    state.claude,
    resolveClaudeProjectDirs({
      projectsDirs: options.claudeDirs,
      projectsDir: options.claudeDir,
    }),
    cutoffMs,
    canResume,
    options,
    claudeErrors,
  );
  const codexScan = scanCodex(
    state.codex,
    [options.codexDir ?? DEFAULT_CODEX_DIR],
    cutoffMs,
    canResume,
    options,
    codexErrors,
  );

  const claudePruned = pruneToWindow(state.claude.files, cutoffMs);
  const codexPruned = pruneToWindow(state.codex.files, cutoffMs);

  const claude = claudeScan.rootUnavailable && !hadClaudeState
    ? unavailableMetric('claude', claudeErrors)
    : windowClaudeMetric(state.claude, cutoffMs, claudeScan.delta, claudeErrors);
  const codex = codexScan.rootUnavailable && !hadCodexState
    ? unavailableMetric('codex', codexErrors)
    : windowCodexMetric(state.codex, cutoffMs, codexScan.delta, codexErrors);
  const usableClaudeTokens = claude.ok ? claude.window_tokens : 0;
  const usableCodexTokens = codex.ok ? codex.window_tokens : 0;
  const usableClaudeNewTokens = claude.ok ? claude.window_new_tokens : 0;
  const usableCodexNewTokens = codex.ok ? codex.window_new_tokens : 0;
  const usableClaudeSessions = claude.ok ? claude.active_sessions : 0;
  const usableCodexSessions = codex.ok ? codex.active_sessions : 0;
  const errors = [...claudeErrors, ...codexErrors];

  return {
    snapshot: {
      generated_at: nowSec,
      active_window_seconds: ACTIVE_WINDOW_SEC,
      window_tokens: usableClaudeTokens + usableCodexTokens,
      window_new_tokens: usableClaudeNewTokens + usableCodexNewTokens,
      active_sessions: usableClaudeSessions + usableCodexSessions,
      claude,
      codex,
    },
    state,
    changed: !canResume || claudeScan.changed || codexScan.changed
      || claudePruned || codexPruned,
    partial: errors.length > 0,
    errors,
  };
}
