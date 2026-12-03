import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { defaultCachePaths } from '../widget/fetch.mjs';

test('CCU_CACHE_DIR overrides the default cache location', () => {
  const previous = process.env.CCU_CACHE_DIR;
  process.env.CCU_CACHE_DIR = '/tmp/ccu cache test';
  try {
    const paths = defaultCachePaths();
    assert.equal(fileURLToPath(paths.cache), '/tmp/ccu cache test/state.json');
    assert.equal(fileURLToPath(paths.spendScan), '/tmp/ccu cache test/spend-scan.json');
    assert.equal(fileURLToPath(paths.remoteLock), '/tmp/ccu cache test/remote-refresh.lock');
  } finally {
    if (previous === undefined) delete process.env.CCU_CACHE_DIR;
    else process.env.CCU_CACHE_DIR = previous;
  }
});

test('an empty CCU_CACHE_DIR keeps the widget cache folder', () => {
  const previous = process.env.CCU_CACHE_DIR;
  process.env.CCU_CACHE_DIR = '   ';
  try {
    const paths = defaultCachePaths();
    assert.match(fileURLToPath(paths.cache), /widget\/cache\/state\.json$/);
  } finally {
    if (previous === undefined) delete process.env.CCU_CACHE_DIR;
    else process.env.CCU_CACHE_DIR = previous;
  }
});
