import { monthKey } from './month.mjs';
import {
  collectJsonlFiles, JsonlSnapshotChangedError, scanJsonlSnapshot,
} from './jsonl-scan.mjs';
import { resolveClaudeProjectDirs } from './claude-dirs.mjs';
import { claudeUsageFromRecord } from './token-activity.mjs';

const SCAN_VERSION = 9;

// Every message contributes two figures, held together so one dedup decision
// governs both: [everything the provider counted, the part that was not a
// cached re-read]. See claudeUsageFromRecord for why both are worth keeping.
function pairTotals(entries) {
  const totals = new Map();
  if (!Array.isArray(entries)) return totals;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [id, value] = entry;
    if (Array.isArray(value)) totals.set(id, [Math.max(0, value[0] ?? 0), Math.max(0, value[1] ?? 0)]);
  }
  return totals;
}

function sumPairs(totals, index) {
  let sum = 0;
  for (const pair of totals.values()) sum += pair[index];
  return sum;
}

// One account's transcripts can live under a different config dir than another's,
// so every discovered root contributes to the same monthly total. Paths are
// absolute and deduplicated, which keeps per-file resume state unambiguous.
function collectTranscriptPaths(projectsDirs, errors) {
  const paths = [];
  const seen = new Set();
  for (const dir of projectsDirs) {
    for (const path of collectJsonlFiles(dir, {
      onError(path, error) {
        errors.push({ path, error: String(error?.message || error) });
      },
    })) {
      if (seen.has(path)) continue;
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}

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

export function readClaudeMonthlyTokens(previous, nowSec = Math.floor(Date.now() / 1000), options = {}) {
  const projectsDirs = resolveClaudeProjectDirs(options);
  const month = monthKey(nowSec);
  const day = dateKey(nowSec * 1000);
  const monthStart = monthStartMs(nowSec);
  const canResume = previous?.version === SCAN_VERSION
    && previous.month === month;
  const preservingLegacy = previous?.month === month && previous?.version !== SCAN_VERSION;
  const sameDay = canResume && previous.day === day;
  let changed = !canResume || !sameDay;
  const state = canResume
    ? {
        ...previous,
        day,
        today_items: sameDay && Array.isArray(previous.today_items) ? previous.today_items : [],
        files: { ...(previous.files ?? {}) },
      }
    : {
        version: SCAN_VERSION,
        month,
        transcript_tokens: 0,
        transcript_new_tokens: 0,
        transcript_as_of: null,
        items: [],
        day,
        today_transcript_tokens: 0,
        today_transcript_new_tokens: 0,
        today_items: [],
        files: {},
      };
  let totalsById = pairTotals(state.items);
  let todayTotalsById = pairTotals(state.today_items);
  const errors = [];

  const paths = collectTranscriptPaths(projectsDirs, errors);
  const existingPaths = new Set(paths);
  for (const path of Object.keys(state.files)) {
    if (!existingPaths.has(path)) {
      delete state.files[path];
      changed = true;
    }
  }

  for (const path of paths) {
    try {
      options.beforeFile?.(path);
      const known = state.files[path];
      let candidate;
      let resumeHint = known;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let candidateTotals;
          let candidateTodayTotals;
          let candidateAsOf;
          let candidateChanged;
          const scan = scanJsonlSnapshot(path, resumeHint, (line) => {
            if (!line.length || line.indexOf('"usage"') < 0
                || line.indexOf('"assistant"') < 0) return;
            let record;
            try { record = JSON.parse(line.toString('utf8')); } catch { return; }
            const item = claudeUsageFromRecord(record);
            if (!item || item.timestamp_ms < monthStart) return;
            if (monthKey(Math.floor(item.timestamp_ms / 1000)) !== month) return;

            const id = item.id == null
              ? String(record.uuid ?? `${path}:${item.timestamp_ms}`)
              : String(item.id);
            const pair = [item.tokens, item.new_tokens];
            const previousTotal = candidateTotals.get(id);
            let updated = false;
            if (previousTotal == null || item.tokens > previousTotal[0]) {
              candidateTotals.set(id, pair);
              candidateChanged = true;
              updated = true;
            }
            const itemDay = dateKey(item.timestamp_ms);
            if (itemDay === day) {
              const previousTodayTotal = candidateTodayTotals.get(id);
              if (previousTodayTotal == null || item.tokens > previousTodayTotal[0]) {
                candidateTodayTotals.set(id, pair);
                candidateChanged = true;
                updated = true;
              }
            }
            if (!updated) return;
            if (candidateAsOf === null || itemDay > candidateAsOf) candidateAsOf = itemDay;
          }, {
            beforeCommit: options.beforeCommit,
            shouldScan: (fileStat) => Boolean(known) || fileStat.mtimeMs >= monthStart,
            onStart() {
              candidateTotals = new Map(totalsById);
              candidateTodayTotals = new Map(todayTotalsById);
              candidateAsOf = state.transcript_as_of;
              candidateChanged = false;
            },
          });
          candidate = scan.skipped
            ? null
            : scan.unchanged
              ? { scan, unchanged: true }
              : {
                  scan,
                  totals: candidateTotals,
                  todayTotals: candidateTodayTotals,
                  asOf: candidateAsOf,
                  changed: candidateChanged,
                };
          break;
        } catch (error) {
          if (!(error instanceof JsonlSnapshotChangedError) || attempt > 0) throw error;
          resumeHint = null;
        }
      }
      if (!candidate) continue;
      if (candidate.unchanged) continue;
      const { scan } = candidate;
      totalsById = candidate.totals;
      todayTotalsById = candidate.todayTotals;
      state.transcript_as_of = candidate.asOf;
      if (candidate.changed) changed = true;
      state.files[path] = {
        offset: scan.offset,
        dev: scan.fileStat.dev,
        ino: scan.fileStat.ino,
        size: scan.fileStat.size,
        mtime_ns: scan.fileStat.mtime_ns,
        ctime_ns: scan.fileStat.ctime_ns,
        boundary: scan.boundary,
        prefix_sha256: scan.prefix_sha256,
      };
      if (!scan.resume || scan.offset !== scan.resume.offset) changed = true;
    } catch (error) {
      errors.push({ path, error: String(error.message || error) });
    }
  }

  state.items = [...totalsById];
  state.transcript_tokens = sumPairs(totalsById, 0);
  state.transcript_new_tokens = sumPairs(totalsById, 1);
  state.today_items = [...todayTotalsById];
  state.today_transcript_tokens = sumPairs(todayTotalsById, 0);
  state.today_transcript_new_tokens = sumPairs(todayTotalsById, 1);

  // A version upgrade must not turn a temporary read error into a saved zero.
  // Retain the older raw checkpoint and try the full migration again next poll;
  // it has no uncached column, so that value is deliberately pending meanwhile.
  if (preservingLegacy && errors.length > 0) {
    const sameDay = previous.day === day;
    return {
      tokens: typeof previous.transcript_tokens === 'number' ? Math.max(0, previous.transcript_tokens) : 0,
      new_tokens: null,
      as_of: previous.transcript_as_of ?? null,
      day_tokens: sameDay && typeof previous.today_transcript_tokens === 'number'
        ? Math.max(0, previous.today_transcript_tokens)
        : null,
      day_new_tokens: null,
      state: previous,
      changed: false,
      partial: true,
      errors,
    };
  }

  return {
    tokens: state.transcript_tokens,
    new_tokens: state.transcript_new_tokens,
    as_of: state.transcript_as_of,
    day_tokens: state.today_transcript_tokens,
    day_new_tokens: state.today_transcript_new_tokens,
    state,
    changed,
    partial: errors.length > 0,
    errors,
  };
}
