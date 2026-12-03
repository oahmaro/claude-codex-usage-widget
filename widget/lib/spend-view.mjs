import { formatTokenCount } from './format.mjs';

export const CHART_W = 308;
export const CHART_H = 112;

// Rolling windows. 6m is half a year; 1y is 365 days. The scan keeps the longest.
export const SPEND_RANGES = [
  { days: 7, label: '1w' },
  { days: 30, label: '30d' },
  { days: 90, label: '90d' },
  { days: 183, label: '6m' },
  { days: 365, label: '1y' },
];

export const SPEND_HISTORY_DAYS = SPEND_RANGES[SPEND_RANGES.length - 1].days;

export function spendWindowDays(days) {
  return SPEND_RANGES.some((range) => range.days === days) ? days : 30;
}

const AGENTS = ['claude', 'codex'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function groupInteger(value) {
  return String(Math.abs(Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Prepaid Codex credits are not dollars. OpenAI sells them at $20 per 500, and
// the Codex rate card divides to the same $0.04 against API list prices.
export const CODEX_CREDIT_USD = 0.04;

export function formatCodexCreditEstimate(credits) {
  if (typeof credits !== 'number' || !Number.isFinite(credits)) return null;
  return `~${formatUsd(Math.max(0, credits) * CODEX_CREDIT_USD)}`;
}

export function formatUsd(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—';
  const amount = Math.max(0, usd);
  if (amount >= 100) return `$${groupInteger(amount)}`;
  if (amount >= 10) return `$${Math.round(amount)}`;
  return `$${amount.toFixed(2)}`;
}

// Balances keep cents. A whole dollar at $10 or more drops the trailing zeros.
export function formatUsdExact(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—';
  const cents = Math.round(Math.max(0, usd) * 100) / 100;
  if (cents >= 10 && Math.abs(cents - Math.round(cents)) < 0.001) return `$${groupInteger(cents)}`;
  const [whole, frac] = cents.toFixed(2).split('.');
  return `$${groupInteger(Number(whole))}.${frac}`;
}

export function shortDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!match) return '';
  return `${MONTHS[Number(match[2]) - 1] || ''} ${Number(match[3])}`.trim();
}

function yearOf(iso) {
  const match = /^(\d{4})-/.exec(String(iso || ''));
  return match ? match[1] : '';
}

function dayLabel(iso, withYear) {
  const day = shortDay(iso);
  if (!day || !withYear) return day;
  const year = yearOf(iso);
  return year ? `${day}, ${year}` : day;
}

function spansYears(rows) {
  if (!rows.length) return false;
  return yearOf(rows[0].day) !== yearOf(rows[rows.length - 1].day);
}

function spanLabel(rows) {
  const withYear = spansYears(rows);
  return `${dayLabel(rows[0].day, withYear)} – ${dayLabel(rows[rows.length - 1].day, withYear)}`;
}

export function longDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!match) return '';
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return `${WEEKDAYS[date.getDay()]}, ${shortDay(iso)}`;
}

function emptyUsage() {
  return {
    usd: 0, tokens: 0, uncached: 0, cached: 0, cache_write: 0, output: 0, savings: 0,
  };
}

function addUsage(target, source) {
  if (!source) return;
  target.usd += source.usd || 0;
  target.tokens += source.tokens || 0;
  target.uncached += source.uncached || 0;
  target.cached += source.cached || 0;
  target.cache_write += source.cache_write || 0;
  target.output += source.output || 0;
  target.savings += source.savings || 0;
}

function metricOf(usage, metric) {
  return metric === 'tokens' ? usage.tokens : usage.usd;
}

function formatMetric(value, metric) {
  return metric === 'tokens' ? formatTokenCount(value) : formatUsd(value);
}

function visibleAgents(hidden, among = AGENTS) {
  const off = new Set(Array.isArray(hidden) ? hidden : []);
  const visible = among.filter((agent) => !off.has(agent));
  return visible.length ? visible : among.slice();
}

function niceMax(value) {
  if (value <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const fraction = value / pow;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * pow;
}

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function xOf(index, count) {
  if (count <= 1) return 0;
  return (index / (count - 1)) * (CHART_W - 2);
}

export function chartIndex(ratio, count) {
  if (count <= 1) return 0;
  const x = clamp(ratio, 0, 1) * CHART_W;
  let best = 0;
  let bestDist = Infinity;
  for (let index = 0; index < count; index += 1) {
    const dist = Math.abs(xOf(index, count) - x);
    if (dist < bestDist) {
      best = index;
      bestDist = dist;
    }
  }
  return best;
}

function smoothPath(points, y0, y1) {
  if (!points.length) return '';
  let path = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const p0 = points[Math.max(0, index - 1)];
    const p1 = points[index];
    const p2 = points[index + 1];
    const p3 = points[Math.min(points.length - 1, index + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clamp(p1.y + (p2.y - p0.y) / 6, y0, y1);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clamp(p2.y - (p3.y - p1.y) / 6, y0, y1);
    path += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return path;
}

export function chartGeometry(rows, metric, hidden) {
  const visible = visibleAgents(hidden);
  const height = CHART_H;
  const pad = 6;
  const plotTop = pad;
  const plotBottom = height - pad;
  let peak = 0;
  for (const agent of visible) {
    for (const row of rows) peak = Math.max(peak, metricOf(row[agent] || emptyUsage(), metric));
  }
  const max = niceMax(peak);
  const yOf = (value) => plotTop + (1 - (max > 0 ? value / max : 0)) * (plotBottom - plotTop);
  const baseline = plotBottom;
  // Larger area first, so the smaller series is painted on top of the shared scale.
  const bands = visible.map((agent) => {
    let agentPeak = 0;
    for (const row of rows) {
      agentPeak = Math.max(agentPeak, metricOf(row[agent] || emptyUsage(), metric));
    }
    const points = rows.map((row, pointIndex) => ({
      x: xOf(pointIndex, rows.length),
      y: yOf(metricOf(row[agent] || emptyUsage(), metric)),
    }));
    const line = smoothPath(points, plotTop + 2, plotBottom - 2);
    const last = points[points.length - 1];
    const first = points[0];
    const fill = points.length
      ? `${line} L ${last.x.toFixed(2)} ${baseline.toFixed(2)} L ${first.x.toFixed(2)} ${baseline.toFixed(2)} Z`
      : '';
    return { agent, peak: agentPeak, line, fill, points };
  }).sort((a, b) => b.peak - a.peak || a.agent.localeCompare(b.agent));
  const grid = [1 / 3, 2 / 3].map((fraction) => plotTop + (plotBottom - plotTop) * fraction);
  const ticks = rows.length >= 3
    ? [rows[0], rows[Math.floor(rows.length / 2)], rows[rows.length - 1]]
    : rows;
  const withYear = spansYears(rows);
  return {
    width: CHART_W,
    height,
    bands,
    grid,
    ticks: ticks.map((row) => ({ day: row.day, label: dayLabel(row.day, withYear) })),
    xOf: rows.map((_, index) => xOf(index, rows.length)),
  };
}

function ranked(items, metric, total) {
  return items
    .sort((a, b) => metricOf(b, metric) - metricOf(a, metric) || String(a.name).localeCompare(String(b.name)))
    .slice(0, 4)
    .map((item) => {
      const value = metricOf(item, metric);
      return {
        ...item,
        value,
        label: formatMetric(value, metric),
        share: total > 0 ? Math.round((100 * value) / total) : 0,
      };
    });
}

export function buildSpendView(payload, options = {}) {
  const metric = options.metric === 'tokens' ? 'tokens' : 'usd';
  const dayCount = spendWindowDays(options.days);
  const allDays = Array.isArray(payload?.days) ? payload.days : [];
  const rows = allDays.slice(-dayCount);
  // A service this Mac has never had set up has no place in the view at all.
  const absent = Array.isArray(options.absent) ? options.absent : [];
  const present = AGENTS.filter((agent) => !absent.includes(agent));
  const requested = Array.isArray(options.hidden)
    ? options.hidden.filter((agent) => present.includes(agent))
    : [];
  const shown = visibleAgents(requested, present.length ? present : AGENTS);
  const hidden = AGENTS.filter((agent) => !shown.includes(agent));
  const agents = { claude: emptyUsage(), codex: emptyUsage() };
  const all = emptyUsage();
  const modelMap = new Map();
  const projectMap = new Map();
  for (const row of rows) {
    for (const agent of AGENTS) addUsage(agents[agent], row[agent]);
    for (const agent of present) addUsage(all, row[agent]);
    for (const model of row.models || []) {
      if (absent.includes(model.agent)) continue;
      const key = `${model.agent}|${model.model}`;
      const current = modelMap.get(key) || {
        agent: model.agent, name: model.model, usd: 0, tokens: 0,
      };
      current.usd += model.usd || 0;
      current.tokens += model.tokens || 0;
      modelMap.set(key, current);
    }
    for (const project of row.projects || []) {
      const current = projectMap.get(project.name) || { name: project.name, usd: 0, tokens: 0 };
      current.usd += project.usd || 0;
      current.tokens += project.tokens || 0;
      projectMap.set(project.name, current);
    }
  }
  const total = metricOf(all, metric);
  const observedInput = all.uncached + all.cached + all.cache_write;
  const selected = rows.find((row) => row.day === options.selected) || null;
  const chart = chartGeometry(rows, metric, hidden);
  const heroValue = metric === 'tokens' ? all.tokens : all.usd;
  return {
    ok: payload?.ok === true && rows.length > 0,
    error: payload?.error || null,
    approximate: payload?.approximate === true,
    metric,
    dayCount,
    hidden: present.filter((agent) => !shown.includes(agent)),
    rows,
    selected,
    hero: formatMetric(heroValue, metric),
    star: metric === 'usd',
    note: metric === 'usd' ? '* if billed at full API rate' : 'input, cache and output',
    yours: metric === 'usd' ? 'Cost to you $0' : null,
    agents: present.map((agent) => ({
      key: agent,
      label: agent === 'claude' ? 'Claude' : 'Codex',
      value: formatMetric(metricOf(agents[agent], metric), metric),
      share: total > 0 ? Math.round((100 * metricOf(agents[agent], metric)) / total) : 0,
      off: !shown.includes(agent),
    })),
    chart,
    stats: {
      processed: formatTokenCount(all.tokens),
      cached: formatTokenCount(all.cached),
      cachedShare: observedInput > 0 ? Math.round((100 * all.cached) / observedInput) : 0,
      uncached: formatTokenCount(all.uncached),
      output: formatTokenCount(all.output),
      savings: formatUsd(all.savings),
      multiple: all.usd > 0 ? (all.savings / all.usd).toFixed(1) : '0.0',
    },
    models: ranked([...modelMap.values()], metric, total),
    projects: ranked([...projectMap.values()], metric, total),
    rangeLabel: rows.length ? spanLabel(rows) : '',
    footnote: rows.length
      ? `${spanLabel(rows)} · local session logs · API rates, not a bill`
      : '',
  };
}
