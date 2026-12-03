import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import {
  collectJsonlFiles, JsonlSnapshotChangedError, scanJsonlSnapshot,
} from './jsonl-scan.mjs';
import { resolveClaudeProjectDirs } from './claude-dirs.mjs';
import {
  cacheSavingsUsd, costUsd, displayModel, matchModelRate, PRICING_TABLE_UPDATED,
} from './pricing.mjs';
import {
  claudeSpendFromRecord, codexSpendFromRecord, dayKeyFromMs,
} from './spend-parse.mjs';
import { SPEND_HISTORY_DAYS } from './spend-view.mjs';

// 3: the kept window grew from 90 days to a year. A version-2 checkpoint has
// already dropped days 91–365, so the next read starts over and fills them back in.
const SCAN_VERSION = 3;
const WINDOW_DAYS = SPEND_HISTORY_DAYS;

function emptyBucket() {
  return {
    usd: 0, tokens: 0, uncached: 0, cached: 0, cache_write: 0, output: 0, savings: 0,
  };
}

function money(value) {
  return Math.round(value * 1e6) / 1e6;
}

function expand(raw) {
  if (!raw || typeof raw.t !== 'number') return null;
  if (typeof raw.uncached === 'number') return raw;
  return {
    t: raw.t,
    model: typeof raw.m === 'string' ? raw.m : 'unknown',
    project: typeof raw.p === 'string' ? raw.p : null,
    uncached: Number(raw.u) || 0,
    cached: Number(raw.c) || 0,
    w5: Number(raw.w5) || 0,
    w1: Number(raw.w1) || 0,
    output: Number(raw.o) || 0,
  };
}

function compact(entry) {
  return {
    t: entry.t,
    m: entry.model,
    p: entry.project,
    u: entry.uncached,
    c: entry.cached,
    w5: entry.w5,
    w1: entry.w1,
    o: entry.output,
  };
}

function addEntry(bucket, entry, rate) {
  const tokens = {
    uncached: entry.uncached,
    cached: entry.cached,
    cacheWrite5m: entry.w5,
    cacheWrite1h: entry.w1,
    output: entry.output,
  };
  const processed = tokens.uncached + tokens.cached + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.output;
  bucket.uncached += tokens.uncached;
  bucket.cached += tokens.cached;
  bucket.cache_write += tokens.cacheWrite5m + tokens.cacheWrite1h;
  bucket.output += tokens.output;
  bucket.tokens += processed;
  bucket.usd += costUsd(rate, tokens);
  bucket.savings += cacheSavingsUsd(rate, tokens);
  return { processed, usd: costUsd(rate, tokens), approximate: rate.approximate };
}

function finishBucket(bucket) {
  return {
    usd: money(bucket.usd),
    tokens: Math.round(bucket.tokens),
    uncached: Math.round(bucket.uncached),
    cached: Math.round(bucket.cached),
    cache_write: Math.round(bucket.cache_write),
    output: Math.round(bucket.output),
    savings: money(bucket.savings),
  };
}

function windowStartMs(nowSec) {
  const start = new Date(nowSec * 1000);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (WINDOW_DAYS - 1));
  return start.getTime();
}

function dayList(nowSec) {
  const days = [];
  const end = new Date(nowSec * 1000);
  end.setHours(0, 0, 0, 0);
  for (let offset = WINDOW_DAYS - 1; offset >= 0; offset -= 1) {
    const date = new Date(end);
    date.setDate(end.getDate() - offset);
    days.push(dayKeyFromMs(date.getTime()));
  }
  return days;
}

function blankBody(agent) {
  return {
    agent,
    messages: new Map(),
    turns: [],
    model: null,
    cwd: null,
    signature: null,
    lastTotal: null,
    anon: 0,
  };
}

function fileBody(agent, source) {
  const body = blankBody(agent);
  if (!source || source.agent !== agent) return body;
  if (Array.isArray(source.messages)) {
    for (const pair of source.messages) {
      const entry = expand(pair?.[1]);
      if (pair?.[0] && entry) body.messages.set(String(pair[0]), entry);
    }
  }
  if (Array.isArray(source.turns)) {
    body.turns = source.turns.map(expand).filter(Boolean);
  }
  if (typeof source.model === 'string') body.model = source.model;
  if (typeof source.cwd === 'string') body.cwd = source.cwd;
  if (typeof source.signature === 'string') body.signature = source.signature;
  if (typeof source.lastTotal === 'number' && Number.isFinite(source.lastTotal)) {
    body.lastTotal = source.lastTotal;
  }
  if (Number.isSafeInteger(source.anon) && source.anon >= 0) body.anon = source.anon;
  return body;
}

function cursorOf(scan) {
  return {
    offset: scan.offset,
    dev: scan.fileStat.dev,
    ino: scan.fileStat.ino,
    size: scan.fileStat.size,
    mtime_ns: scan.fileStat.mtime_ns,
    ctime_ns: scan.fileStat.ctime_ns,
    boundary: scan.boundary,
    prefix_sha256: scan.prefix_sha256,
  };
}

function serializeBody(body, cutoffMs) {
  const messages = [];
  for (const [key, entry] of body.messages) {
    if (entry && entry.t >= cutoffMs) messages.push([key, compact(entry)]);
  }
  return {
    agent: body.agent,
    messages,
    turns: body.turns.filter((entry) => entry && entry.t >= cutoffMs).map(compact),
    model: body.model,
    cwd: body.cwd,
    signature: body.signature,
    lastTotal: body.lastTotal,
    anon: body.anon,
  };
}

function pruneStored(file, cutoffMs) {
  const messages = Array.isArray(file.messages)
    ? file.messages.filter((pair) => pair?.[1]?.t >= cutoffMs)
    : [];
  const turns = Array.isArray(file.turns)
    ? file.turns.filter((entry) => entry?.t >= cutoffMs)
    : [];
  const changed = messages.length !== (file.messages?.length ?? 0)
    || turns.length !== (file.turns?.length ?? 0);
  return { file: { ...file, messages, turns }, changed };
}

function scanOne(path, known, cutoffMs, agent, handleLine, options) {
  let resumeHint = known;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      let body = null;
      const scan = scanJsonlSnapshot(path, resumeHint, (line) => {
        if (!body || !line.length) return;
        handleLine(line, body);
      }, {
        beforeCommit: options.beforeCommit,
        shouldScan: (fileStat) => Boolean(known) || fileStat.mtimeMs >= cutoffMs,
        onStart(resume) {
          body = fileBody(agent, resume);
        },
      });
      if (scan.skipped) return { skipped: true };
      if (scan.unchanged && known) {
        const pruned = pruneStored(known, cutoffMs);
        return { file: pruned.file, changed: pruned.changed };
      }
      return {
        file: { ...cursorOf(scan), ...serializeBody(body, cutoffMs) },
        changed: true,
      };
    } catch (error) {
      if (error instanceof JsonlSnapshotChangedError && attempt === 0) {
        resumeHint = null;
        continue;
      }
      throw error;
    }
  }
  return { skipped: true };
}

function scanAgentFiles({
  agent, paths, previousFiles, cutoffMs, handleLine, errors, options,
}) {
  const files = {};
  const vanished = [];
  const seen = new Set(paths);
  for (const path of Object.keys(previousFiles)) {
    if (previousFiles[path]?.agent === agent && !seen.has(path)) vanished.push(path);
  }
  let changed = vanished.length > 0;
  for (const path of paths) {
    const known = previousFiles[path]?.agent === agent ? previousFiles[path] : null;
    try {
      options.beforeFile?.(path);
      const scanned = scanOne(path, known, cutoffMs, agent, handleLine, options);
      if (scanned.skipped) continue;
      files[path] = scanned.file;
      if (scanned.changed) changed = true;
    } catch (error) {
      errors.push({ path, error: String(error?.message || error) });
      if (known) files[path] = known;
    }
  }
  return { files, vanished, changed };
}

// The same Claude message can sit in more than one transcript. The copy with
// the latest timestamp wins, and a tie goes to the later path.
function claudeWinners(files, cutoffMs) {
  const winners = new Map();
  for (const path of Object.keys(files).sort()) {
    const file = files[path];
    if (file?.agent !== 'claude' || !Array.isArray(file.messages)) continue;
    for (const pair of file.messages) {
      const entry = expand(pair?.[1]);
      if (!entry || entry.t < cutoffMs) continue;
      const rawKey = String(pair[0]);
      const key = rawKey.startsWith('anon:') ? `${path}\n${rawKey}` : rawKey;
      const current = winners.get(key);
      if (!current || entry.t > current.entry.t || (entry.t === current.entry.t && path > current.path)) {
        winners.set(key, { entry, path });
      }
    }
  }
  return winners;
}

// Claude Code deletes its own transcripts after `cleanupPeriodDays` (30 by
// default), so a year of spend cannot be re-read from disk. What a vanished file
// held is folded into one row per agent, day, model, and project. Rows keep
// tokens rather than dollars, so a later price change still applies to them.
function readFolded(previous, cutoffMs) {
  if (!Array.isArray(previous?.folded)) return [];
  return previous.folded.filter((row) => (
    (row?.a === 'claude' || row?.a === 'codex') && typeof row.t === 'number' && row.t >= cutoffMs
  ));
}

// A Claude message that a file still on disk also holds is left to that file.
function vanishedEntries(paths, previousFiles, liveFiles, cutoffMs) {
  const out = [];
  const gone = {};
  for (const path of paths) {
    const file = previousFiles[path];
    if (file.agent === 'claude') {
      gone[path] = file;
      continue;
    }
    if (!Array.isArray(file.turns)) continue;
    for (const turn of file.turns) {
      const entry = expand(turn);
      if (entry && entry.t >= cutoffMs) out.push({ agent: 'codex', entry });
    }
  }
  const live = claudeWinners(liveFiles, cutoffMs);
  for (const [key, { entry }] of claudeWinners(gone, cutoffMs)) {
    if (!live.has(key)) out.push({ agent: 'claude', entry });
  }
  return out;
}

function foldEntries(folded, additions) {
  const rows = new Map();
  const add = (agent, entry) => {
    const key = `${agent}\n${dayKeyFromMs(entry.t)}\n${entry.model}\n${entry.project ?? ''}`;
    const row = rows.get(key);
    if (!row) {
      rows.set(key, { a: agent, ...compact(entry) });
      return;
    }
    row.u += entry.uncached;
    row.c += entry.cached;
    row.w5 += entry.w5;
    row.w1 += entry.w1;
    row.o += entry.output;
  };
  for (const row of folded) add(row.a, expand(row));
  for (const { agent, entry } of additions) add(agent, entry);
  return [...rows.values()];
}

function applyClaudeLine(line, body) {
  if (line.indexOf('"assistant"') < 0) return;
  let record;
  try { record = JSON.parse(line.toString('utf8')); } catch { return; }
  const entry = claudeSpendFromRecord(record);
  if (!entry) return;
  const key = entry.key || `anon:${body.anon += 1}`;
  delete entry.key;
  body.messages.set(key, entry);
}

function applyCodexLine(line, body) {
  if (line.indexOf('"token_count"') < 0
      && line.indexOf('"turn_context"') < 0
      && line.indexOf('"session_meta"') < 0) return;
  let record;
  try { record = JSON.parse(line.toString('utf8')); } catch { return; }
  const parsed = codexSpendFromRecord(record, {
    model: body.model,
    cwd: body.cwd,
    signature: body.signature,
    lastTotal: body.lastTotal,
  });
  body.model = parsed.context.model;
  body.cwd = parsed.context.cwd;
  body.signature = parsed.context.signature;
  body.lastTotal = parsed.context.lastTotal;
  if (parsed.entry) body.turns.push(parsed.entry);
}

function failedPayload(error) {
  return {
    ok: false,
    stale: false,
    error: String(error?.message || error),
    pricing_as_of: PRICING_TABLE_UPDATED,
    approximate: false,
    days: [],
  };
}

export function buildSpendPayload(files, nowSec, folded = []) {
  const cutoffMs = windowStartMs(nowSec);
  const days = dayList(nowSec);
  const byDay = new Map(days.map((day) => [day, {
    claude: emptyBucket(),
    codex: emptyBucket(),
    models: new Map(),
    projects: new Map(),
  }]));
  let approximate = false;

  const paths = Object.keys(files).sort();
  const claudeWinner = claudeWinners(files, cutoffMs);

  const consume = (agent, entry) => {
    if (!entry || entry.t < cutoffMs) return;
    const processed = entry.uncached + entry.cached + entry.w5 + entry.w1 + entry.output;
    if (processed <= 0) return;
    const day = dayKeyFromMs(entry.t);
    const slot = byDay.get(day);
    if (!slot) return;
    const rate = matchModelRate(agent, entry.model);
    const added = addEntry(slot[agent], entry, rate);
    if (added.approximate) approximate = true;
    const modelName = displayModel(entry.model);
    const modelKey = `${agent}|${modelName}`;
    const model = slot.models.get(modelKey) || { agent, model: modelName, usd: 0, tokens: 0 };
    model.usd += added.usd;
    model.tokens += added.processed;
    slot.models.set(modelKey, model);
    const projectName = entry.project || 'unknown';
    const project = slot.projects.get(projectName) || { name: projectName, usd: 0, tokens: 0 };
    project.usd += added.usd;
    project.tokens += added.processed;
    slot.projects.set(projectName, project);
  };

  for (const winner of claudeWinner.values()) consume('claude', winner.entry);
  for (const path of paths) {
    const file = files[path];
    if (file?.agent !== 'codex' || !Array.isArray(file.turns)) continue;
    for (const turn of file.turns) consume('codex', expand(turn));
  }
  for (const row of folded) consume(row.a, expand(row));

  return {
    ok: true,
    stale: false,
    error: null,
    pricing_as_of: PRICING_TABLE_UPDATED,
    approximate,
    days: days.map((day) => {
      const slot = byDay.get(day);
      return {
        day,
        claude: finishBucket(slot.claude),
        codex: finishBucket(slot.codex),
        models: [...slot.models.values()].map((row) => ({
          ...row, usd: money(row.usd), tokens: Math.round(row.tokens),
        })),
        projects: [...slot.projects.values()].map((row) => ({
          ...row, usd: money(row.usd), tokens: Math.round(row.tokens),
        })),
      };
    }),
  };
}

function codexSessionsDir(options) {
  if (typeof options.sessionsDir === 'string') return options.sessionsDir;
  const override = options.env?.CODEX_HOME ?? process.env.CODEX_HOME;
  if (typeof override === 'string' && override.trim()) return join(override.trim(), 'sessions');
  return join(options.home ?? homedir(), '.codex', 'sessions');
}

export function readSpendHistory(previous, nowSec = Math.floor(Date.now() / 1000), options = {}) {
  try {
    const cutoffMs = windowStartMs(nowSec);
    const canResume = previous?.version === SCAN_VERSION;
    const previousFiles = canResume && previous.files && typeof previous.files === 'object'
      ? previous.files
      : {};
    const errors = [];
    const unlisted = [];
    const listing = {
      onError(path, error) {
        unlisted.push(path);
        errors.push({ path, error: String(error?.message || error) });
      },
    };
    const claudePaths = [];
    for (const dir of resolveClaudeProjectDirs(options)) {
      claudePaths.push(...collectJsonlFiles(dir, listing));
    }
    const codexPaths = collectJsonlFiles(codexSessionsDir(options), listing);

    const claude = scanAgentFiles({
      agent: 'claude',
      paths: claudePaths,
      previousFiles,
      cutoffMs,
      errors,
      options,
      handleLine: applyClaudeLine,
    });
    const codex = scanAgentFiles({
      agent: 'codex',
      paths: codexPaths,
      previousFiles,
      cutoffMs,
      errors,
      options,
      handleLine: applyCodexLine,
    });

    const files = { ...claude.files, ...codex.files };
    // A file under a folder that could not be listed may still be there. It is
    // kept as it was: folding it now would count it twice once the folder reads again.
    const vanished = [];
    for (const path of [...claude.vanished, ...codex.vanished]) {
      if (unlisted.some((dir) => path.startsWith(`${dir}${sep}`))) {
        files[path] = pruneStored(previousFiles[path], cutoffMs).file;
      } else {
        vanished.push(path);
      }
    }
    // Folded rows are final token counts, so they outlive a SCAN_VERSION bump:
    // their transcripts are gone and cannot be read again.
    const previousFolded = readFolded(previous, cutoffMs);
    const folded = vanished.length
      ? foldEntries(previousFolded, vanishedEntries(vanished, previousFiles, files, cutoffMs))
      : previousFolded;
    const payload = buildSpendPayload(files, nowSec, folded);
    if (errors.length) {
      payload.stale = true;
      payload.error = `${errors.length} transcript file(s) could not be read`;
    }
    return {
      payload,
      state: { version: SCAN_VERSION, files, folded },
      changed: !canResume || claude.changed || codex.changed
        || folded.length !== (Array.isArray(previous?.folded) ? previous.folded.length : 0),
      partial: errors.length > 0,
      errors,
    };
  } catch (error) {
    return {
      payload: failedPayload(error),
      state: previous?.version === SCAN_VERSION ? previous : null,
      changed: false,
      partial: false,
      errors: [{ path: null, error: String(error?.message || error) }],
    };
  }
}
