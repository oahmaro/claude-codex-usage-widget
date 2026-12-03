import { homedir } from 'node:os';
import { join } from 'node:path';
import { monthKey } from './month.mjs';
import {
  collectJsonlFiles, JsonlSnapshotChangedError, scanJsonlSnapshot,
} from './jsonl-scan.mjs';
import { codexNewTokens } from './token-activity.mjs';

const DEFAULT_SESSIONS_DIR = join(homedir(), '.codex', 'sessions');
const SCAN_VERSION = 4;

function dateKey(epochMs) {
  const date = new Date(epochMs);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function monthStartMs(nowSec) {
  const now = new Date(nowSec * 1000);
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
}

function newFileState() {
  return {
    last_tokens: null,
    last_new_tokens: null,
    month_tokens: 0,
    month_new_tokens: 0,
    as_of: null,
    day: null,
    day_tokens: 0,
    day_new_tokens: 0,
  };
}

function tokenCountFromLine(line) {
  if (!line.length || line.indexOf('token_count') < 0) return null;
  let record;
  try { record = JSON.parse(line.toString('utf8')); } catch { return null; }
  if (record?.type !== 'event_msg' || record?.payload?.type !== 'token_count') return null;
  const timestampMs = Date.parse(record.timestamp);
  const tokens = record?.payload?.info?.total_token_usage?.total_tokens;
  if (!Number.isFinite(timestampMs) || typeof tokens !== 'number' || !Number.isFinite(tokens)) {
    return null;
  }
  const turnTokens = record?.payload?.info?.last_token_usage?.total_tokens;
  const hasTurn = typeof turnTokens === 'number' && Number.isFinite(turnTokens);
  return {
    timestampMs,
    tokens: Math.max(0, tokens),
    new_tokens: codexNewTokens(record.payload.info.total_token_usage),
    turn_tokens: hasTurn ? Math.max(0, turnTokens) : null,
    turn_new_tokens: hasTurn
      ? codexNewTokens(record.payload.info.last_token_usage)
      : null,
  };
}

function descriptor(scan, file) {
  return {
    offset: scan.offset,
    dev: scan.fileStat.dev,
    ino: scan.fileStat.ino,
    size: scan.fileStat.size,
    mtime_ns: scan.fileStat.mtime_ns,
    ctime_ns: scan.fileStat.ctime_ns,
    boundary: scan.boundary,
    prefix_sha256: scan.prefix_sha256,
    last_tokens: file.last_tokens,
    last_new_tokens: file.last_new_tokens,
    month_tokens: file.month_tokens,
    month_new_tokens: file.month_new_tokens,
    as_of: file.as_of,
    day: file.day,
    day_tokens: file.day_tokens,
    day_new_tokens: file.day_new_tokens,
  };
}

export function readCodexMonthlyTokens(previous, nowSec = Math.floor(Date.now() / 1000), options = {}) {
  const sessionsDir = options.sessionsDir ?? DEFAULT_SESSIONS_DIR;
  const month = monthKey(nowSec);
  const day = dateKey(nowSec * 1000);
  const monthStart = monthStartMs(nowSec);
  const canResume = previous?.version === SCAN_VERSION && previous.month === month;
  const preservingLegacy = previous?.month === month && previous?.version !== SCAN_VERSION;
  const sameDay = canResume && previous.day === day;
  const state = canResume
    ? {
        ...previous,
        day,
        day_tokens: sameDay && typeof previous.day_tokens === 'number' && Number.isFinite(previous.day_tokens)
          ? Math.max(0, previous.day_tokens)
          : 0,
        day_new_tokens: sameDay && typeof previous.day_new_tokens === 'number'
          && Number.isFinite(previous.day_new_tokens)
          ? Math.max(0, previous.day_new_tokens)
          : 0,
        files: { ...(previous.files ?? {}) },
      }
    : {
        version: SCAN_VERSION,
        month,
        tokens: 0,
        new_tokens: 0,
        as_of: null,
        day,
        day_tokens: 0,
        day_new_tokens: 0,
        files: {},
      };
  const carried = (value) => (typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : 0);
  let total = carried(state.tokens);
  let newTotal = carried(state.new_tokens);
  let dayTotal = state.day_tokens;
  let dayNewTotal = state.day_new_tokens;
  let changed = !canResume || !sameDay;
  const errors = [];

  const paths = collectJsonlFiles(sessionsDir, {
    onError(path, error) {
      errors.push({ path, error: String(error?.message || error) });
    },
  });
  for (const path of paths) {
    try {
      options.beforeFile?.(path);
      const known = state.files[path];
      let candidate;
      let resumeHint = known;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let file;
          let candidateTotal;
          let candidateNewTotal;
          let candidateDayTotal;
          let candidateDayNewTotal;
          const scan = scanJsonlSnapshot(path, resumeHint, (line) => {
            const item = tokenCountFromLine(line);
            if (!item) return;
            // A rollout that forks or resumes another one opens with its parent's
            // running counter already in `total_token_usage`. That balance was
            // counted against the parent, so the opening record only contributes
            // what its own turn spent. A genuinely new rollout reports the same
            // value in both fields, which makes this a no-op for it.
            const increment = file.last_tokens === null
              ? Math.min(item.tokens, item.turn_tokens ?? item.tokens)
              : Math.max(0, item.tokens - file.last_tokens);
            const newIncrement = file.last_new_tokens === null
              ? Math.min(item.new_tokens, item.turn_new_tokens ?? item.new_tokens)
              : Math.max(0, item.new_tokens - file.last_new_tokens);
            file.last_tokens = item.tokens;
            file.last_new_tokens = item.new_tokens;
            if (item.timestampMs < monthStart || monthKey(Math.floor(item.timestampMs / 1000)) !== month) {
              return;
            }
            file.month_tokens += increment;
            file.month_new_tokens += newIncrement;
            candidateTotal += increment;
            candidateNewTotal += newIncrement;
            const itemDay = dateKey(item.timestampMs);
            if (file.as_of === null || itemDay > file.as_of) file.as_of = itemDay;
            if (itemDay === day) {
              file.day_tokens += increment;
              file.day_new_tokens += newIncrement;
              candidateDayTotal += increment;
              candidateDayNewTotal += newIncrement;
            }
          }, {
            beforeCommit: options.beforeCommit,
            shouldScan: (fileStat) => Boolean(known) || fileStat.mtimeMs >= monthStart,
            onStart(resume) {
              file = resume ? { ...newFileState(), ...resume } : newFileState();
              if (file.day !== day) {
                file.day = day;
                file.day_tokens = 0;
                file.day_new_tokens = 0;
              }
              candidateTotal = resume ? total : Math.max(0, total - (known?.month_tokens ?? 0));
              candidateNewTotal = resume
                ? newTotal
                : Math.max(0, newTotal - (known?.month_new_tokens ?? 0));
              candidateDayTotal = resume
                ? dayTotal
                : Math.max(0, dayTotal - (known?.day === day ? known.day_tokens ?? 0 : 0));
              candidateDayNewTotal = resume
                ? dayNewTotal
                : Math.max(0, dayNewTotal - (known?.day === day ? known.day_new_tokens ?? 0 : 0));
            },
          });
          candidate = scan.skipped
            ? null
            : scan.unchanged
              ? { unchanged: true }
              : {
                  scan,
                  file,
                  total: candidateTotal,
                  newTotal: candidateNewTotal,
                  dayTotal: candidateDayTotal,
                  dayNewTotal: candidateDayNewTotal,
                };
          break;
        } catch (error) {
          if (!(error instanceof JsonlSnapshotChangedError) || attempt > 0) throw error;
          resumeHint = null;
        }
      }
      if (!candidate || candidate.unchanged) continue;
      total = candidate.total;
      newTotal = candidate.newTotal;
      dayTotal = candidate.dayTotal;
      dayNewTotal = candidate.dayNewTotal;
      state.files[path] = descriptor(candidate.scan, candidate.file);
      if (!candidate.scan.resume || candidate.scan.offset !== candidate.scan.resume.offset) changed = true;
    } catch (error) {
      errors.push({ path, error: String(error?.message || error) });
    }
  }

  state.tokens = total;
  state.new_tokens = newTotal;
  state.day_tokens = dayTotal;
  state.day_new_tokens = dayNewTotal;
  state.as_of = Object.values(state.files).reduce((latest, file) => (
    typeof file?.as_of === 'string' && (latest === null || file.as_of > latest)
      ? file.as_of
      : latest
  ), null);

  // Keep the old raw checkpoint until a complete upgrade scan can supply its
  // uncached companion, rather than persisting a partial migration as zero.
  if (preservingLegacy && errors.length > 0) {
    const sameDay = previous.day === day;
    return {
      tokens: typeof previous.tokens === 'number' ? Math.max(0, previous.tokens) : 0,
      new_tokens: null,
      as_of: previous.as_of ?? null,
      day_tokens: sameDay && typeof previous.day_tokens === 'number'
        ? Math.max(0, previous.day_tokens)
        : null,
      day_new_tokens: null,
      state: previous,
      changed: false,
      partial: true,
      errors,
    };
  }

  return {
    tokens: state.tokens,
    new_tokens: state.new_tokens,
    as_of: state.as_of,
    day_tokens: state.day_tokens,
    day_new_tokens: state.day_new_tokens,
    state,
    changed,
    partial: errors.length > 0,
    errors,
  };
}
