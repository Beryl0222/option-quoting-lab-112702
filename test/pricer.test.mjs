import test from 'node:test';
import assert from 'node:assert/strict';
import { bsPrice, bsGreeks, normCdf, impliedVol, valueContract } from '../src/pricer.mjs';
import { fixed, toString as dtoString, toNumber } from '../src/decimal.mjs';

const base = { type: 'call', spot: fixed('100'), strike: fixed('100'), t: 0.25, vol: fixed('0.2'), rate: fixed('0.02') };

test('正态分布精度', () => {
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-9);
  assert.ok(Math.abs(normCdf(1.96) - 0.975) < 1e-4);
});

test('BS 平价期权价格与希腊字母量级合理', () => {
  const p = bsPrice(base);
  assert.ok(p > 3.9 && p < 4.3, `price=${p}`);
  const g = bsGreeks(base);
  assert.ok(g.delta > 0.53 && g.delta < 0.56);
  assert.ok(g.gamma > 0.02 && g.gamma < 0.05);
  assert.ok(g.vega > 0.15 && g.vega < 0.21);
});

test('put-call parity', () => {
  const call = bsPrice(base);
  const put = bsPrice({ ...base, type: 'put' });
  const S = 100, K = 100, r = 0.02, T = 0.25;
  assert.ok(Math.abs((call - put) - (S - K * Math.exp(-r * T))) < 1e-9);
});

test('到期时为内在价值，希腊字母归零', () => {
  assert.equal(bsPrice({ ...base, t: 0 }), 0);
  assert.equal(bsPrice({ ...base, t: 0, strike: fixed('90') }), 10);
  const g = bsGreeks({ ...base, t: 0 });
  assert.deepEqual(g, { delta: 0, gamma: 0, vega: 0 });
});

test('隐含波动率二分反推可回到输入', () => {
  const target = bsPrice({ ...base, vol: fixed('0.33') });
  const iv = impliedVol({ ...base, target });
  assert.ok(iv);
  assert.ok(Math.abs(toNumber(iv) - 0.33) < 1e-3);
});

test('valueContract 的组合量按 multiplier 折算', () => {
  const contract = { id: 'C100', strike: '100', type: 'call', expiry: '2027-01-01', multiplier: '100' };
  const nowMs = Date.parse('2026-10-03T00:00:00Z'); // 约 0.25 年
  const v = valueContract(contract, { spot: fixed('100'), vol: fixed('0.2'), rate: fixed('0.02'), nowMs });
  assert.ok(v.delta > 50 && v.delta < 65);
  assert.ok(v.vega > 15 && v.vega < 22);
  assert.ok(v.premiumYuan > 350 && v.premiumYuan < 450);
});
