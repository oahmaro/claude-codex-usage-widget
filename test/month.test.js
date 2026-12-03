import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayKey, monthKey } from '../widget/lib/month.mjs';

test('monthKey buckets an epoch second into its local calendar month', () => {
  const july = Math.floor(new Date(2026, 6, 17, 12, 0, 0).getTime() / 1000);
  assert.equal(monthKey(july), '2026-07');

  const january = Math.floor(new Date(2026, 0, 1, 0, 0, 0).getTime() / 1000);
  assert.equal(monthKey(january), '2026-01');

  const december = Math.floor(new Date(2026, 11, 31, 23, 59, 59).getTime() / 1000);
  assert.equal(monthKey(december), '2026-12');
});

test('monthKey follows the local boundary, not the UTC one', () => {
  const lastLocalSecond = Math.floor(new Date(2026, 6, 31, 23, 59, 59).getTime() / 1000);
  const firstLocalSecond = Math.floor(new Date(2026, 7, 1, 0, 0, 0).getTime() / 1000);
  assert.equal(monthKey(lastLocalSecond), '2026-07');
  assert.equal(monthKey(firstLocalSecond), '2026-08');
});

test('dayKey buckets an epoch second into its local calendar day', () => {
  const afternoon = Math.floor(new Date(2026, 6, 17, 14, 30, 0).getTime() / 1000);
  assert.equal(dayKey(afternoon), '2026-07-17');
});
