// 对冲管理：目标是把真实期权头寸的 delta 用标的库存对冲掉。
// 约束：最小数量 lot、可用资金、盘口深度、库存上下限；订单可能部分成交，
// 未成交部分在途，不得按已对冲扩大报价；深度为零时只能暴露缺口。
import { yuanToCents, toString } from './decimal.mjs';
import { Reason } from './reasons.mjs';

function roundToLot(qty, lot) {
  const sign = qty < 0n ? -1n : 1n;
  const a = qty < 0n ? -qty : qty;
  const r = (a / lot) * lot;
  return sign * r;
}

export class HedgeManager {
  constructor(config, entities) {
    this.config = config;
    this.lot = BigInt(entities.underlying.lot);
    this.orders = []; // 模拟交易所订单：working / filled / partially_filled / rejected
    this.plans = [];  // 每次对冲计划及其阻断原因
  }

  // 当前在途数量（带符号：买入为正）
  inFlightQty() {
    let n = 0n;
    for (const o of this.orders) {
      if (o.status === 'working' || o.status === 'partially_filled') {
        n += (o.side === 'buy' ? 1n : -1n) * (BigInt(o.qty) - BigInt(o.filledQty));
      }
    }
    return n;
  }

  filledQty() {
    let n = 0n;
    for (const o of this.orders) {
      n += (o.side === 'buy' ? 1n : -1n) * BigInt(o.filledQty);
    }
    return n;
  }

  // delta 缺口：目标库存 = -期权delta（股），真实库存 + 在途不计入已对冲
  gap({ account, optionDelta, spot }) {
    const target = BigInt(-Math.round(optionDelta));
    const gapShares = target - account.underlying;
    return {
      targetUnderlying: target,
      actual: account.underlying,
      gapShares, // 正=需要买入，负=需要卖出
      inFlight: this.inFlightQty(),
      achievableGap: target - account.underlying - this.inFlightQty(),
    };
  }

  // 生成可执行对冲订单（不直接成交；成交由交易所/事件驱动）
  planOrder({ account, optionDelta, spot }) {
    const { gapShares, inFlight } = this.gap({ account, optionDelta, spot });
    const reasons = [];
    if (gapShares === 0n) return { ok: true, order: null, reasons: [Reason.HEDGE_LOT], gapShares };
    if (inFlight !== 0n) {
      // 在途订单尚未完成：不追加同向承诺，避免按理想头寸扩大暴露
      return { ok: false, order: null, reasons: [Reason.HEDGE_IN_FLIGHT], gapShares, inFlight };
    }
    let want = roundToLot(gapShares, this.lot);
    if (want === 0n) return { ok: true, order: null, reasons: [Reason.HEDGE_LOT], gapShares };

    const side = want > 0n ? 'buy' : 'sell';
    let qty = want < 0n ? -want : want;

    // 库存上下限
    const projected = account.underlying + (side === 'buy' ? qty : -qty);
    if (side === 'buy' && projected > BigInt(this.config.maxUnderlying)) {
      qty = BigInt(this.config.maxUnderlying) - account.underlying;
      qty = roundToLot(qty, this.lot);
      reasons.push(Reason.HEDGE_INVENTORY);
    }
    if (side === 'sell' && projected < BigInt(this.config.minUnderlying)) {
      qty = account.underlying - BigInt(this.config.minUnderlying);
      qty = roundToLot(qty, this.lot);
      reasons.push(Reason.HEDGE_INVENTORY);
    }
    if (qty <= 0n) return { ok: false, order: null, reasons: [...reasons, Reason.HEDGE_INVENTORY], gapShares };

    // 盘口深度（交易所给出的可成交上限）
    const depth = side === 'buy' ? spot.depth : spot.depth;
    let depthCapped = false;
    if (depth !== null && depth !== undefined) {
      if (BigInt(depth) < qty) {
        const capped = roundToLot(BigInt(depth), this.lot);
        if (capped < qty) { qty = capped; depthCapped = true; reasons.push(Reason.HEDGE_NO_DEPTH); }
      }
    }
    if (qty <= 0n) return { ok: false, order: null, reasons, gapShares, depth: depth?.toString() };

    // 资金约束（按 ask 买入，含费用，纯整数分运算）
    if (side === 'buy') {
      const pxCents = yuanToCents(spot.ask);
      const feePerShare = (pxCents * BigInt(this.config.hedgeFeeBps) + 9999n) / 10000n;
      const costPerShare = pxCents + feePerShare;
      const affordable = account.cashCents / (costPerShare > 0n ? costPerShare : 1n);
      if (affordable < qty) {
        const capped = roundToLot(affordable, this.lot);
        if (capped <= 0n) return { ok: false, order: null, reasons: [...reasons, Reason.HEDGE_CASH], gapShares };
        qty = capped;
        reasons.push(Reason.HEDGE_CASH);
      }
    }
    if (qty <= 0n) return { ok: false, order: null, reasons, gapShares };

    const order = {
      id: `H${this.orders.length + 1}`,
      underlying: 'U',
      side,
      qty: qty.toString(),
      filledQty: '0',
      limitPrice: side === 'buy' ? toString(spot.ask, 2) : toString(spot.bid, 2),
      status: 'working',
      depthCapped,
      createdAt: spot.eventId,
      reasons,
    };
    this.orders.push(order);
    this.plans.push({ orderId: order.id, gapShares: gapShares.toString(), requested: want.toString(), planned: qty.toString(), reasons });
    return { ok: true, order, reasons, gapShares };
  }

  applyHedgeFillEvent(fill) {
    // 外部 hedge_fill 事实：优先匹配在途订单，否则作为独立成交登记
    const qty = BigInt(fill.payload.qty);
    const order = this.orders.find((o) => o.status === 'working' || o.status === 'partially_filled');
    if (order && order.side === fill.payload.side) {
      order.filledQty = (BigInt(order.filledQty) + qty).toString();
      order.status = BigInt(order.filledQty) >= BigInt(order.qty) ? 'filled' : 'partially_filled';
      return { order, matched: true };
    }
    const standalone = {
      id: `HE${this.orders.length + 1}`,
      underlying: fill.payload.underlying,
      side: fill.payload.side,
      qty: qty.toString(),
      filledQty: qty.toString(),
      limitPrice: fill.payload.price,
      status: 'filled',
      external: true,
      eventId: fill.id,
    };
    this.orders.push(standalone);
    return { order: standalone, matched: false };
  }

  markRejected(orderId) {
    const o = this.orders.find((x) => x.id === orderId);
    if (o) o.status = 'rejected';
    return o;
  }
}
