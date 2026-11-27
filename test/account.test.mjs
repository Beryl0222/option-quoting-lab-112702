import test from 'node:test';
import assert from 'node:assert/strict';
import { Account } from '../src/account.mjs';
import { makeConfig } from '../src/config.mjs';

const ent = {
  options: [{ id: 'C', strike: '100', type: 'call', expiry: '2026-12-18', multiplier: '100' }],
  account: { cash: '100000', underlying: '0', positions: [] },
};
const fill = (id, side, qty, price) => ({
  id, observedAt: '2026-11-27T02:00:00Z',
  payload: { contract: 'C', side, qty: String(qty), price: String(price), quoteVersion: 1 },
});

test('FIFO 已实现损益：多头开平仓（单位：分）', () => {
  const a = new Account(ent, makeConfig());
  a.applyOptionFill(fill('f1', 'buy', 2, '5'));
  a.applyOptionFill(fill('f2', 'sell', 1, '7')); // (7-5)*100 = 20000 分
  a.applyOptionFill(fill('f3', 'sell', 1, '6')); // (6-5)*100 = 10000 分
  assert.equal(a.realizedPnlCents(), 30000n);
  assert.equal(a.position('C').qty, 0n);
});

test('FIFO 已实现损益：空头先卖后买', () => {
  const a = new Account(ent, makeConfig());
  a.applyOptionFill(fill('g1', 'sell', 1, '8'));
  a.applyOptionFill(fill('g2', 'buy', 1, '5')); // (8-5)*100 = 30000 分
  assert.equal(a.realizedPnlCents(), 30000n);
});

test('期权费用逐笔扣减并汇总', () => {
  const a = new Account(ent, makeConfig());
  a.applyOptionFill(fill('f1', 'buy', 3, '5'));
  // 每张 2 分，3 张 = 6 分
  assert.equal(a.totalFeesCents(), 6n);
  const cashAfterBuy = 100000n - 500n * 100n * 3n - 6n;
  assert.equal(a.cashCents, cashAfterBuy);
});

test('到期结算：空头 call  payoff 为负且现金保留，头寸清零', () => {
  const a = new Account(ent, makeConfig());
  a.applyOptionFill(fill('f1', 'sell', 1, '5'));
  const before = a.cashCents;
  const rec = a.settle('C', '105', { id: 's1', at: Date.parse('2026-12-18T00:00:00Z') });
  // -(105-100)*100 = -50000 分
  assert.equal(rec.cashDeltaCents, '-50000');
  assert.equal(a.cashCents, before - 50000n);
  assert.equal(a.position('C').qty, 0n);
  // 结算现金体现在已实现损益中且不消失
  assert.equal(a.realizedPnlCents(), -50000n);
  assert.equal(a.settlements.length, 1);
});

test('权益 = 现金 + 标的市值 + 期权市值', () => {
  const a = new Account(ent, makeConfig());
  a.applyOptionFill(fill('f1', 'buy', 1, '5'));
  const eq = a.equityCents({ spotYuan: '100', optionValueYuanById: new Map([['C', '6']]) });
  const expectOpt = 60000n; // 6 元 × multiplier 100 = 600 元 = 60000 分
  assert.equal(eq.optionCents, expectOpt);
  assert.equal(eq.equityCents, eq.cashCents + eq.stockCents + eq.optionCents);
});
