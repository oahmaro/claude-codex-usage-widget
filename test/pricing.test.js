import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheSavingsUsd, costUsd, displayModel, matchModelRate,
} from '../widget/lib/pricing.mjs';

test('model rates use the longest matching prefix', () => {
  const opus = matchModelRate('claude', 'claude-opus-4-6');
  assert.equal(opus.inputPerM, 5);
  assert.equal(opus.outputPerM, 25);
  assert.equal(opus.approximate, false);
  assert.equal(matchModelRate('claude', 'claude-opus-4-1').inputPerM, 15);
  const opus55 = matchModelRate('claude', 'claude-opus-5-5');
  assert.equal(opus55.approximate, false);
  assert.equal(opus55.inputPerM, 4);
  assert.equal(opus55.outputPerM, 20);
  assert.equal(opus55.cacheReadPerM, 0.2);
  assert.equal(matchModelRate('claude', 'claude-opus-5').inputPerM, 5);
  assert.equal(matchModelRate('claude', 'claude-opus-5').outputPerM, 25);
  assert.equal(matchModelRate('codex', 'openai/gpt-5.3-codex').inputPerM, 1.75);
  assert.equal(matchModelRate('codex', 'gpt-5.6-luna-preview').outputPerM, 1.2);
  const sol = matchModelRate('codex', 'gpt-6-sol');
  assert.equal(sol.approximate, false);
  assert.equal(sol.inputPerM, 2);
  assert.equal(sol.outputPerM, 10);
  assert.equal(matchModelRate('codex', 'gpt-6-luna').inputPerM, 0.1);
  assert.equal(matchModelRate('codex', 'gpt-6-luna').outputPerM, 0.5);
  assert.equal(matchModelRate('codex', 'gpt-6-astra').inputPerM, 10);
  assert.equal(matchModelRate('codex', 'gpt-5.6-sol').inputPerM, 4);
});

test('an unknown model uses the cheapest rate and is marked approximate', () => {
  const rate = matchModelRate('claude', 'claude-made-up');
  assert.equal(rate.approximate, true);
  assert.equal(rate.inputPerM, 0.8);
  assert.equal(rate.outputPerM, 4);
  const codex = matchModelRate('codex', 'gpt-made-up');
  assert.equal(codex.approximate, true);
  assert.equal(codex.inputPerM, 0.1);
  assert.equal(codex.outputPerM, 0.5);
});

test('cost and cache savings follow the list price', () => {
  const rate = matchModelRate('claude', 'claude-opus-4-6');
  const tokens = {
    uncached: 1_000_000, cached: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 0, output: 1_000_000,
  };
  assert.equal(costUsd(rate, tokens), 5 + 0.5 + 6.25 + 25);
  assert.equal(cacheSavingsUsd(rate, tokens), 4.5);
  const fable = matchModelRate('claude', 'claude-fable-5-1');
  assert.equal(cacheSavingsUsd(fable, { cached: 1_000_000 }), 10 - 0.25);
  const opus55 = matchModelRate('claude', 'claude-opus-5-5');
  assert.equal(costUsd(opus55, {
    uncached: 1_000_000, cached: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 0, output: 1_000_000,
  }), 4 + 0.2 + 5 + 20);
  assert.equal(cacheSavingsUsd(opus55, { cached: 1_000_000 }), 4 - 0.2);
  const sol = matchModelRate('codex', 'gpt-6-sol');
  assert.equal(costUsd(sol, {
    uncached: 1_000_000, cached: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 0, output: 1_000_000,
  }), 2 + 0.2 + 2.5 + 10);
});

test('GPT-6.1 Sol costs use its own rates, including the lower cache-read price', () => {
  for (const model of ['gpt-6.1-sol', 'openai/gpt-6.1-sol']) {
    const rate = matchModelRate('codex', model);
    const tokens = {
      uncached: 1_000_000, cached: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 0, output: 1_000_000,
    };
    assert.equal(costUsd(rate, tokens), 14.6);
    assert.equal(cacheSavingsUsd(rate, tokens), 1.9);
    assert.equal(rate.approximate, false);
  }
});

test('display names drop the vendor, the date, and the family prefix', () => {
  assert.equal(displayModel('claude-opus-4-6'), 'Opus 4.6');
  assert.equal(displayModel('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(displayModel('claude-3-5-haiku'), 'Haiku 3.5');
  assert.equal(displayModel('gpt-5.3-codex'), 'GPT-5.3 Codex');
  assert.equal(displayModel('openai/gpt-5.3-codex-20260101'), 'GPT-5.3 Codex');
  assert.equal(displayModel('gpt-6-sol'), 'GPT-6 Sol');
});
