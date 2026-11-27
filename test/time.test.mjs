import test from 'node:test';
import assert from 'node:assert/strict';
import { ms, isVisible, withinTtl, yearFraction, expiryInstant } from '../src/time.mjs';

test('可见性只看 published 与评估时间，与数组位置无关', () => {
  const t = ms('2026-11-27T02:00:03Z');
  assert.equal(isVisible(ms('2026-11-27T02:00:01Z'), t), true);
  assert.equal(isVisible(ms('2026-11-27T02:00:04Z'), t), false); // 未公布
});

test('spot TTL 10 秒、报价窗口 30 秒', () => {
  const t = ms('2026-11-27T02:00:11Z');
  assert.equal(withinTtl(ms('2026-11-27T02:00:01Z'), t, 10_000), true); // 边界含等号
  assert.equal(withinTtl(ms('2026-11-27T02:00:00.999Z'), t, 10_000), false);
  assert.equal(withinTtl(ms('2026-11-27T01:59:41Z'), t, 30_000), true);
  assert.equal(withinTtl(ms('2026-11-27T01:59:40Z'), t, 30_000), false);
});

test('年按 365 日且保留日内毫秒', () => {
  const T = yearFraction(ms('2026-11-27T00:00:00Z'), ms('2026-12-18T00:00:00Z'));
  assert.ok(Math.abs(T - 21 / 365) < 1e-12);
  assert.equal(expiryInstant('2026-12-18'), ms('2026-12-18T00:00:00Z'));
});
