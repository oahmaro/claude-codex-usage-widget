import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import * as formatModule from '../widget/lib/format.mjs';
import * as spendViewModule from '../widget/lib/spend-view.mjs';

const source = readFileSync(new URL('../widget/index.jsx', import.meta.url), 'utf8');

let widgetModule;
function loadWidget() {
  if (widgetModule) return widgetModule;
  const result = transformSync(source, {
    loader: 'jsx',
    format: 'cjs',
    jsx: 'transform',
  });
  const React = {
    createElement(type, props, ...children) {
      const elementProps = { ...(props ?? {}) };
      if (children.length === 1) [elementProps.children] = children;
      if (children.length > 1) elementProps.children = children;
      return typeof type === 'function'
        ? type(elementProps)
        : { type, props: elementProps };
    },
  };
  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (specifier === './lib/format.mjs') return formatModule;
    if (specifier === './lib/spend-view.mjs') return spendViewModule;
    throw new Error(`unexpected widget dependency: ${specifier}`);
  };
  new Function('exports', 'module', 'require', 'React', result.code)(
    module.exports,
    module,
    localRequire,
    React,
  );
  widgetModule = module.exports;
  return widgetModule;
}

function renderWidget(output, extra = {}) {
  const { dispatch, ...state } = extra;
  return loadWidget().render({ output: JSON.stringify(output), ...state }, dispatch);
}

function elementText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(elementText).join('');
  return elementText(node.props?.children);
}

// The rendered widget is a plain { type, props } tree; parts are found by the
// class they carry, in document order.
function findAll(node, predicate, found = []) {
  if (node == null || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  if (predicate(node)) found.push(node);
  return findAll(node.props?.children, predicate, found);
}
const classesOf = (node) => String(node?.props?.className ?? '').split(/\s+/).filter(Boolean);
const byClass = (root, name) => findAll(root, (node) => classesOf(node).includes(name));
function oneByClass(root, name) {
  const found = byClass(root, name);
  assert.equal(found.length, 1, `expected exactly one .${name}, found ${found.length}`);
  return found[0];
}
const textOf = (root, name) => elementText(oneByClass(root, name));

const columnsOf = (rendered) => byClass(rendered, 'ccu-column');
const columnNamed = (rendered, title) => {
  const column = columnsOf(rendered).find((candidate) => textOf(candidate, 'ccu-name') === title);
  assert.ok(column, `no ${title} column`);
  return column;
};
const metersOf = (column) => byClass(column, 'ccu-meter');
const meterLabel = (meter) => textOf(meter, 'ccu-meter-label');
const levelOf = (meter) => classesOf(meter).find((name) => name.startsWith('ccu-level-'));
const noticesOf = (rendered) => byClass(rendered, 'ccu-notice').map((notice) => ({
  text: textOf(notice, 'ccu-notice-text'),
  detail: byClass(notice, 'ccu-notice-detail').map(elementText)[0] ?? null,
}));
const totalsOf = (rendered) => byClass(rendered, 'ccu-total').map((total) => ({
  label: textOf(total, 'ccu-total-label'),
  value: textOf(total, 'ccu-total-value'),
  title: total.props.title,
}));
const appRowsOf = (rendered) => byClass(rendered, 'ccu-app');
const segmentWidths = (rendered) => byClass(rendered, 'ccu-stack-segment').map((s) => s.props.style.width);
// For tests written for a card with the 5-hour row hidden.
const FIVE_HOUR_OFF = { settings: { fiveHour: false, animations: false } };

const PLAN_BAR = { key: 'weekly', label: 'Weekly', percent: 42, resets_at: null };
const NO_PLAN_BARS = [
  { key: 'session', label: 'Session', percent: null, resets_at: null },
  { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
];

test('native app refreshes every thirty seconds without a retired host contract', () => {
  assert.match(source, /^export const refreshFrequency = 30000;$/m);
  assert.doesNotMatch(source, /^export const command\s*=/m);
  for (const name of [['über', 'sicht'], ['ueber', 'sicht'], ['uber', 'sicht']]
    .map((parts) => parts.join(''))) {
    assert.doesNotMatch(source, new RegExp(name, 'i'));
  }
  assert.doesNotMatch(source, /v22\.14\.0/);
  assert.doesNotMatch(source, /\.local\/bin\/node/);
});

test('widget stacks the weekly headline, the provider columns, then the activity tray', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  const zones = findAll(rendered, (node) => ['ccu-weekly', 'ccu-columns', 'ccu-tray']
    .some((name) => classesOf(node).includes(name)));

  assert.deepEqual(zones.map((node) => classesOf(node)[0]), ['ccu-weekly', 'ccu-columns', 'ccu-tray']);
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Claude', 'Codex']);
  assert.equal(oneByClass(rendered, 'ccu-columns').props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))');
});

test('widget JSX compiles with the project esbuild toolchain', () => {
  const result = transformSync(source, {
    loader: 'jsx',
    format: 'cjs',
    jsx: 'transform',
  });

  assert.equal(typeof result.code, 'string');
  assert.ok(result.code.length > 0);
});

// Both blocks are stale AND rate limited, so each provider's presentation is
// pinned by what it renders rather than by how the JSX happens to be written.
test('a rate limit and a stale reading each get their own notice row', () => {
  const retryAt = Date.now() / 1000 + 299;
  const rendered = renderWidget({
    claude: { ok: true, stale: true, error_status: 429, retry_at: retryAt, bars: [PLAN_BAR] },
    codex: { ok: true, stale: true, error_status: 429, retry_at: retryAt, bars: [PLAN_BAR] },
  });

  assert.deepEqual(noticesOf(rendered), [
    { text: 'Claude is rate limited', detail: 'retry 5m' },
    { text: 'Codex data is stale', detail: null },
  ]);
  // Only Codex dims bars that went stale.
  assert.equal(metersOf(columnNamed(rendered, 'Claude'))[0].props.style.opacity, 1);
  assert.equal(metersOf(columnNamed(rendered, 'Codex'))[0].props.style.opacity, 0.45);
});

test('an expired Claude login says to open Claude Code and how old its bars are', () => {
  const rendered = renderWidget({
    claude: {
      ok: true,
      stale: true,
      error: 'claude token expired — re-auth',
      last_read_at: Date.now() / 1000 - 2 * 3600 - 60,
      bars: [PLAN_BAR],
    },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  assert.deepEqual(noticesOf(rendered), [
    { text: 'Claude login expired · open Claude Code', detail: 'read 2h ago' },
  ]);
  assert.equal(metersOf(columnNamed(rendered, 'Claude'))[0].props.style.opacity, 1);
});

test('a current reading shows no notice row', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  assert.equal(byClass(rendered, 'ccu-notices').length, 0);
});

test('a rate-limited Claude with no cached bars explains itself in place of the bars', () => {
  const retryAt = Date.now() / 1000 + 299;
  const rendered = renderWidget({
    claude: { ok: false, stale: false, error_status: 429, retry_at: retryAt, bars: [] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  assert.equal(textOf(columnNamed(rendered, 'Claude'), 'ccu-empty'), 'rate limited · retry in 5m');
  assert.deepEqual(noticesOf(rendered), []);
});

test('the provider columns name their signed-in accounts', () => {
  const onApi = renderWidget({
    claude: { ok: true, stale: false, account: 'API', bars: NO_PLAN_BARS },
    codex: { ok: true, stale: false, account: 'PRO', bars: [] },
  });
  assert.equal(textOf(columnNamed(onApi, 'Claude'), 'ccu-account'), 'API');
  assert.equal(textOf(columnNamed(onApi, 'Codex'), 'ccu-account'), 'PRO');

  // The stale status moved to its own row, so the account stands alone.
  const stalePlan = renderWidget({
    claude: { ok: true, stale: true, account: 'MAX', bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [] },
  });
  assert.equal(textOf(columnNamed(stalePlan, 'Claude'), 'ccu-account'), 'MAX');
  assert.deepEqual(noticesOf(stalePlan), [{ text: 'Claude data is stale', detail: null }]);

  const untagged = renderWidget({
    claude: { ok: true, stale: false, bars: NO_PLAN_BARS },
    codex: { ok: true, stale: false, bars: [] },
  });
  assert.equal(textOf(columnNamed(untagged, 'Claude'), 'ccu-account'), '');
});

test('a bar with no reported plan shows an em dash and leaves its track empty', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, account: 'API', bars: NO_PLAN_BARS },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 0, resets_at: null }] },
  });
  const claudeMeter = metersOf(columnNamed(rendered, 'Claude'))[0];
  const value = oneByClass(claudeMeter, 'ccu-meter-value');

  assert.equal(elementText(value), '—');
  assert.equal(value.props.title, 'this account has no plan limits to report');
  assert.equal(byClass(claudeMeter, 'ccu-fill').length, 0);

  const codexMeter = metersOf(columnNamed(rendered, 'Codex'))[0];
  assert.equal(textOf(codexMeter, 'ccu-meter-value'), '0%');
  assert.equal(oneByClass(codexMeter, 'ccu-meter-value').props.title, undefined);
  assert.equal(oneByClass(codexMeter, 'ccu-fill').props.style.width, '0%');
});

test('each limit bar takes the level for how close it is to its limit', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [
        { key: 'session', label: 'Session', percent: 20, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 60, resets_at: null },
      ],
    },
    codex: {
      ok: true, stale: false,
      bars: [
        { key: '5h', label: '5-hour', percent: 86, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: null, resets_at: null },
      ],
    },
  }, FIVE_HOUR_OFF);

  assert.deepEqual(metersOf(columnNamed(rendered, 'Claude')).map(levelOf), ['ccu-level-warn']);
  assert.deepEqual(metersOf(columnNamed(rendered, 'Codex')).map(levelOf), ['ccu-level-none']);
});

test('Weekly combined omits an account that reports no plan instead of counting it as zero', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, account: 'API', bars: NO_PLAN_BARS },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 40, resets_at: null }] },
  });

  assert.equal(textOf(rendered, 'ccu-hero-value'), '20%');
  assert.equal(textOf(rendered, 'ccu-hero-label'), 'Weekly combined');
  // An empty Claude share draws nothing, rather than a gap at the start of the track.
  assert.deepEqual(segmentWidths(rendered), ['20%']);
  assert.equal(oneByClass(rendered, 'ccu-stack-segment').props.style.background, 'var(--ccu-codex)');
});

test('the scoped model bar stays visible when its usage is zero', () => {
  const idle = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [PLAN_BAR, { key: 'top', label: 'Fable', percent: 0, resets_at: null }],
    },
    codex: { ok: true, stale: false, bars: [] },
  });
  const idleMeters = metersOf(columnNamed(idle, 'Claude'));
  assert.equal(idleMeters.length, 2);
  assert.equal(meterLabel(idleMeters[1]), 'Fable');
  assert.equal(textOf(idleMeters[1], 'ccu-meter-value'), '0%');

  const used = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [PLAN_BAR, { key: 'top', label: 'Fable', percent: 23, resets_at: null }],
    },
    codex: { ok: true, stale: false, bars: [] },
  });
  const meters = metersOf(columnNamed(used, 'Claude'));
  assert.equal(meters.length, 2);
  assert.equal(meterLabel(meters[1]), 'Fable');
});

test('Activity shows a combined monthly total only when both providers reported', () => {
  const both = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    token_activity: {
      month: '2026-08',
      claude: { ok: true, month: '2026-08', tokens: 8_000_000_000, new_tokens: 8_000_000_000, as_of: '2026-08-07', scope: 'local' },
      codex: { ok: true, month: '2026-08', tokens: 4_000_000_000, new_tokens: 4_000_000_000, as_of: '2026-08-05', scope: 'account' },
    },
  });
  assert.deepEqual(totalsOf(both), [{
    label: 'August',
    value: '12B',
    title: '12,000,000,000 tokens this month that were not served from cache · 12,000,000,000 including cached re-reads',
  }]);

  const partial = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    token_activity: {
      month: '2026-08',
      claude: { ok: true, month: '2026-08', tokens: 8_000_000_000, new_tokens: 8_000_000_000, as_of: '2026-08-07', scope: 'local' },
      codex: { ok: false, tokens: null, scope: 'account', error: 'daily bucket pending' },
    },
  });
  // A total that silently omitted Codex would read as authoritative.
  assert.deepEqual(totalsOf(partial), []);
});

test('Activity shows a combined daily total when both providers reported today', () => {
  const rendered = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    token_activity: {
      month: '2026-08',
      day: '2026-08-07',
      claude: {
        ok: true, month: '2026-08', day: '2026-08-07', tokens: 8_000_000_000,
        new_tokens: 8_000_000_000, day_tokens: 800_000_000, day_new_tokens: 800_000_000,
        as_of: '2026-08-07', scope: 'local',
      },
      codex: {
        ok: true, month: '2026-08', day: '2026-08-07', tokens: 4_000_000_000,
        new_tokens: 4_000_000_000, day_tokens: 400_000_000, day_new_tokens: 400_000_000,
        as_of: '2026-08-07', scope: 'account',
      },
    },
  });

  assert.deepEqual(totalsOf(rendered).map(({ label, value }) => ({ label, value })), [
    { label: 'Today', value: '1.2B' },
    { label: 'August', value: '12B' },
  ]);
});

test('Activity shows each provider uncached monthly usage beside its live activity', () => {
  const rendered = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    live_sessions: {
      active_sessions: 2,
      active_window_seconds: 900,
      window_tokens: 30_000_000,
      window_new_tokens: 300_000,
      claude: {
        ok: true, window_tokens: 10_000_000, window_new_tokens: 100_000,
        active_sessions: 1, delta_tokens: 0,
      },
      codex: {
        ok: true, window_tokens: 20_000_000, window_new_tokens: 200_000,
        active_sessions: 1, delta_tokens: 0,
      },
    },
    token_activity: {
      month: '2026-08',
      claude: {
        ok: true, month: '2026-08', tokens: 20_100_000_000, new_tokens: 465_700_000,
        as_of: '2026-08-23', scope: 'local',
      },
      codex: {
        ok: true, month: '2026-08', tokens: 16_300_000_000, new_tokens: 967_000_000,
        as_of: '2026-08-23', scope: 'account',
      },
    },
  });

  assert.deepEqual(totalsOf(rendered).map(({ label, value }) => ({ label, value })), [
    { label: 'August', value: '1.4B' },
  ]);
  assert.equal(textOf(rendered, 'ccu-live-window'), 'last 15 min');
  assert.equal(textOf(rendered, 'ccu-live-total'), '300K');
  assert.deepEqual(appRowsOf(rendered).map((row) => ({
    name: textOf(row, 'ccu-app-name'),
    detail: textOf(row, 'ccu-app-detail'),
    value: textOf(row, 'ccu-app-value'),
  })), [
    { name: 'Claude', detail: '1 active · Aug 465.7M', value: '100K' },
    { name: 'Codex', detail: '1 active · Aug 967M', value: '200K' },
  ]);
  assert.doesNotMatch(elementText(oneByClass(rendered, 'ccu-tray')), /20\.1B|16\.3B|10M|20M|30M/);
  const claudeText = oneByClass(appRowsOf(rendered)[0], 'ccu-app-text');
  assert.match(claudeText.props.title, /10,000,000 tokens including cached re-reads in the last 15 min/);
});

test('Activity says idle when no session is running', () => {
  const rendered = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    live_sessions: {
      active_sessions: 0,
      active_window_seconds: 900,
      claude: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
      codex: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
    },
  });
  assert.equal(textOf(rendered, 'ccu-live-total'), 'Idle');
});

test('Activity labels unavailable current-month usage as pending without leaking scope', () => {
  const rendered = renderWidget({
    claude: { bars: [] },
    codex: { bars: [] },
    token_activity: {
      month: '2026-08',
      claude: { ok: true, month: '2026-08', tokens: 0, as_of: '2026-08-01', scope: 'local' },
      codex: {
        ok: true, stale: true, month: '2026-08', tokens: 0, as_of: null,
        scope: 'account', error: 'no daily bucket for 2026-08',
      },
    },
  });
  const codexRow = appRowsOf(rendered)[1];

  assert.match(textOf(codexRow, 'ccu-app-detail'), /Aug pending/);
  assert.doesNotMatch(elementText(codexRow), /account|local/);
  assert.equal(textOf(codexRow, 'ccu-app-value'), '—');
});

test('Weekly is the first row even when Claude still reports a session limit', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [
        { key: 'session', label: 'Session', percent: 20, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 95, resets_at: null },
      ],
    },
    // Codex reports no 5-hour window at all.
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 100, resets_at: null }] },
  }, FIVE_HOUR_OFF);
  const claudeRows = metersOf(columnNamed(rendered, 'Claude'));
  const codexRows = metersOf(columnNamed(rendered, 'Codex'));

  assert.deepEqual(claudeRows.map(meterLabel), ['Weekly']);
  assert.deepEqual(codexRows.map(meterLabel), ['Weekly']);
  assert.equal(codexRows[0].props.style.visibility, undefined);
});

test('weekly-only readings leave no empty row above Weekly', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 95, resets_at: null }] },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 100, resets_at: null }] },
  });
  assert.equal(metersOf(columnNamed(rendered, 'Claude')).length, 1);
  const codexRows = metersOf(columnNamed(rendered, 'Codex'));
  assert.equal(codexRows.length, 1);
  assert.equal(codexRows[0].props.style.visibility, undefined);
});

test('session and 5-hour limits stay hidden when older readings still include them', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [
        { key: 'session', label: 'Session', percent: 20, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 95, resets_at: null },
      ],
    },
    codex: {
      ok: true, stale: false,
      bars: [
        { key: '5h', label: '5-hour', percent: 58, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 100, resets_at: null },
      ],
    },
  }, FIVE_HOUR_OFF);
  assert.deepEqual(metersOf(columnNamed(rendered, 'Claude')).map(meterLabel), ['Weekly']);
  assert.deepEqual(metersOf(columnNamed(rendered, 'Codex')).map(meterLabel), ['Weekly']);
});

test('a missing Claude login and a missing Codex CLI show setup lines', () => {
  const rendered = renderWidget({
    claude: { ok: false, stale: false, error: 'claude token expired — re-auth', bars: [] },
    codex: { ok: false, stale: false, error: 'app-server: spawn codex ENOENT; disk: missing', bars: [] },
  });
  assert.equal(textOf(columnNamed(rendered, 'Claude'), 'ccu-empty'), 'Open Claude Code to refresh');
  assert.equal(textOf(columnNamed(rendered, 'Codex'), 'ccu-empty'), 'Install the Codex CLI and sign in');
});

test('a hidden session limit leaves unavailable columns without an empty reserved row', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [{ key: 'session', label: 'Session', percent: 20, resets_at: null }],
    },
    codex: { ok: false, stale: false, error: 'unavailable', bars: [] },
  }, FIVE_HOUR_OFF);
  const codex = columnNamed(rendered, 'Codex');
  assert.equal(metersOf(columnNamed(rendered, 'Claude')).length, 0);
  assert.equal(metersOf(codex).length, 0);
  assert.equal(textOf(codex, 'ccu-empty'), 'unavailable');
});

test('Codex shows a compact +count pill for banked resets', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: {
      ok: true, stale: false, bars: [PLAN_BAR],
      resets: { available: 1, expires_at: Date.now() / 1000 + 26 * 86400 + 4 * 3600 + 120, title: 'Full reset' },
    },
  });
  const pill = oneByClass(columnNamed(rendered, 'Codex'), 'ccu-reset');
  const lines = byClass(oneByClass(pill, 'ccu-reset-tip'), 'ccu-reset-line');

  assert.equal(textOf(pill, 'ccu-reset-count'), '+1');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].props.children[0].type, 'svg');
  assert.match(elementText(lines[0]), /Full reset/);
  assert.match(elementText(lines[0]), /in 26d 4h/);
  assert.equal(byClass(columnNamed(rendered, 'Claude'), 'ccu-reset').length, 0);
});

test('the resets popover opens from state, which is how the desktop app drives it', () => {
  const output = {
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: {
      ok: true, stale: false, bars: [PLAN_BAR],
      resets: { available: 1, expires_at: Date.now() / 1000 + 86400, title: 'Full reset' },
    },
  };
  const pillOf = (rendered) => oneByClass(columnNamed(rendered, 'Codex'), 'ccu-reset');

  assert.equal(loadWidget().initialState.openReset, null);
  assert.equal(pillOf(renderWidget(output)).props['data-reset'], 'codex');
  assert.ok(!classesOf(pillOf(renderWidget(output))).includes('is-open'));
  assert.ok(classesOf(pillOf(renderWidget(output, { openReset: 'codex' }))).includes('is-open'));
});

const CLAUDE_RESETS = {
  available: 1,
  expires_at: Date.now() / 1000 + 13 * 86400 + 3 * 3600 + 120,
  title: 'Full reset',
  credits: [{ expires_at: Date.now() / 1000 + 13 * 86400 + 3 * 3600 + 120, title: 'Full reset' }],
};

test('Claude shows its limit resets in a pill of its own colour', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR], resets: CLAUDE_RESETS },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  const pill = oneByClass(columnNamed(rendered, 'Claude'), 'ccu-reset');
  const lines = byClass(oneByClass(pill, 'ccu-reset-tip'), 'ccu-reset-line');

  assert.equal(textOf(pill, 'ccu-reset-count'), '+1');
  assert.equal(lines.length, 1);
  assert.match(elementText(lines[0]), /^Full reset · .* · in 13d 3h$/);
  assert.equal(pill.props['data-reset'], 'claude');
  assert.equal(pill.props['data-group'], 'claude');
  assert.equal(pill.props.style['--ccu-reset-hue'], 'var(--ccu-claude)');
  assert.equal(byClass(columnNamed(rendered, 'Codex'), 'ccu-reset').length, 0);
});

test('only the resets pill under the pointer opens its popover', () => {
  const output = {
    claude: { ok: true, stale: false, bars: [PLAN_BAR], resets: CLAUDE_RESETS },
    codex: {
      ok: true, stale: false, bars: [PLAN_BAR],
      resets: { available: 2, expires_at: Date.now() / 1000 + 86400, title: 'Full reset' },
    },
  };
  const openPills = (openReset) => byClass(renderWidget(output, { openReset }), 'ccu-reset')
    .filter((pill) => classesOf(pill).includes('is-open'))
    .map((pill) => pill.props['data-reset']);

  assert.deepEqual(openPills('claude'), ['claude']);
  assert.deepEqual(openPills('codex'), ['codex']);
  assert.deepEqual(openPills(null), []);
});

// The desktop app hands over whatever element is under the pointer.
test('the pill under the pointer is named by its data-reset', () => {
  const { resetUnderPointer } = loadWidget();
  const inside = (reset) => ({
    closest: (selector) => (selector === '.ccu-reset' ? { dataset: { reset } } : null),
  });
  assert.equal(resetUnderPointer(inside('claude-1')), 'claude-1');
  assert.equal(resetUnderPointer({ closest: () => null }), null);
  assert.equal(resetUnderPointer(null), null);
});

// The app's card is a picture of a page whose own hover state can be stale, so
// there the popover follows the pointer the app reports and nothing else.
test('the page hover opens the resets popover only outside the desktop app', () => {
  const page = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  assert.match(page, /<html class="ccu-app">/);
  assert.match(source, /\.ccu-reset\.is-open \.ccu-reset-tip/);
  assert.match(source, /:root:not\(\.ccu-app\) \.ccu-reset:hover \.ccu-reset-tip/);
  assert.doesNotMatch(source, /^\s*\.ccu-reset:hover/m);
});

test('Codex hides the resets pill when none are available', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR], resets: { available: 0, expires_at: null } },
  });
  assert.equal(byClass(columnNamed(rendered, 'Codex'), 'ccu-reset').length, 0);
});

// ── a dropped Claude subscription ────────────────────────────────────────────
const DORMANT_CLAUDE = { ok: true, stale: false, dormant: true, bars: NO_PLAN_BARS };
const CODEX_WEEKLY = { key: 'weekly', label: 'Weekly', percent: 60, resets_at: null };

test('a dormant Claude leaves one full-width Codex column', () => {
  const rendered = renderWidget({
    claude: DORMANT_CLAUDE,
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  });

  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Codex']);
  assert.equal(oneByClass(rendered, 'ccu-columns').props.style.gridTemplateColumns, 'repeat(1, minmax(0, 1fr))');
});

test('a dormant Claude hands the whole weekly track to Codex', () => {
  const rendered = renderWidget({
    claude: DORMANT_CLAUDE,
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  });

  assert.equal(textOf(rendered, 'ccu-hero-value'), '60%');
  assert.equal(textOf(rendered, 'ccu-hero-label'), 'Weekly');
  assert.deepEqual(segmentWidths(rendered), ['60%']);
});

test('both subscriptions still split the weekly track between them', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 40 }] },
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  });

  assert.equal(textOf(rendered, 'ccu-hero-value'), '50%');
  assert.equal(textOf(rendered, 'ccu-hero-label'), 'Weekly combined');
  assert.deepEqual(segmentWidths(rendered), ['20%', '30%']);
});

// One chunk is one day's fair share of the week: six cuts at every seventh.
const DAY_CUTS = ['14.2857%', '28.5714%', '42.8571%', '57.1429%', '71.4286%', '85.7143%'];
const cutsOf = (node) => byClass(node, 'ccu-day-cut').map((cut) => cut.props.style.left);
const inDays = (days) => Math.round(Date.now() / 1000 + days * 86400);

test('each Weekly bar keeps its seven day-sized chunks after short windows are hidden', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [
        { key: 'session', label: 'Session', percent: 20, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 38, resets_at: null },
      ],
    },
    codex: {
      ok: true, stale: false,
      bars: [
        { key: '5h', label: '5-hour', percent: 12, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 62, resets_at: null },
      ],
    },
  }, FIVE_HOUR_OFF);

  for (const title of ['Claude', 'Codex']) {
    const meters = metersOf(columnNamed(rendered, title));
    assert.equal(meters.length, 1);
    const [weekly] = meters;
    assert.deepEqual(cutsOf(weekly), DAY_CUTS, `${title} Weekly`);
  }
});

// It mixes two weeks that reset at different times, so days would mean nothing there.
test('the Weekly combined headline stays one smooth bar without day chunks', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 40, resets_at: inDays(3) }] },
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  });

  assert.deepEqual(cutsOf(oneByClass(rendered, 'ccu-stack')), []);
  assert.deepEqual(segmentWidths(rendered), ['20%', '30%']);
});

test('a Weekly bar brightens the chunks for the days of its week already begun', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 38, resets_at: inDays(3.2) }] },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 62, resets_at: inDays(0.5) }] },
  });
  const allowed = (title) => byClass(metersOf(columnNamed(rendered, title)).at(-1), 'ccu-allow')
    .map((node) => node.props.style.width);

  // 3.2 days left is day 4 of 7; half a day left is day 7.
  assert.deepEqual(allowed('Claude'), ['57.1429%']);
  assert.deepEqual(allowed('Codex'), ['100%']);
});

// Over pace has to look different from on pace, or a fill that covers the
// bright chunks reads the same either way.
test('a Weekly bar turns the part past today\'s share red', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 38, resets_at: inDays(3.2) }] },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 62, resets_at: inDays(4.6) }] },
  });
  const weekly = (title) => metersOf(columnNamed(rendered, title)).at(-1);
  const overOf = (meter) => byClass(meter, 'ccu-over').map(({ props: { style } }) => [style.left, style.width]);

  // Codex is on day 3, so 3/7 of the week is its share so far and the rest of 62% is over.
  assert.deepEqual(overOf(weekly('Codex')), [['42.8571%', '19.1429%']]);
  assert.equal(oneByClass(weekly('Codex'), 'ccu-fill').props.style.width, '62%');
  // Claude is on day 4 with 38% used: inside its share, so nothing is red.
  assert.deepEqual(overOf(weekly('Claude')), []);
});

test('a Weekly bar with no known reset keeps its chunks but brightens none of them', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 38, resets_at: null }] },
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 62, resets_at: inDays(-0.1) }] },
  });

  for (const title of ['Claude', 'Codex']) {
    const weekly = metersOf(columnNamed(rendered, title)).at(-1);
    assert.deepEqual(cutsOf(weekly), DAY_CUTS, `${title} cuts`);
    assert.equal(byClass(weekly, 'ccu-allow').length, 0, `${title} brightened chunks`);
    assert.equal(byClass(weekly, 'ccu-over').length, 0, `${title} red part`);
  }
});

test('a Weekly bar with no reported plan draws no chunks', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, account: 'API', bars: NO_PLAN_BARS },
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  });
  const weekly = metersOf(columnNamed(rendered, 'Claude')).at(-1);

  assert.deepEqual(cutsOf(weekly), []);
  assert.equal(byClass(weekly, 'ccu-allow').length, 0);
});

test('a dormant Claude leaves Activity showing Codex alone', () => {
  const rendered = renderWidget({
    claude: DORMANT_CLAUDE,
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
    live_sessions: {
      active_sessions: 2,
      active_window_seconds: 900,
      window_tokens: 30_000_000,
      window_new_tokens: 300_000,
      claude: {
        ok: true, window_tokens: 10_000_000, window_new_tokens: 100_000, active_sessions: 1,
      },
      codex: {
        ok: true, window_tokens: 20_000_000, window_new_tokens: 200_000, active_sessions: 1,
      },
    },
    token_activity: {
      month: '2026-08',
      day: '2026-08-07',
      claude: {
        ok: true, month: '2026-08', day: '2026-08-07', tokens: 8_000_000_000,
        new_tokens: 8_000_000_000, day_tokens: 800_000_000, day_new_tokens: 800_000_000,
        as_of: '2026-08-07', scope: 'local',
      },
      codex: {
        ok: true, month: '2026-08', day: '2026-08-07', tokens: 4_000_000_000,
        new_tokens: 4_000_000_000, day_tokens: 400_000_000, day_new_tokens: 400_000_000,
        as_of: '2026-08-07', scope: 'account',
      },
    },
  });

  assert.deepEqual(appRowsOf(rendered).map((row) => textOf(row, 'ccu-app-name')), ['Codex']);
  assert.doesNotMatch(elementText(oneByClass(rendered, 'ccu-tray')), /Claude/);
  // Codex's own numbers, not the pair's: 200K live, 400M today, 4B this month.
  assert.equal(textOf(rendered, 'ccu-live-total'), '200K');
  assert.deepEqual(totalsOf(rendered).map(({ label, value }) => ({ label, value })), [
    { label: 'Today', value: '400M' },
    { label: 'August', value: '4B' },
  ]);
});

// Without Claude the totals have only one source left, so requiring both would
// blank them for good rather than for a moment.
function spendDay(iso, claudeUsd, codexUsd) {
  const bucket = (usd) => ({
    usd, tokens: usd * 1_000_000, uncached: 10, cached: 80, cache_write: 5, output: 5, savings: usd,
  });
  return {
    day: iso,
    claude: bucket(claudeUsd),
    codex: bucket(codexUsd),
    models: [
      { agent: 'claude', model: 'Opus 4.6', usd: claudeUsd, tokens: claudeUsd * 1_000_000 },
      { agent: 'codex', model: 'GPT-5.3 Codex', usd: codexUsd, tokens: codexUsd * 1_000_000 },
    ],
    projects: [{ name: 'usage-widget', usd: claudeUsd + codexUsd, tokens: (claudeUsd + codexUsd) * 1_000_000 }],
  };
}

test('limits stays the default face when spend data is present', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
    spend: { ok: true, days: [spendDay('2026-09-22', 10, 4)] },
  });
  assert.equal(byClass(rendered, 'ccu-weekly').length, 1);
  assert.equal(byClass(rendered, 'ccu-spend-value').length, 0);
  assert.match(source, /width: 340px;/);
});

// React matches popover rows across redraws by key. Rows that share a key are
// never cleaned up, so the popover gained copies every time a countdown ticked.
test('resets that read the same still get rows of their own', () => {
  const sameEnd = Date.now() / 1000 + 116 * 86400;
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false, bars: [PLAN_BAR],
      resets: {
        available: 3,
        expires_at: sameEnd,
        title: 'Weekly reset',
        credits: Array.from({ length: 3 }, () => ({ expires_at: sameEnd, title: 'Weekly reset' })),
      },
    },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
  });
  const lines = byClass(oneByClass(columnNamed(rendered, 'Claude'), 'ccu-reset-tip'), 'ccu-reset-line');

  assert.equal(lines.length, 3);
  assert.equal(new Set(lines.map((line) => elementText(line))).size, 1);
  assert.equal(new Set(lines.map((line) => line.props.key)).size, 3);
});

test('extra usage and prepaid credits sit under the meters', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false, bars: [PLAN_BAR],
      extra_usage: { used_credits: 640, monthly_limit: 5000 },
    },
    codex: { ok: true, stale: false, bars: [PLAN_BAR], credits_balance: 62460.38 },
  });
  // Codex credits are their own unit. $20 buys 500 of them, so the aside
  // shows that estimate beside the count.
  const asides = byClass(rendered, 'ccu-aside');
  assert.equal(elementText(asides[0]), 'Extra $6.40 of $50');
  assert.equal(textOf(asides[1], 'ccu-credits-label'), 'Credits');
  assert.equal(textOf(asides[1], 'ccu-credits-count'), '62,460');
  assert.equal(textOf(asides[1], 'ccu-credits-usd'), ' · ~$2,498');
  assert.equal(oneByClass(asides[1], 'ccu-credits-usd').props.title, 'About 4¢ per credit');
});

// Codex's credits line takes the slot beside Claude's second bar, so the two
// columns line up row by row instead of leaving a gap above a stray footer.
test('a column with nothing extra to say leaves no blank line under its bars', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false, bars: [PLAN_BAR, { key: 'top', label: 'Fable', percent: 0, resets_at: null }],
    },
    codex: { ok: true, stale: false, bars: [PLAN_BAR], credits_balance: 38785 },
  });
  const codex = columnNamed(rendered, 'Codex');
  const children = codex.props.children.flat().filter(Boolean);

  assert.equal(byClass(columnNamed(rendered, 'Claude'), 'ccu-aside').length, 0);
  assert.deepEqual(children.map((child) => classesOf(child)[0]), ['ccu-column-head', 'ccu-meter', 'ccu-aside']);
  assert.equal(elementText(oneByClass(codex, 'ccu-aside')), 'Credits38,785 · ~$1,551');
  assert.doesNotMatch(source, /\.ccu-aside \{[^}]*margin-top: auto/);
});

// The dot's leading space sits at the start of a flex item, where the browser
// would otherwise drop it and print "credits· ~$1,551".
test('the dollar estimate keeps its space before the dot', () => {
  assert.match(source, /\.ccu-credits-usd \{[^}]*white-space: pre;/);
});

test('the spend face replaces the tray and can pin a day', () => {
  const days = [
    spendDay('2026-09-01', 1, 1),
    ...Array.from({ length: 7 }, (_, index) => spendDay(`2026-09-${String(index + 16).padStart(2, '0')}`, 20, 5)),
  ];
  const patches = [];
  const dispatch = (event) => patches.push(event);
  const rendered = renderWidget({
    spend: { ok: true, approximate: false, days },
  }, { face: 'spend', days: 30, metric: 'usd', hidden: [], selected: '2026-09-01', dispatch });

  assert.equal(byClass(rendered, 'ccu-tray').length, 0);
  assert.equal(textOf(rendered, 'ccu-spend-value'), '$177*');
  assert.equal(textOf(rendered, 'ccu-yours'), 'Cost to you $0');
  assert.equal(byClass(rendered, 'ccu-day').length, 1);

  const closed = findAll(rendered, (node) => node.props?.role === 'option');
  assert.equal(closed.length, 0);
  assert.equal(elementText(findAll(rendered, (node) => node.props?.['aria-label'] === 'Range')[0]), '30d');

  const open = renderWidget({
    spend: { ok: true, approximate: false, days },
  }, { face: 'spend', days: 30, metric: 'usd', hidden: [], selected: '2026-09-01', rangeOpen: true, dispatch });
  const options = findAll(open, (node) => node.props?.role === 'option');
  assert.deepEqual(options.map(elementText), ['1w', '30d', '90d', '6m', '1y']);
  options[0].props.onClick();
  assert.equal(patches.at(-1).patch.selected, null);
  assert.equal(patches.at(-1).patch.days, 7);
  assert.equal(patches.at(-1).patch.rangeOpen, false);
  options[4].props.onClick();
  assert.equal(patches.at(-1).patch.days, 365);

  const plot = oneByClass(rendered, 'ccu-plot');
  plot.props.onClick({
    currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 308 }) },
    clientX: 308,
  });
  assert.equal(patches.at(-1).patch.selected, '2026-09-22');
});

test('a command refresh keeps the spend face and its selection', () => {
  const widget = loadWidget();
  let state = widget.updateState({
    type: 'ccu',
    patch: { face: 'spend', days: 7, metric: 'tokens', selected: '2026-09-01', hidden: ['codex'] },
  }, widget.initialState);
  state = widget.updateState({ type: 'UB/COMMAND_RAN', output: '{"spend":null}' }, state);
  assert.equal(state.face, 'spend');
  assert.equal(state.days, 7);
  assert.equal(state.metric, 'tokens');
  assert.equal(state.selected, '2026-09-01');
  assert.deepEqual(state.hidden, ['codex']);
  assert.equal(state.output, '{"spend":null}');
  state = widget.updateState({ type: 'UB/COMMAND_RAN', error: new Error('offline') }, state);
  assert.equal(state.output, '{"spend":null}');
  assert.equal(state.face, 'spend');
  assert.ok(state.error);
});

test('a dormant Claude still leaves the daily and monthly totals on screen', () => {
  const rendered = renderWidget({
    claude: { ...DORMANT_CLAUDE, bars: [] },
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
    token_activity: {
      month: '2026-08',
      day: '2026-08-07',
      claude: {
        ok: false, month: '2026-08', day: '2026-08-07', tokens: null, new_tokens: null,
        day_tokens: null, day_new_tokens: null, as_of: null, scope: 'local',
        error: 'claude transcripts unavailable',
      },
      codex: {
        ok: true, month: '2026-08', day: '2026-08-07', tokens: 4_000_000_000,
        new_tokens: 4_000_000_000, day_tokens: 400_000_000, day_new_tokens: 400_000_000,
        as_of: '2026-08-07', scope: 'account',
      },
    },
  });

  assert.deepEqual(totalsOf(rendered).map(({ label, value }) => ({ label, value })), [
    { label: 'Today', value: '400M' },
    { label: 'August', value: '4B' },
  ]);
});

const GITHUB_READING = {
  ok: true, stale: false, error: null, org: 'example-org', plan: 'enterprise',
  used_minutes: 41_500, included_minutes: 50_000, month: '2026-10',
  resets_at: Math.floor(Date.now() / 1000) + 10 * 86400 + 3600, as_of: 1,
};

// 2026-10-21 23:00 UTC: day 21 of October, ten days and an hour to the reset.
test('GitHub Actions sits on one line under the provider columns', () => {
  const rendered = renderAt(1793487600 - 10 * 86400, {
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
    github: { ...GITHUB_READING, resets_at: 1793491200 },
  });
  const zones = findAll(rendered, (node) => ['ccu-columns', 'ccu-gh', 'ccu-tray']
    .some((name) => classesOf(node).includes(name)));
  assert.deepEqual(zones.map((node) => classesOf(node)[0]), ['ccu-columns', 'ccu-gh', 'ccu-tray']);

  const line = oneByClass(rendered, 'ccu-gh');
  // The words sit on one row and the bar runs the full width beneath them.
  assert.deepEqual(line.props.children.map((child) => classesOf(child)[0]), ['ccu-gh-head', 'ccu-track']);
  assert.equal(textOf(line, 'ccu-name'), 'GitHub Actions');
  // Days to the reset, then this month's average: 41,500 minutes over 21 days.
  assert.equal(textOf(line, 'ccu-meter-countdown'), '10d · 2k/day');
  assert.equal(textOf(line, 'ccu-gh-value'), '41,500 / 50k min');
  assert.equal(levelOf(line), 'ccu-level-warn');
  assert.equal(oneByClass(line, 'ccu-fill').props.style.width, '83%');
  assert.equal(line.props.title, 'example-org · 41,500 of 50,000 included minutes this month');
  assert.equal(classesOf(line).includes('is-stale'), false);
});

// Ten equal pieces of the allowance, 5,000 minutes each of 50,000.
const TENTH_CUTS = ['10%', '20%', '30%', '40%', '50%', '60%', '70%', '80%', '90%'];

test('GitHub Actions is cut into ten equal pieces of the allowance', () => {
  const rendered = renderWidget({ codex: { ok: true, stale: false, bars: [PLAN_BAR] }, github: GITHUB_READING });
  assert.deepEqual(cutsOf(oneByClass(rendered, 'ccu-gh')), TENTH_CUTS);
});

function renderAt(sec, output) {
  const realNow = Date.now;
  Date.now = () => sec * 1000;
  try {
    return renderWidget(output);
  } finally {
    Date.now = realNow;
  }
}

// 2026-10-10 12:00 UTC is 9.5 of October's 31 days in, so inside the fourth
// tenth of the month: 40% of the allowance is its share so far.
test('GitHub Actions brightens the pieces of the month begun so far and reds the use past them', () => {
  const at = 1790812800 + 9.5 * 86400;
  const october = { ...GITHUB_READING, resets_at: 1793491200 };
  const lineAt = (used) => oneByClass(renderAt(at, {
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
    github: { ...october, used_minutes: used },
  }), 'ccu-gh');
  const allowedOf = (line) => byClass(line, 'ccu-allow').map((node) => node.props.style.width);
  const overOf = (line) => byClass(line, 'ccu-over').map(({ props: { style } }) => [style.left, style.width]);

  const inside = lineAt(19_000);
  assert.deepEqual(allowedOf(inside), ['40%']);
  assert.equal(oneByClass(inside, 'ccu-fill').props.style.width, '38%');
  assert.deepEqual(overOf(inside), []);

  const past = lineAt(23_000);
  assert.deepEqual(allowedOf(past), ['40%']);
  assert.deepEqual(overOf(past), [['40%', '6%']]);
});

test('GitHub Actions dims an old reading and is absent without one', () => {
  const stale = renderWidget({
    codex: { ok: true, stale: false, bars: [PLAN_BAR] },
    github: { ...GITHUB_READING, stale: true, error: 'offline' },
  });
  assert.equal(classesOf(oneByClass(stale, 'ccu-gh')).includes('is-stale'), true);

  for (const github of [undefined, null, { ok: false, error: 'gh missing' }]) {
    const rendered = renderWidget({ codex: { ok: true, stale: false, bars: [PLAN_BAR] }, github });
    assert.equal(byClass(rendered, 'ccu-gh').length, 0);
  }
});

test('GitHub Actions stays off the spend face', () => {
  const rendered = renderWidget({ spend: null, github: GITHUB_READING }, { face: 'spend' });
  assert.equal(byClass(rendered, 'ccu-gh').length, 0);
});

test('a Codex on the free plan leaves the card and the Live list to Claude', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: { ok: true, stale: false, dormant: true, account: 'FREE', bars: [CODEX_WEEKLY] },
    live_sessions: {
      generated_at: 1, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0, active_sessions: 0,
      claude: { ok: true, stale: false, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
      codex: { ok: true, stale: false, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
    },
  });
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Claude']);
  assert.deepEqual(appRowsOf(rendered).map((row) => textOf(row, 'ccu-app-name')), ['Claude']);
});

const nowSecond = () => Math.round(Date.now() / 1000);
const inHours = (hours) => Math.round(Date.now() / 1000 + hours * 3600);
const loginBars = (session, weekly) => [
  { key: 'session', label: 'Session', percent: session, resets_at: inHours(2) },
  { key: 'weekly', label: 'Weekly', percent: weekly, resets_at: inHours(47) },
];
const GMAIL_LOGIN = {
  label: 'Gmail', email: 'you@gmail.com', account: 'MAX', ok: true, stale: false, error: null,
  bars: loginBars(6, 74), unreadable: false, last_read_at: nowSecond(),
};
const WORK_LOGIN = {
  label: 'Work', email: 'you@work.example', account: 'MAX', ok: true, stale: false, error: null,
  bars: loginBars(31, 22), unreadable: false, last_read_at: nowSecond(),
};
const NO_CODEX = { ok: true, stale: false, dormant: true, bars: [] };
const twoLogins = (overrides = {}, extra = {}) => renderWidget({
  claude: GMAIL_LOGIN, claude_logins: [GMAIL_LOGIN, WORK_LOGIN], codex: NO_CODEX, ...overrides,
}, extra);

test('two Claude logins get a column each, named after the email', () => {
  const rendered = twoLogins({}, FIVE_HOUR_OFF);
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Gmail', 'Work']);
  assert.equal(oneByClass(columnNamed(rendered, 'Work'), 'ccu-column-head').props.title, 'you@work.example');
  assert.equal(textOf(columnNamed(rendered, 'Gmail'), 'ccu-account'), 'MAX');
  for (const column of columnsOf(rendered)) {
    assert.deepEqual(metersOf(column).map(meterLabel), ['Weekly']);
  }
  assert.deepEqual(
    byClass(rendered, 'ccu-swatch').map((swatch) => swatch.props.style.background),
    ['var(--ccu-claude)', '#ecb08a'],
  );
});

test('Weekly combined averages both Claude logins in their own colours', () => {
  const rendered = twoLogins();
  assert.equal(textOf(rendered, 'ccu-hero-value'), '48%');
  assert.equal(textOf(rendered, 'ccu-hero-label'), 'Weekly combined');
  assert.deepEqual(segmentWidths(rendered), ['37%', '11%']);
});

test('the Live list keeps one Claude row for both logins', () => {
  const rendered = twoLogins();
  assert.deepEqual(appRowsOf(rendered).map((row) => textOf(row, 'ccu-app-name')), ['Claude']);
});

test('a list with one login draws it as the Claude column, with Codex beside it', () => {
  // The engine sends a one-entry list only when the signed-in account is
  // API-billed and the one subscription is signed in elsewhere.
  const rendered = renderWidget({
    claude: { ok: true, stale: false, account: 'API', bars: NO_PLAN_BARS },
    claude_logins: [{ ...GMAIL_LOGIN, label: 'Claude' }],
    codex: { ok: true, stale: false, bars: [CODEX_WEEKLY] },
  }, FIVE_HOUR_OFF);
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Claude', 'Codex']);
  assert.equal(textOf(columnNamed(rendered, 'Claude'), 'ccu-account'), 'MAX');
  assert.equal(textOf(metersOf(columnNamed(rendered, 'Claude'))[0], 'ccu-meter-value'), '74%');
  assert.equal(byClass(rendered, 'ccu-row').length, 0);
});

test('a login that cannot be read shows its last reading, dimmed, with its age', () => {
  const nowSec = Date.now() / 1000;
  const rendered = twoLogins({
    claude_logins: [GMAIL_LOGIN, {
      ...WORK_LOGIN,
      stale: true,
      error: 'claude token expired — re-auth',
      unreadable: true,
      // A minute past nine hours, so rounding can never make it read "8h ago".
      last_read_at: Math.round(nowSec - 9 * 3600 - 60),
      bars: [
        { key: 'session', label: 'Session', percent: 31, resets_at: Math.round(nowSec - 3600) },
        { key: 'weekly', label: 'Weekly', percent: 22, resets_at: Math.round(nowSec + 3 * 86400) },
      ],
    }],
  }, FIVE_HOUR_OFF);
  assert.deepEqual(noticesOf(rendered), [{ text: 'Work · last reading', detail: '9h ago' }]);
  const meters = metersOf(columnNamed(rendered, 'Work'));
  assert.equal(meters.length, 1);
  const [weekly] = meters;
  assert.equal(weekly.props.style.opacity, 0.45);
  assert.equal(textOf(weekly, 'ccu-meter-value'), '22%');
  assert.equal(metersOf(columnNamed(rendered, 'Gmail'))[0].props.style.opacity, 1);
});

test('a rate-limited login says so under its own name', () => {
  const rendered = twoLogins({
    claude_logins: [GMAIL_LOGIN, {
      ...WORK_LOGIN, stale: true, error_status: 429, retry_at: Date.now() / 1000 + 299,
    }],
  });
  assert.deepEqual(noticesOf(rendered), [{ text: 'Work is rate limited', detail: 'retry 5m' }]);
});

test('with two Claude logins, each column shows its own resets in its own colour', () => {
  const rendered = twoLogins({
    claude_logins: [GMAIL_LOGIN, { ...WORK_LOGIN, resets: CLAUDE_RESETS }],
  });
  assert.equal(byClass(columnNamed(rendered, 'Gmail'), 'ccu-reset').length, 0);
  const pill = oneByClass(columnNamed(rendered, 'Work'), 'ccu-reset');
  assert.equal(textOf(pill, 'ccu-reset-count'), '+1');
  assert.equal(pill.props['data-reset'], 'claude-1');
  assert.equal(pill.props.style['--ccu-reset-hue'], '#ecb08a');
});

const CODEX_ON_PRO = {
  ok: true, stale: false, account: 'PRO', bars: [CODEX_WEEKLY], credits_balance: 57185.91,
  resets: { available: 2, expires_at: Math.round(Date.now() / 1000 + 18 * 86400), title: 'Full reset' },
};

test('with two Claude logins, Codex lies in its own row under their columns', () => {
  const rendered = twoLogins({
    codex: {
      ...CODEX_ON_PRO,
      bars: [{ key: '5h', label: '5-hour', percent: 58, resets_at: inHours(2) }, CODEX_WEEKLY],
    },
  }, FIVE_HOUR_OFF);
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Gmail', 'Work']);
  assert.equal(oneByClass(rendered, 'ccu-columns').props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))');
  const row = oneByClass(rendered, 'ccu-row');
  assert.equal(textOf(row, 'ccu-name'), 'Codex');
  assert.equal(textOf(row, 'ccu-row-account'), 'PRO');
  assert.equal(textOf(row, 'ccu-reset-count'), '+2');
  assert.match(textOf(row, 'ccu-row-aside'), /57,186 credits/);
  assert.deepEqual(metersOf(row).map(meterLabel), ['Weekly']);
  // Weekly combined counts all three: (74 + 22 + 60) / 3.
  assert.equal(textOf(rendered, 'ccu-hero-value'), '52%');
  assert.deepEqual(appRowsOf(rendered).map((appRow) => textOf(appRow, 'ccu-app-name')), ['Claude', 'Codex']);
});

test('the Codex row sits between the Claude columns and GitHub Actions', () => {
  const rendered = twoLogins({
    codex: CODEX_ON_PRO,
    github: {
      ok: true, org: 'example-org', used_minutes: 2332, included_minutes: 50_000,
      resets_at: Math.round(Date.now() / 1000 + 27 * 86400),
    },
  });
  const top = oneByClass(rendered, 'ccu-top');
  const order = [].concat(top.props.children).filter(Boolean).map((child) => classesOf(child)[0]);
  assert.deepEqual(
    order.filter((name) => ['ccu-columns', 'ccu-row', 'ccu-gh'].includes(name)),
    ['ccu-columns', 'ccu-row', 'ccu-gh'],
  );
});

test('one Claude login keeps Codex as a column beside it', () => {
  const rendered = renderWidget({ claude: GMAIL_LOGIN, codex: CODEX_ON_PRO });
  assert.equal(byClass(rendered, 'ccu-row').length, 0);
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Claude', 'Codex']);
});

// app/motion.js finds what to move by these names. Each stays the same from
// one refresh to the next, so a bar can be followed from its old value to its new one.
test('each moving part carries a name that stays the same across refreshes', () => {
  const rendered = twoLogins({ codex: CODEX_ON_PRO, github: GITHUB_READING }, FIVE_HOUR_OFF);
  assert.deepEqual(
    byClass(rendered, 'ccu-meter').map((meter) => meter.props['data-motion']),
    ['claude-0:weekly', 'claude-1:weekly', 'codex:weekly'],
  );
  assert.equal(oneByClass(rendered, 'ccu-weekly').props['data-motion'], 'hero');
  assert.deepEqual(
    byClass(rendered, 'ccu-stack-segment').map((segment) => segment.props['data-segment']),
    ['claude-0', 'claude-1', 'codex'],
  );
  assert.equal(oneByClass(rendered, 'ccu-gh').props['data-motion'], 'github');
});

test('with one Claude login the bars are named after the provider', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: loginBars(6, 74) },
    codex: { ok: true, stale: false, bars: [{ key: '5h', label: '5-hour', percent: 12, resets_at: null }, CODEX_WEEKLY] },
  }, FIVE_HOUR_OFF);
  assert.deepEqual(
    byClass(rendered, 'ccu-meter').map((meter) => meter.props['data-motion']),
    ['claude:weekly', 'codex:weekly'],
  );
});

test('a full bar marks its track so the end keeps a faint bright edge', () => {
  const rendered = renderWidget({
    claude: {
      ok: true, stale: false,
      bars: [
        { key: 'session', label: 'Session', percent: 100, resets_at: null },
        { key: 'weekly', label: 'Weekly', percent: 100, resets_at: null },
      ],
    },
    codex: { ok: true, stale: false, bars: [
      { key: '5h', label: '5-hour', percent: 99, resets_at: null },
      { key: 'weekly', label: 'Weekly', percent: 99, resets_at: null },
    ] },
    github: { ...GITHUB_READING, used_minutes: 50_000 },
  }, FIVE_HOUR_OFF);
  assert.deepEqual(
    byClass(rendered, 'ccu-track').map((track) => classesOf(track).includes('is-full')),
    [true, false, true],
  );
});

const LIVE = (claude, codex) => ({
  claude: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: claude },
  codex: { ok: true, window_tokens: 0, window_new_tokens: 0, active_sessions: codex },
});
const isWorking = (node) => node.props['data-working'] === true;

// app/motion.js runs a soft light through the bars of an app that is working
// right now. The card can only tell that some Claude session is working, not
// which login, so every Claude column lights up together.
test('the bars of a working app are marked so a light can drift through them', () => {
  const rendered = twoLogins({ codex: CODEX_ON_PRO, live_sessions: LIVE(2, 0) });
  assert.deepEqual(columnsOf(rendered).map(isWorking), [true, true]);
  assert.equal(isWorking(oneByClass(rendered, 'ccu-row')), false);
  assert.deepEqual(byClass(rendered, 'ccu-stack-segment').map(isWorking), [true, true, false]);

  const codexOnly = twoLogins({ codex: CODEX_ON_PRO, live_sessions: LIVE(0, 3) });
  assert.deepEqual(columnsOf(codexOnly).map(isWorking), [false, false]);
  assert.equal(isWorking(oneByClass(codexOnly, 'ccu-row')), true);
  assert.deepEqual(byClass(codexOnly, 'ccu-stack-segment').map(isWorking), [false, false, true]);
});

test('the Live dot shows only while an app on the card is working', () => {
  assert.equal(byClass(twoLogins({ live_sessions: LIVE(1, 0) }), 'ccu-live-dot').length, 1);
  assert.equal(byClass(twoLogins({ live_sessions: LIVE(0, 0) }), 'ccu-live-dot').length, 0);
  // Codex is off the card here, so its sessions don't light the dot.
  assert.equal(byClass(twoLogins({ live_sessions: LIVE(0, 2) }), 'ccu-live-dot').length, 0);
});

// The card on screen is a picture taken right after each redraw, so a CSS
// transition would be photographed at its first frame. app/motion.js paints
// each frame itself instead.
test('bars carry no CSS width transition', () => {
  assert.doesNotMatch(source, /transition:\s*width/);
});

// A service this Mac has never had set up: dropped, with the reason the engine gave.
const CODEX_NOT_SET_UP = {
  ok: false, stale: false, error: 'app-server: spawn codex ENOENT; disk: missing', bars: [],
  dormant: true, not_set_up: true,
};
const CLAUDE_NOT_SET_UP = {
  ok: false, stale: false, error: 'keychain lookup failed', bars: [], dormant: true, not_set_up: true,
};

test('a Codex that is not set up leaves no column, no Live row and no install message', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: CODEX_NOT_SET_UP,
    live_sessions: {
      generated_at: 1, active_window_seconds: 900, window_tokens: 0, window_new_tokens: 0, active_sessions: 0,
      claude: { ok: true, stale: false, window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
      codex: { ok: false, stale: false, error: 'missing', window_tokens: 0, window_new_tokens: 0, active_sessions: 0 },
    },
  });
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Claude']);
  assert.deepEqual(appRowsOf(rendered).map((row) => textOf(row, 'ccu-app-name')), ['Claude']);
  for (const part of ['ccu-top', 'ccu-tray']) {
    assert.doesNotMatch(textOf(rendered, part), /Codex|Install the Codex CLI/, part);
  }
});

test('Today and month totals still show for Claude alone when Codex is not set up', () => {
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: CODEX_NOT_SET_UP,
    token_activity: {
      month,
      day: today,
      claude: {
        ok: true, month, day: today, tokens: 900, new_tokens: 300, day_tokens: 90, day_new_tokens: 30,
        as_of: today, scope: 'local',
      },
      codex: { ok: false, month, tokens: 0, new_tokens: 0, error: 'missing' },
    },
  });
  assert.deepEqual(totalsOf(rendered).map(({ label }) => label).slice(0, 1), ['Today']);
});

test('two Claude logins with Codex not set up show no Codex row', () => {
  const rendered = twoLogins({ codex: CODEX_NOT_SET_UP });
  assert.deepEqual(columnsOf(rendered).map((column) => textOf(column, 'ccu-name')), ['Gmail', 'Work']);
  assert.equal(byClass(rendered, 'ccu-row').length, 0);
  assert.doesNotMatch(textOf(rendered, 'ccu-top'), /Codex/);
});

test('with neither Claude Code nor Codex set up the card says what to install', () => {
  const { NOTHING_SET_UP } = loadWidget();
  assert.equal(typeof NOTHING_SET_UP, 'string');
  const output = { claude: CLAUDE_NOT_SET_UP, codex: CODEX_NOT_SET_UP, spend: { ok: true, days: [] } };
  for (const face of ['limits', 'spend']) {
    const rendered = renderWidget(output, { face });
    assert.equal(textOf(rendered, 'ccu-top'), NOTHING_SET_UP, `on the ${face} face`);
    assert.equal(byClass(rendered, 'ccu-tray').length, 0, `no Live tray on the ${face} face`);
  }
});

// ── The right-click switches the app passes in ──────────────────────────────
const FIVE_HOUR_ON = { settings: { fiveHour: true, animations: false } };
const SHORT_AND_WEEKLY = {
  claude: {
    ok: true, stale: false,
    bars: [
      { key: 'session', label: 'Session', percent: 20, resets_at: inHours(2) },
      { key: 'weekly', label: 'Weekly', percent: 40, resets_at: inHours(47) },
    ],
  },
  codex: {
    ok: true, stale: false,
    bars: [
      { key: '5h', label: '5-hour', percent: 86, resets_at: inHours(3) },
      { key: 'weekly', label: 'Weekly', percent: 10, resets_at: inHours(90) },
    ],
  },
};

test('cardSettings keeps booleans and falls back to the defaults for anything else', () => {
  const { cardSettings, DEFAULT_SETTINGS } = loadWidget();
  assert.deepEqual(DEFAULT_SETTINGS, { fiveHour: true, animations: false });
  assert.deepEqual(cardSettings(undefined), { fiveHour: true, animations: false });
  assert.deepEqual(cardSettings(null), { fiveHour: true, animations: false });
  assert.deepEqual(cardSettings({ fiveHour: false, animations: 'yes' }), { fiveHour: false, animations: false });
  assert.deepEqual(cardSettings({ fiveHour: false, animations: true }), { fiveHour: false, animations: true });
});

test('with the 5-hour switch on, Claude shows Session and Codex shows 5-hour, each with a countdown', () => {
  const rendered = renderWidget(SHORT_AND_WEEKLY, FIVE_HOUR_ON);
  const claude = metersOf(columnNamed(rendered, 'Claude'));
  const codex = metersOf(columnNamed(rendered, 'Codex'));
  assert.deepEqual(claude.map(meterLabel), ['Session', 'Weekly']);
  assert.deepEqual(codex.map(meterLabel), ['5-hour', 'Weekly']);
  assert.notEqual(textOf(claude[0], 'ccu-meter-countdown'), '');
  assert.notEqual(textOf(codex[0], 'ccu-meter-countdown'), '');
});

test('with the 5-hour switch on and only one column reporting a short window, the Weekly bars stay level', () => {
  const rendered = renderWidget({
    claude: SHORT_AND_WEEKLY.claude,
    codex: { ok: true, stale: false, bars: [{ key: 'weekly', label: 'Weekly', percent: 10, resets_at: null }] },
  }, FIVE_HOUR_ON);
  const codexRows = metersOf(columnNamed(rendered, 'Codex'));
  assert.equal(codexRows.length, 2);
  // Row one is held open by an invisible bar of the same height.
  assert.equal(codexRows[0].props.style.visibility, 'hidden');
  assert.equal(codexRows[0].props['aria-hidden'], true);
  assert.equal(meterLabel(codexRows[1]), 'Weekly');
});

test('the default card shows the 5-hour limit', () => {
  const rendered = renderWidget(SHORT_AND_WEEKLY);
  assert.deepEqual(metersOf(columnNamed(rendered, 'Claude')).map(meterLabel), ['Session', 'Weekly']);
});

test('with the 5-hour switch off, no Session or 5-hour bar is drawn', () => {
  const rendered = renderWidget(SHORT_AND_WEEKLY, { settings: { fiveHour: false, animations: false } });
  assert.deepEqual(metersOf(columnNamed(rendered, 'Claude')).map(meterLabel), ['Weekly']);
  assert.deepEqual(metersOf(columnNamed(rendered, 'Codex')).map(meterLabel), ['Weekly']);
});

test('the selected day total on Spend leaves out a service that is not set up', () => {
  const rendered = renderWidget({
    claude: { ok: true, stale: false, bars: [PLAN_BAR] },
    codex: CODEX_NOT_SET_UP,
    spend: { ok: true, days: [spendDay('2026-09-22', 10, 4)] },
  }, { face: 'spend', selected: '2026-09-22' });
  assert.match(textOf(rendered, 'ccu-day-total'), new RegExp(`^${spendViewModule.formatUsd(10).replace('$', '\\$')} `));
});
