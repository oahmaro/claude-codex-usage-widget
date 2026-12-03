import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSpendView, chartGeometry, formatCodexCreditEstimate, formatUsd, formatUsdExact, spendWindowDays,
} from '../widget/lib/spend-view.mjs';

function day(iso, claudeUsd, codexUsd) {
  return {
    day: iso,
    claude: {
      usd: claudeUsd, tokens: claudeUsd * 1_000_000,
      uncached: 100, cached: 800, cache_write: 50, output: 50, savings: claudeUsd * 2,
    },
    codex: {
      usd: codexUsd, tokens: codexUsd * 1_000_000,
      uncached: 10, cached: 80, cache_write: 5, output: 5, savings: codexUsd * 2,
    },
    models: [
      { agent: 'claude', model: 'Opus 4.6', usd: claudeUsd, tokens: claudeUsd * 1_000_000 },
      { agent: 'codex', model: 'GPT-5.3 Codex', usd: codexUsd, tokens: codexUsd * 1_000_000 },
    ],
    projects: [
      { name: 'usage-widget', usd: claudeUsd, tokens: claudeUsd * 1_000_000 },
      { name: 'notes', usd: codexUsd, tokens: codexUsd * 1_000_000 },
    ],
  };
}

const payload = {
  ok: true,
  approximate: true,
  days: [
    day('2026-08-01', 100, 10),
    day('2026-08-02', 0, 0),
    day('2026-08-03', 0, 0),
    day('2026-08-04', 0, 0),
    day('2026-08-05', 0, 0),
    day('2026-08-06', 0, 0),
    day('2026-09-20', 20, 5),
    day('2026-09-21', 4, 1),
  ],
};

test('Codex credit estimates use four cents per credit', () => {
  assert.equal(formatCodexCreditEstimate(62460.38), '~$2,498');
  assert.equal(formatCodexCreditEstimate(18.2), '~$0.73');
  assert.equal(formatCodexCreditEstimate(500), '~$20');
  assert.equal(formatCodexCreditEstimate(0), '~$0.00');
  assert.equal(formatCodexCreditEstimate(-4), '~$0.00');
  assert.equal(formatCodexCreditEstimate(Number.NaN), null);
});

test('currency formatting keeps cents only under ten dollars', () => {
  assert.equal(formatUsd(6.4), '$6.40');
  assert.equal(formatUsd(72.88), '$73');
  assert.equal(formatUsd(450), '$450');
  assert.equal(formatUsd(2033), '$2,033');
  assert.equal(formatUsdExact(18.2), '$18.20');
  assert.equal(formatUsdExact(50), '$50');
  assert.equal(formatUsdExact(6.4), '$6.40');
});

test('spend view slices the window and prices the active metric', () => {
  const view = buildSpendView(payload, { metric: 'usd', days: 7 });
  assert.equal(view.rows.length, 7);
  assert.equal(view.hero, '$30');
  assert.equal(view.star, true);
  assert.equal(view.yours, 'Cost to you $0');
  assert.equal(view.agents[0].share + view.agents[1].share, 100);
  assert.equal(view.models[0].name, 'Opus 4.6');
  assert.equal(view.projects.length, 2);
  assert.match(view.footnote, /local session logs · API rates, not a bill/);
  const tokens = buildSpendView(payload, { metric: 'tokens', days: 30 });
  assert.equal(tokens.hero, tokens.stats.processed);
  assert.equal(tokens.yours, null);
});

test('both series share one scale, and hiding one keeps the chart', () => {
  const both = chartGeometry(payload.days, 'usd', []);
  const claudeOnly = chartGeometry(payload.days, 'usd', ['codex']);
  assert.equal(both.bands.length, 2);
  assert.equal(claudeOnly.bands.length, 1);
  assert.equal(both.height, claudeOnly.height);
  assert.equal(both.bands[0].agent, 'claude');
  const shared = chartGeometry([
    {
      day: '2026-09-01',
      claude: { usd: 100, tokens: 0 },
      codex: { usd: 10, tokens: 0 },
    },
    {
      day: '2026-09-02',
      claude: { usd: 0, tokens: 0 },
      codex: { usd: 0, tokens: 0 },
    },
  ], 'usd', []);
  const claude = shared.bands.find((band) => band.agent === 'claude');
  const codex = shared.bands.find((band) => band.agent === 'codex');
  assert.ok(claude.points[0].y < codex.points[0].y);
  assert.equal(claude.points[1].y, codex.points[1].y);
  const quarter = buildSpendView(payload, { days: 90 });
  assert.equal(quarter.dayCount, 90);
  assert.equal(quarter.rows.length, payload.days.length);
  assert.equal(spendWindowDays(183), 183);
  assert.equal(spendWindowDays(365), 365);
  assert.equal(spendWindowDays(14), 30);
  const year = buildSpendView({
    ok: true,
    days: [
      day('2025-09-22', 1, 1),
      day('2026-03-22', 1, 1),
      day('2026-09-22', 2, 2),
    ],
  }, { days: 365 });
  assert.equal(year.dayCount, 365);
  assert.match(year.footnote, /Sep 22, 2025 – Sep 22, 2026/);
  assert.deepEqual(year.chart.ticks.map((tick) => tick.label), [
    'Sep 22, 2025', 'Mar 22, 2026', 'Sep 22, 2026',
  ]);
  const view = buildSpendView(payload, { hidden: ['claude', 'codex'] });
  assert.deepEqual(view.hidden, []);
  assert.equal(view.chart.bands.length, 2);
});

test('an agent that is not set up is left out of the spend view', () => {
  const view = buildSpendView(payload, { absent: ['codex'] });
  assert.deepEqual(view.agents.map((agent) => agent.key), ['claude']);
  assert.equal(view.hidden.includes('codex'), false);
});

test('a service that is not set up adds nothing to the spend totals', () => {
  const both = buildSpendView(payload, {});
  const claudeOnly = buildSpendView(payload, { absent: ['codex'] });
  const claudeTotal = payload.days.slice(-30).reduce((sum, row) => sum + row.claude.usd, 0);
  assert.equal(claudeOnly.hero, formatUsd(claudeTotal));
  assert.notEqual(claudeOnly.hero, both.hero);
  assert.equal(claudeOnly.models.some((model) => model.agent === 'codex'), false);
});
