// 账户真实状态：现金（分）、标的库存、期权真实头寸与逐笔成交依据。
// 成交只来自 fill 事件；估值与报价绝不改动这里的头寸。
// 每条成交保留当时曲面版本、价格、费用等依据，后续参数版本切换不会改写。
import { yuanToCents, toString } from './decimal.mjs';
import { expiryInstant } from './time.mjs';
import { Reason } from './reasons.mjs';

export class Account {
  constructor(entities, config) {
    this.config = config;
    this.cashCents = BigInt(entities.account.cash);
    this.initialCashCents = this.cashCents;
    this.underlying = BigInt(entities.account.underlying);
    this.initialUnderlying = this.underlying;
    this.options = new Map(entities.options.map((o) => [o.id, o]));
    // contractId -> { qty (带符号张数), lots: [{qty,priceCents,fillId}], greeksAtFill[] }
    this.positions = new Map();
    for (const p of entities.account.positions ?? []) {
      this.positions.set(p.contract, { qty: BigInt(p.qty), lots: [], fills: [] });
    }
    this.cashLedger = [];     // 每一笔现金变动
    this.fills = [];          // 期权成交（事实）
    this.hedgeFills = [];     // 标的成交（事实）
    this.settlements = [];    // 到期结算
  }

  position(contractId) {
    return this.positions.get(contractId) ?? { qty: 0n, lots: [], fills: [] };
  }

  _optionFeeCents(qty) { return BigInt(qty) * BigInt(this.config.optionFeeCents); }

  // 期权成交：side=buy 买入（头寸增加），sell 卖出；价格单位元
  applyOptionFill(fill, basis) {
    const qty = BigInt(fill.payload.qty);
    const signed = fill.payload.side === 'buy' ? qty : -qty;
    const priceCents = yuanToCents(fill.payload.price);
    const mult = BigInt(this.options.get(fill.payload.contract).multiplier);
    const feeCents = this._optionFeeCents(qty);
    const notionalCents = priceCents * mult * qty;
    const cashDelta = (fill.payload.side === 'buy' ? -notionalCents : notionalCents) - feeCents;

    const pos = this.position(fill.payload.contract);
    if (!this.positions.has(fill.payload.contract)) {
      this.positions.set(fill.payload.contract, { qty: 0n, lots: [], fills: [] });
    }
    const target = this.positions.get(fill.payload.contract);
    target.qty = pos.qty + signed;
    target.lots.push({ qty: signed, priceCents, fillId: fill.id, at: msOf(fill) });
    target.fills.push(fill.id);

    this.cashCents += cashDelta;
    const record = {
      kind: 'option_fill',
      eventId: fill.id,
      observedAt: fill.observedAt,
      contract: fill.payload.contract,
      side: fill.payload.side,
      qty: qty.toString(),
      price: fill.payload.price,
      quoteVersion: fill.payload.quoteVersion,
      feeCents: feeCents.toString(),
      cashDeltaCents: cashDelta.toString(),
      cashAfterCents: this.cashCents.toString(),
      basis, // 不可变依据：曲面版本、行情事件、估值快照
    };
    this.fills.push(record);
    this.cashLedger.push(record);
    return record;
  }

  // 标的对冲成交（事实）。side=buy 增加库存
  applyHedgeFill(fill, planRef = null) {
    const qty = BigInt(fill.payload.qty);
    const signed = fill.payload.side === 'buy' ? qty : -qty;
    const priceCents = yuanToCents(fill.payload.price);
    const notionalCents = priceCents * qty;
    // 费用 = 名义金额（分）× bps / 10000，纯整数运算并向上取整
    const feeCents = (notionalCents * BigInt(this.config.hedgeFeeBps) + 9999n) / 10000n;
    const cashDelta = (fill.payload.side === 'buy' ? -notionalCents : notionalCents) - feeCents;

    this.underlying += signed;
    this.cashCents += cashDelta;
    const record = {
      kind: 'hedge_fill',
      eventId: fill.id,
      observedAt: fill.observedAt,
      underlying: fill.payload.underlying,
      side: fill.payload.side,
      qty: qty.toString(),
      price: fill.payload.price,
      feeCents: feeCents.toString(),
      cashDeltaCents: cashDelta.toString(),
      cashAfterCents: this.cashCents.toString(),
      planRef,
    };
    this.hedgeFills.push(record);
    this.cashLedger.push(record);
    return record;
  }

  // 到期结算：按结算标的价现金交割，清空头寸，保留结算现金记录
  settle(contractId, settlementSpotYuan, eventMeta) {
    const contract = this.options.get(contractId);
    const pos = this.positions.get(contractId);
    if (!pos || pos.qty === 0n) return null;
    const S = yuanToCents(settlementSpotYuan);
    const K = yuanToCents(contract.strike);
    const mult = BigInt(contract.multiplier);
    const unitPayoff = contract.type === 'call'
      ? (S > K ? S - K : 0n)
      : (K > S ? K - S : 0n);
    const cashDelta = unitPayoff * mult * pos.qty; // 空头为负
    this.cashCents += cashDelta;
    const record = {
      kind: 'settlement',
      eventId: eventMeta?.id ?? `settle-${contractId}`,
      at: eventMeta?.at ?? expiryInstant(contract.expiry),
      contract: contractId,
      qty: pos.qty.toString(),
      settlementSpot: settlementSpotYuan,
      payoffCentsPerUnit: unitPayoff.toString(),
      cashDeltaCents: cashDelta.toString(),
      cashAfterCents: this.cashCents.toString(),
    };
    this.settlements.push(record);
    this.cashLedger.push(record);
    pos.qty = 0n;
    pos.lots = [];
    pos.settled = record;
    return record;
  }

  // 已实现损益（FIFO 配对，分，不含费用）。到期结算现金单独累加。
  realizedPnlCents() {
    let pnl = 0n;
    for (const [contractId, pos] of this.positions) {
      const mult = BigInt(this.options.get(contractId).multiplier);
      const open = []; // { qty: 带符号, priceCents }
      for (const lot of pos.lots) {
        let remain = lot.qty;
        while (remain !== 0n && open.length && (open[0].qty < 0n) !== (remain < 0n)) {
          const head = open[0];
          const absRemain = remain < 0n ? -remain : remain;
          const absHead = head.qty < 0n ? -head.qty : head.qty;
          const absClose = absRemain < absHead ? absRemain : absHead;
          // 多头平仓：(卖价-买价)*量；空头平仓：(买价-卖价)*量
          const dir = remain < 0n ? 1n : -1n; // remain<0 表示卖出平仓（多头视角）
          pnl += (lot.priceCents - head.priceCents) * mult * absClose * dir;
          const closeQty = (remain < 0n ? -1n : 1n) * absClose;
          head.qty += closeQty;
          remain -= closeQty;
          if (head.qty === 0n) open.shift();
        }
        if (remain !== 0n) open.push({ qty: remain, priceCents: lot.priceCents });
      }
    }
    for (const s of this.settlements) pnl += BigInt(s.cashDeltaCents);
    return pnl;
  }

  // 当前权益（分）= 现金 + 标的市值 + 期权市值；估值入参显式区分
  equityCents({ spotYuan, optionValueYuanById }) {
    const stockCents = yuanToCents(spotYuan) * this.underlying;
    let optionCents = 0n;
    for (const [id, pos] of this.positions) {
      if (pos.qty === 0n) continue;
      const mult = BigInt(this.options.get(id).multiplier);
      optionCents += yuanToCents(optionValueYuanById.get(id)) * mult * pos.qty;
    }
    return {
      cashCents: this.cashCents,
      stockCents,
      optionCents,
      equityCents: this.cashCents + stockCents + optionCents,
      initialEquityCents: this.initialCashCents + yuanToCents(spotYuan) * this.initialUnderlying,
    };
  }

  totalFeesCents() {
    let f = 0n;
    for (const r of this.cashLedger) f += BigInt(r.feeCents ?? 0);
    return f;
  }
}

function msOf(fill) { return Date.parse(fill.observedAt); }
