import test from 'node:test';
import assert from 'node:assert/strict';
import { HedgeManager } from '../src/hedge.mjs';
import { Account } from '../src/account.mjs';
import { makeConfig } from '../src/config.mjs';
import { fixed } from '../src/decimal.mjs';
import { Reason } from '../src/reasons.mjs';

const ent = { underlying: { id: 'U', lot: '10' }, options: [], account: { cash: '10000000', underlying: '0', positions: [] } };
const account = () => new Account({ options: [], account: ent.account }, makeConfig());
const spot = (depth) => ({
  eventId: 's', ask: fixed('100'), bid: fixed('99'), depth: BigInt(depth), raw: { depth: String(depth) },
});

test('对冲数量向 lot 向下取整', () => {
  const h = new HedgeManager(makeConfig(), ent);
  // delta=-95 -> 想买 95 股，lot=10 -> 90
  const r = h.planOrder({ account: account(), optionDelta: -95, spot: spot(100) });
  assert.equal(r.order.side, 'buy');
  assert.equal(BigInt(r.order.qty), 90n);
});

test('零深度无法成交，暴露缺口原因', () => {
  const h = new HedgeManager(makeConfig(), ent);
  const r = h.planOrder({ account: account(), optionDelta: -100, spot: spot(0) });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes(Reason.HEDGE_NO_DEPTH));
  assert.equal(r.gapShares, 100n);
});

test('部分成交后在途数量正确，且在途未完成不追加新承诺', () => {
  const h = new HedgeManager(makeConfig(), ent);
  const r = h.planOrder({ account: account(), optionDelta: -100, spot: spot(100) });
  r.order.filledQty = '30';
  r.order.status = 'partially_filled';
  assert.equal(h.inFlightQty(), 70n);
  const again = h.planOrder({ account: account(), optionDelta: -100, spot: spot(100) });
  assert.equal(again.ok, false);
  assert.ok(again.reasons.includes(Reason.HEDGE_IN_FLIGHT));
});

test('资金不足时按可负担股数截断并留原因', () => {
  const poor = { options: [], account: { cash: '15000', underlying: '0', positions: [] } }; // 150 元
  const h = new HedgeManager(makeConfig(), ent);
  const a = new Account(poor, makeConfig());
  // 每股约 100.05 元，150 元买不起 1 手（10 股 ≈ 1000 元）
  const r = h.planOrder({ account: a, optionDelta: -100, spot: spot(100) });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes(Reason.HEDGE_CASH));
});

test('卖出对冲不使库存跌破下限', () => {
  const cfg = makeConfig();
  const h = new HedgeManager(cfg, ent);
  const a = new Account({ options: [], account: { cash: '10000000', underlying: '5', positions: [] } }, cfg);
  // delta=+100 -> 想卖 100 股，但库存只有 5，下限 0
  const r = h.planOrder({ account: a, optionDelta: 100, spot: spot(100) });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes(Reason.HEDGE_INVENTORY));
});

test('外部 hedge_fill 事件可独立登记并匹配在途订单', () => {
  const h = new HedgeManager(makeConfig(), ent);
  const r = h.planOrder({ account: account(), optionDelta: -100, spot: spot(100) });
  const matched = h.applyHedgeFillEvent({
    id: 'hf1', observedAt: '2026-11-27T02:00:00Z',
    payload: { underlying: 'U', side: 'buy', qty: '40', price: '100' },
  });
  assert.equal(matched.matched, true);
  assert.equal(matched.order.status, 'partially_filled');
  assert.equal(h.inFlightQty(), 60n);
});
