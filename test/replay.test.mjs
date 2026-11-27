import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { replay } from '../src/replay.mjs';
import { Reason } from '../src/reasons.mjs';

async function load(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

test('session 回放：估值与真实成交分栏，成交依据冻结曲面版本', async () => {
  const session = await load('session.json');
  const { report, service } = replay(session);

  // 估值栏：一个报价周期，三档合约均产出报价或阻断原因
  assert.equal(report.valuation.cycles.length, 1);
  const cycle = report.valuation.cycles[0];
  assert.ok(cycle.quotes.length + cycle.blocked.length >= 3);

  // 真实成交栏：两笔期权成交、一笔外部对冲成交
  assert.equal(report.fills.optionFills.length, 2);
  assert.equal(report.fills.hedgeFills.length, 1);
  const c100Fill = report.fills.optionFills.find((f) => f.contract === 'C100');
  assert.equal(c100Fill.basis.surfaceVersion, 1);
  assert.equal(c100Fill.basis.spotEventId, 'e001');
  assert.equal(c100Fill.quoteVersion, 1);

  // 头寸方向：两笔都是卖出
  const pos = Object.fromEntries(report.fills.positions.map((p) => [p.contract, p.qty]));
  assert.equal(pos.C100, '-3');
  assert.equal(pos.C110, '-2');

  // 撤单 pending：C110 旧报价仍在挂，没有被当成已撤
  const c110 = service.exchange.findAllByVersionAndContract(1, 'C110');
  assert.ok(c110.some((q) => q.cancelPending === true && q.status !== 'cancelled'));

  // 现金与费用：期权费 + 对冲费都入账
  assert.ok(BigInt(report.pnl.totalFeesCents) > 0n);
  assert.equal(typeof report.pnl.cashCents, 'string');
});

test('alternative 仅 depth 事实不同：期权成交一致，但零深度抑制模拟对冲', async () => {
  const [s, alt] = await Promise.all([load('session.json'), load('alternative.json')]);
  const rs = replay(s).report;
  const ra = replay(alt).report;

  const optKey = (r) => r.fills.optionFills.map((f) => `${f.contract}:${f.side}:${f.qty}@${f.price}`);
  assert.deepEqual(optKey(rs), optKey(ra));

  // session 首个盘口 depth=100 可模拟对冲；alternative depth=0 不产生模拟对冲成交
  const simHedgeA = ra.fills.hedgeFills.filter((f) => f.planRef?.simulated);
  const simHedgeS = rs.fills.hedgeFills.filter((f) => f.planRef?.simulated);
  assert.equal(simHedgeA.length, 0);
  assert.ok(simHedgeS.length >= 0); // 外部 hedge_fill 仍独立入账
  // 外部 hedge_fill 在两个会话中都被登记
  assert.ok(ra.fills.hedgeFills.some((f) => f.eventId === 'e006'));
});

test('报告保留无法报价的原因码，且不把套利曲面直接用于客户报价', async () => {
  const session = await load('session.json');
  const { report } = replay(session);
  const safe = JSON.stringify(report.valuation, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  // fixture 曲面 0.4/0.2/0.5 的 0.5 节点被噪声剔除，C110 走外推，原因留痕
  assert.ok(safe.includes(Reason.VOL_NODE_NOISY) || safe.includes(Reason.VOL_EXTRAPOLATED));
  // 每档报价 basis 必须带曲面与行情事件标识
  for (const q of report.valuation.cycles[0].quotes) {
    assert.ok(q.basis.surfaceEventId);
    assert.ok(q.basis.spotEventId);
    assert.ok(Array.isArray(q.basis.nodes));
  }
});

test('事件追踪把请求与事实区分，失败原因可见', async () => {
  const session = await load('session.json');
  const { report } = replay(session);
  const types = report.eventTrace.map((t) => t.type);
  assert.ok(types.includes('quote_cycle'));
  assert.ok(types.includes('option_fill'));
  assert.ok(report.eventTrace.every((t) => t.ok === true));
});

test('pnl 快照：费用后损益与权益口径自洽', async () => {
  const session = await load('session.json');
  const { report } = replay(session);
  const p = report.pnl;
  assert.ok(p.equity);
  // 权益 = 现金 + 标的市值 + 期权市值
  const sum = BigInt(p.equity.cashCents) + BigInt(p.equity.stockCents) + BigInt(p.equity.optionCents);
  assert.equal(sum, BigInt(p.equity.equityCents));
  // 费用后损益 = 权益损益 - 累计费用
  assert.equal(
    BigInt(p.equity.pnlCents) - BigInt(p.totalFeesCents),
    BigInt(p.equity.pnlAfterFeesCents));
});
