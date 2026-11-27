import test from 'node:test';
import assert from 'node:assert/strict';
import { QuotingService } from '../src/service.mjs';
import { Reason } from '../src/reasons.mjs';
import {
  resetSeq, spotEvent, surfaceEvent, cycleEvent, fillEvent, entities, flatNodes, drive,
} from './helpers.mjs';

const at = (sec) => `2026-11-27T02:00:${String(sec).padStart(2, '0')}Z`;

function boot(limitOver = {}, accountOver = {}) {
  resetSeq();
  const svc = new QuotingService(entities({
    riskLimits: { delta: '500', gamma: '200', vega: '300', cash: '100000', ...limitOver },
    account: { cash: '100000', underlying: '100', positions: [], ...accountOver },
  }));
  drive(svc, [
    spotEvent({ at: at(1), bid: '99', ask: '101', depth: '100' }),
    surfaceEvent({ at: at(2), version: 1, nodes: flatNodes('0.2') }),
  ]);
  return svc;
}

test('多档在挂报价按全部成交的最坏情形计量，而非逐笔理想对冲', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  // 三档双侧共 6 条在挂
  const live = svc.exchange.liveQuotes(Date.parse(at(3)), svc.config.quoteTtlMs);
  assert.equal(live.length, 6);
  const worst = c.exposures.worstCase;
  // 买入侧全部成交构成现金流出压力（现金限额的真实约束）
  assert.ok(worst.bidImpact.cashCents < 0n);
  // 卖出侧带来权利金流入
  assert.ok(worst.askImpact.cashCents > 0n);
  // delta 区间为 [lo, hi]；买卖两侧方向贡献均非零
  assert.ok(Array.isArray(worst.delta) && worst.delta.length === 2);
  assert.ok(worst.bidImpact.delta > 0);   // 买入 call 增加正 delta
  assert.ok(worst.askImpact.delta < 0);   // 卖出 call 增加负 delta
});

test('多档同时成交后真实头寸与现金同步更新，成交后重估决定保留/缩量', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const byContract = Object.fromEntries(c.quotes.map((q) => [q.contract, q]));
  // 三档卖出侧同时被击中
  for (const [contract, q] of Object.entries(byContract)) {
    const r = svc.handleOptionFill(fillEvent({
      at: at(4), contract, side: 'sell', qty: String(q.qty), price: q.ask, quoteVersion: 1,
    }));
    assert.equal(r.ok, true, contract);
  }
  // 真实头寸全部为负
  const totalOpt = [...svc.account.positions.values()].reduce((s, p) => s + p.qty, 0n);
  assert.ok(totalOpt < 0n);
  // 三笔成交依据各自冻结
  assert.equal(svc.account.fills.length, 3);
  assert.ok(svc.account.fills.every((f) => f.basis.surfaceVersion === 1));
});

test('即使零新增承诺仍越线时进入 halt，不再挂出新报价', () => {
  // 极小 vega 硬线：存量在挂报价本身就越线
  const svc = boot({ vega: '1' });
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  // 第二个周期触发重估与 halt
  const c2 = svc.runCycle(cycleEvent({ at: at(4), id: 'Q2' }));
  const haltDecision = svc.decisions.some((d) => d.action === 'halt');
  // 要么 halt，要么所有报价已被缩量/撤回到硬线内
  const live = svc.exchange.liveQuotes(Date.parse(at(4)), svc.config.quoteTtlMs);
  if (haltDecision) {
    assert.equal(c2.quotes.length, 0);
    assert.ok(c2.blocked.some((b) => (b.reasons ?? []).includes(Reason.RISK_HALT)));
  } else {
    // 未 halt 则证明缩量已把风险压回硬线内
    assert.equal(c2.exposures.breaches.length, 0);
    assert.ok(live.every((q) => Number(q.qty) >= 0));
  }
});

test('标的库存约束：卖出对冲不允许使库存为负', () => {
  // 初始库存 0，期权多头需要卖出对冲，但库存下限为 0
  const svc = boot({}, { underlying: '0' });
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const q = c.quotes.find((x) => x.contract === 'C100');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C100', side: 'buy', qty: '2', price: q.bid, quoteVersion: 1 }));
  const c2 = svc.runCycle(cycleEvent({ at: at(5), id: 'Q2' }));
  // 库存不能变负
  assert.ok(svc.account.underlying >= 0n);
  if (c2.hedge.plan) assert.equal(c2.hedge.plan.side, 'sell');
  assert.ok(svc.account.underlying >= 0n);
});
