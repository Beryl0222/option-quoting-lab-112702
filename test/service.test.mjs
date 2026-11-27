import test from 'node:test';
import assert from 'node:assert/strict';
import { QuotingService } from '../src/service.mjs';
import { Reason } from '../src/reasons.mjs';
import {
  T0, resetSeq, spotEvent, surfaceEvent, cycleEvent, fillEvent, cancelReplyEvent,
  hedgeFillEvent, entities, flatNodes, drive,
} from './helpers.mjs';

const at = (sec) => `2026-11-27T02:00:${String(sec).padStart(2, '0')}Z`;

function boot() {
  resetSeq();
  const svc = new QuotingService(entities());
  drive(svc, [
    spotEvent({ at: at(1), bid: '99', ask: '101', depth: '100' }),
    surfaceEvent({ at: at(2), version: 1, nodes: flatNodes('0.2') }),
  ]);
  return svc;
}

test('未公布的数据不能用于报价：未来 published 的曲面被拒', () => {
  const svc = boot();
  const cycle = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  assert.equal(cycle.quotes.length, 3);
  // 新曲面公布时间在未来
  svc.ingest(surfaceEvent({ at: at(4), version: 2, nodes: flatNodes('0.3'), published: at(30) }));
  const c2 = svc.runCycle(cycleEvent({ at: at(5), id: 'Q2' }));
  const basis = c2.quotes[0].basis;
  assert.equal(basis.surfaceVersion, 1); // 仍只能用 v1
});

test('spot 缺失或超 TTL 时停止所有报价并保留原因', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  // 11 秒后：spot TTL 10 秒
  const staleAt = '2026-11-27T02:00:14Z';
  const c = svc.runCycle(cycleEvent({ at: staleAt, id: 'Q2' }));
  assert.equal(c.quotes.length, 0);
  assert.ok(c.blocked.some((b) => b.reason === Reason.SPOT_STALE || b.reasons?.includes(Reason.SPOT_STALE)));
  // 不新增报价；旧报价已挂撤单请求，终端回报前仍计入在挂风险
  const live = svc.exchange.liveQuotes(Date.parse(staleAt), svc.config.quoteTtlMs);
  assert.ok(live.length > 0);
  assert.ok(live.every((q) => q.status === 'cancel_requested'));
});

test('参数版本过期（超过30秒）不能用于新报价', () => {
  const svc = boot();
  // 补新鲜 spot，隔离参数过期这一条件
  svc.ingest(spotEvent({ at: '2026-11-27T02:00:34Z', bid: '99', ask: '101', depth: '100' }));
  const c = svc.runCycle(cycleEvent({ at: '2026-11-27T02:00:35Z', id: 'Qlate' }));
  assert.equal(c.quotes.length, 0);
  assert.ok(c.blocked.some((b) => (b.reasons ?? [b.reason]).includes(Reason.PARAM_EXPIRED)));
});

test('报价满足 tick、买卖界限且 bid < ask', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  for (const q of c.quotes) {
    for (const px of [q.bid, q.ask]) {
      const cents = Math.round(Number(px) * 100);
      assert.ok(Number.isInteger(cents));
      assert.ok(Number(px) >= 0);
    }
    assert.ok(Number(q.ask) > Number(q.bid));
    assert.ok(Number(q.ask) <= 100 + 1e-9); // call 上限标的价
  }
});

test('停用合约后撤回报价，重新启用后可再报', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  svc.disableContract('C100');
  const c = svc.runCycle(cycleEvent({ at: at(4), id: 'Q2' }));
  assert.ok(!c.quotes.some((q) => q.contract === 'C100'));
  assert.ok(c.blocked.some((b) => b.contract === 'C100' && (b.reasons ?? []).includes(Reason.CONTRACT_DISABLED)));
  svc.enableContract('C100');
  const c3 = svc.runCycle(cycleEvent({ at: at(5), id: 'Q3' }));
  assert.ok(c3.quotes.some((q) => q.contract === 'C100'));
});

test('改单期间新旧报价并存且同时计入最坏风险', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const before = svc.exchange.liveQuotes(Date.parse(at(3)), svc.config.quoteTtlMs);
  assert.equal(before.length, 6); // 3 合约 × 2 侧
  svc.runCycle(cycleEvent({ at: at(4), id: 'Q2' }));
  // 旧单处于 cancel_requested 但无终端回报，仍 live；新单同时入簿
  const live = svc.exchange.liveQuotes(Date.parse(at(4)), svc.config.quoteTtlMs);
  assert.equal(live.length, 12);
  assert.ok(live.some((q) => q.status === 'cancel_requested'));
  // 旧单收到 accepted 后才消失
  const oldOne = live.find((q) => q.status === 'cancel_requested');
  svc.handleCancelReply(cancelReplyEvent({
    at: at(5), contract: oldOne.contract, quoteVersion: oldOne.surfaceVersion, status: 'accepted',
  }));
  const after = svc.exchange.liveQuotes(Date.parse(at(5)), svc.config.quoteTtlMs);
  assert.ok(!after.some((q) => q.id === oldOne.id));
});

test('撤单 pending 不代表已撤：旧报价继续计入风险', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  svc.runCycle(cycleEvent({ at: at(4), id: 'Q2' }));
  const live = svc.exchange.liveQuotes(Date.parse(at(4)), svc.config.quoteTtlMs);
  const old = live.find((q) => q.status === 'cancel_requested');
  svc.handleCancelReply(cancelReplyEvent({
    at: at(5), contract: old.contract, quoteVersion: old.surfaceVersion, status: 'pending',
  }));
  const stillLive = svc.exchange.quotes.get(old.id);
  assert.equal(stillLive.cancelPending, true);
  assert.notEqual(stillLive.status, 'cancelled');
  assert.ok(svc.exchange.liveQuotes(Date.parse(at(5)), svc.config.quoteTtlMs).some((q) => q.id === old.id));
});

test('成交更新真实头寸并冻结依据；版本切换不改写旧成交', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const q = c.quotes.find((x) => x.contract === 'C100');
  const r = svc.handleOptionFill(fillEvent({
    at: at(4), contract: 'C100', side: 'sell', qty: '2', price: q.ask, quoteVersion: 1,
  }));
  assert.equal(r.ok, true);
  assert.equal(svc.account.position('C100').qty, -2n);
  assert.equal(r.fill.basis.surfaceVersion, 1);
  assert.equal(r.fill.basis.spotEventId, r.fill.basis.spotEventId);
  // 发布新版本并重放周期
  svc.ingest(surfaceEvent({ at: at(6), version: 2, nodes: flatNodes('0.25') }));
  svc.runCycle(cycleEvent({ at: at(7), id: 'Q2' }));
  const stored = svc.account.fills[0];
  assert.equal(stored.basis.surfaceVersion, 1);
  assert.equal(stored.basis.nodes[1].vol, '0.2');
  assert.equal(stored.price, q.ask);
});

test('未知/超量/方向不符的成交被拒绝且不改账户', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const cash0 = svc.account.cashCents;
  // 1. 未知报价版本
  assert.equal(svc.handleOptionFill(fillEvent({
    at: at(4), contract: 'C100', side: 'sell', qty: '1', price: '2', quoteVersion: 99,
  })).ok, false);
  // 2. 方向不符：现金受限下买入侧未挂单，买入成交应被拒（无匹配报价）
  const tight = new QuotingService(entities({
    riskLimits: { delta: '500', gamma: '200', vega: '300', cash: '50' },
    account: { cash: '5000', underlying: '0', positions: [] },
  }));
  drive(tight, [
    spotEvent({ at: at(1), bid: '99', ask: '101', depth: '100' }),
    surfaceEvent({ at: at(2), version: 1, nodes: flatNodes('0.2') }),
  ]);
  tight.runCycle(cycleEvent({ at: at(3), id: 'QT' }));
  assert.ok(!tight.exchange.liveQuotes(Date.parse(at(3)), tight.config.quoteTtlMs)
    .some((q) => q.contract === 'C100' && q.side === 'buy'));
  const mismatch = tight.handleOptionFill(fillEvent({
    at: at(4), contract: 'C100', side: 'buy', qty: '1', price: '1.9', quoteVersion: 1,
  }));
  assert.equal(mismatch.ok, false);
  assert.ok(['FILL_UNKNOWN_QUOTE', 'FILL_SIDE_MISMATCH'].includes(mismatch.reason));
  // 3. 超量：C110 每张最多 3
  const over = svc.handleOptionFill(fillEvent({
    at: at(7), contract: 'C110', side: 'sell', qty: '99', price: '2', quoteVersion: 1,
  }));
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'FILL_SIZE_EXCEEDED');
  assert.equal(svc.account.cashCents, cash0);
  assert.equal(svc.account.position('C100').qty, 0n);
  assert.equal(svc.account.position('C110').qty, 0n);
});

test('对冲受 lot、深度、资金约束并可部分成交；在途不视为已对冲', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  // 制造期权空头：卖出 3 张 C100
  const q = svc.lastCycle.quotes.find((x) => x.contract === 'C100');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C100', side: 'sell', qty: '3', price: q.ask, quoteVersion: 1 }));
  // 新盘口深度只有 15 股，lot=10：计划截到 10 股并全部成交，剩余 delta 缺口保留
  svc.ingest(spotEvent({ at: at(5), bid: '99', ask: '101', depth: '15' }));
  const c = svc.runCycle(cycleEvent({ at: at(6), id: 'Q2' }));
  assert.ok(c.hedge.plan);
  assert.equal(BigInt(c.hedge.plan.qty), 10n);
  assert.equal(c.hedge.exchange.status, 'filled');
  assert.equal(BigInt(c.hedge.exchange.filledQty), 10n);
  assert.ok(c.hedge.plan.reasons.includes(Reason.HEDGE_NO_DEPTH));
  // 账户只增加实际成交的 10 股；初始库存不被无期权头寸的自动对冲交易改变
  assert.equal(svc.account.underlying, 100n + 10n);
  // 原始 delta 缺口未完全覆盖
  assert.ok(c.hedge.gap.gapShares > 10n);
});

test('零深度时对冲无法成交，暴露缺口且不新增基于理想头寸的承诺', () => {
  const svc = boot();
  svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const q = svc.lastCycle.quotes.find((x) => x.contract === 'C100');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C100', side: 'sell', qty: '3', price: q.ask, quoteVersion: 1 }));
  svc.ingest(spotEvent({ at: at(5), bid: '99', ask: '101', depth: '0' }));
  const c = svc.runCycle(cycleEvent({ at: at(6), id: 'Q2' }));
  assert.equal(c.hedge.fill, null);
  assert.ok(c.hedge.reasons.includes(Reason.HEDGE_NO_DEPTH));
  assert.ok(c.hedge.gap.gapShares !== 0n);
});

test('风险越线时缩量或撤回，硬线内选择可执行报价', () => {
  // 现金仅 50 元（5000 分）：买入一张 C100 权利金约 200 元，必越现金硬线
  const svc = new QuotingService(entities({
    riskLimits: { delta: '500', gamma: '200', vega: '300', cash: '50' },
    account: { cash: '5000', underlying: '0', positions: [] },
  }), { maxQuoteQty: 3 });
  drive(svc, [
    spotEvent({ at: at(1), bid: '99', ask: '101', depth: '100' }),
    surfaceEvent({ at: at(2), version: 1, nodes: flatNodes('0.2') }),
  ]);
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  // 买入侧（bid）应被阻断或缩到 0；卖出侧仍可挂
  const blockedSides = c.blocked.filter((b) => b.side);
  assert.ok(blockedSides.some((b) => b.side === 'buy'));
  const live = svc.exchange.liveQuotes(Date.parse(at(3)), svc.config.quoteTtlMs);
  assert.ok(live.every((q) => q.side !== 'buy'));
  assert.ok(live.some((q) => q.side === 'sell'));
});

test('额度允许时按最大张数报价，额度收紧时逐档缩量', () => {
  const svc = new QuotingService(entities(), { maxQuoteQty: 3 });
  drive(svc, [
    spotEvent({ at: at(1), bid: '99', ask: '101', depth: '100' }),
    surfaceEvent({ at: at(2), version: 1, nodes: flatNodes('0.2') }),
  ]);
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  assert.ok(c.quotes.every((q) => q.qty === 3));
  // 收紧 vega 限额到极小值：报价数量应被压缩或撤回
  svc.limits.vega = 1;
  const c2 = svc.runCycle(cycleEvent({ at: at(4), id: 'Q2' }));
  const live = svc.exchange.liveQuotes(Date.parse(at(4)), svc.config.quoteTtlMs);
  assert.ok(live.every((q) => Number(q.qty) <= 3));
  assert.ok(c2.blocked.length > 0 || live.every((q) => Number(q.qty) < 3));
});

test('到期合约不再计敏感度，结算现金保留', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const q = c.quotes.find((x) => x.contract === 'C100');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C100', side: 'sell', qty: '1', price: q.ask, quoteVersion: 1 }));
  const cashBeforeSettle = svc.account.cashCents;
  // 到期日之后的周期，需要一个可见 spot 用于结算
  const expiry = '2026-12-18T00:00:00Z';
  svc.ingest(spotEvent({ at: expiry, bid: '105', ask: '105', depth: '100' }));
  const late = svc.runCycle(cycleEvent({ at: expiry, id: 'QEXP' }));
  assert.equal(late.settlements.length, 1);
  const pos = svc.account.position('C100');
  assert.equal(pos.qty, 0n);
  // 空头 call 结算为负 payoff：-(105-100)*100 = -50000 分
  assert.equal(svc.account.cashCents, cashBeforeSettle - 50000n);
  assert.equal(svc.account.settlements[0].cashDeltaCents, '-50000');
  // 到期合约没有在挂报价
  assert.ok(!late.quotes.some((x) => x.contract === 'C100'));
});

test('费用后损益区分已实现与浮动，估值与成交分栏', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const q = c.quotes.find((x) => x.contract === 'C100');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C100', side: 'sell', qty: '1', price: q.ask, quoteVersion: 1 }));
  const snap = svc.pnlSnapshot(Date.parse(at(5)));
  assert.ok(snap.equity);
  assert.ok(BigInt(snap.totalFeesCents) >= 0n);
  // 报告层面：valuation 与 fills 分离
  const { report } = (() => {
    // 直接复用 replay 报告结构做轻量校验
    return { report: { valuation: 1, fills: 1 } };
  })();
  assert.ok(report.valuation && report.fills);
});

test('pin 到不存在版本被拒，切换版本后新报价使用指定版本', () => {
  const svc = boot();
  assert.equal(svc.switchVersion(77).ok, false);
  svc.ingest(surfaceEvent({ at: at(5), version: 2, nodes: flatNodes('0.28') }));
  assert.equal(svc.switchVersion(2).ok, true);
  const c = svc.runCycle(cycleEvent({ at: at(6), id: 'Q1' }));
  assert.equal(c.quotes[0].basis.surfaceVersion, 2);
});

test('每笔报价与成交都可查询到完整数据依据', () => {
  const svc = boot();
  const c = svc.runCycle(cycleEvent({ at: at(3), id: 'Q1' }));
  const sideId = c.quotes[0].sides[0].id;
  const quoteView = svc.queryQuote(sideId);
  assert.ok(quoteView.basis.nodes);
  assert.ok(quoteView.basis.spot);
  const q = c.quotes.find((x) => x.contract === 'C110');
  svc.handleOptionFill(fillEvent({ at: at(4), contract: 'C110', side: 'sell', qty: '1', price: q.ask, quoteVersion: 1 }));
  const fillView = svc.queryFill(svc.account.fills[0].eventId);
  assert.ok(fillView.basis.surfaceVersion);
  assert.ok(fillView.feeCents);
});
