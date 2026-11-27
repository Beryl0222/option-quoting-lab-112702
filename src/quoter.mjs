// 单档报价构造：理论价来自曲面模块修复后的无套利价格，
// 买卖价差按 edgeBps 对称展开并按最小跳价取整，再施加公开界限
// （非负、call 不超过标的价、买低于卖）。无法满足时返回原因，不报价。
import { Fixed, fixed, mul, add, sub, div, toString, gt, lt, quantize } from './decimal.mjs';
import { Reason } from './reasons.mjs';

function floorToTick(price, tick) {
  const p = fixed(price);
  return new Fixed((p.n / tick.n) * tick.n);
}
function ceilToTick(price, tick) {
  const p = fixed(price);
  const q = p.n / tick.n;
  const r = p.n % tick.n;
  return new Fixed((r === 0n ? q : q + 1n) * tick.n);
}

export function buildQuote({ contract, valuation, spotYuan, spotRecord, config, surfaceVersion, cycleId, nowMs, exchange, surfaceSnapshot, maxQty }) {
  const tick = fixed(config.tick);
  const theo = quantize(valuation.adjustedPrice, config.priceDecimals);
  const edgeYuan = mul(theo, div(fixed(config.edgeBps), fixed('10000')));
  const minEdge = mul(tick, fixed(String(config.minEdgeTicks)));
  const edge = gt(edgeYuan, minEdge) ? edgeYuan : minEdge;

  let bid = floorToTick(sub(theo, edge), tick);
  let ask = ceilToTick(add(theo, edge), tick);

  const reasons = [...valuation.reasons];
  const boundSpot = fixed(spotYuan);

  if (lt(bid, fixed('0'))) bid = fixed('0');
  // wire.md 公开界限：call 价格上限为标的价
  if (contract.type === 'call' && gt(ask, boundSpot)) {
    ask = floorToTick(boundSpot, tick);
    reasons.push(Reason.QUOTE_BOUND_CONFLICT);
  }
  // put 上限为贴现行权价，曲面投影已保证，这里再做一层防御
  if (contract.type === 'put' && gt(ask, fixed(contract.strike))) {
    ask = floorToTick(fixed(contract.strike), tick);
  }
  if (!gt(ask, bid)) {
    return {
      ok: false,
      reasons: [...reasons, Reason.QUOTE_BOUND_CONFLICT],
      bid: toString(bid, 2), ask: toString(ask, 2), theo: toString(theo, 2),
    };
  }

  const quote = {
    id: exchange.nextQuoteId(contract.id, surfaceVersion),
    cycleId,
    contract: contract.id,
    bid: toString(bid, config.priceDecimals),
    ask: toString(ask, config.priceDecimals),
    theo: toString(theo, config.priceDecimals),
    rawTheo: toString(quantize(valuation.rawPrice, config.priceDecimals), config.priceDecimals),
    qty: maxQty, // 风险模块最终缩量后改写
    filledQty: '0',
    placedAt: nowMs,
    expiresAt: nowMs + config.quoteTtlMs,
    surfaceVersion,
    feeCentsPerContract: config.optionFeeCents,
    multiplier: contract.multiplier,
    basis: {
      cycleId,
      contract: contract.id,
      surfaceVersion,
      surfaceEventId: surfaceSnapshot.eventId,
      surfacePublished: surfaceSnapshot.raw.published,
      ratesBps: surfaceSnapshot.ratesBps,
      nodes: surfaceSnapshot.nodes,
      spotEventId: spotRecord.eventId,
      spotPublished: spotRecord.raw.published,
      spot: spotRecord.raw,
      usedVol: toString(quantize(valuation.usedVol, 6), 6),
      rawVol: toString(quantize(valuation.rawVol, 6), 6),
      rawPrice: toString(quantize(valuation.rawPrice, 6), 6),
      adjustedPrice: toString(quantize(valuation.adjustedPrice, 6), 6),
      maxAdjust: toString(quantize(valuation.maxAdjust, 6), 6),
      materialAdjust: valuation.materialAdjust,
      t: Number(Number(valuation.t).toFixed(8)),
      reasons,
      generatedAt: new Date(nowMs).toISOString(),
      ttlMs: config.quoteTtlMs,
    },
  };
  return { ok: true, quote, reasons };
}

// 一条双侧报价在交易所拆为两条方向化在挂记录（bid=我们买入、ask=我们卖出），共享同一 basis
export function splitSides(quote) {
  return ['buy', 'sell'].map((side) => ({
    id: `${quote.id}:${side === 'buy' ? 'bid' : 'ask'}`,
    parentId: quote.id,
    cycleId: quote.cycleId,
    contract: quote.contract,
    side,
    price: side === 'buy' ? quote.bid : quote.ask,
    qty: quote.qty,
    filledQty: '0',
    placedAt: quote.placedAt,
    expiresAt: quote.expiresAt,
    surfaceVersion: quote.surfaceVersion,
    feeCentsPerContract: quote.feeCentsPerContract,
    multiplier: quote.multiplier,
    basis: quote.basis,
  }));
}
