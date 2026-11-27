// 组合风险：真实头寸 + 所有在挂报价（含撤单仍 pending 的旧报价）的全部成交最坏情形。
// 已挂但未成交报价可能同时被击中；改单期间新旧并存，同样计入。
// 在途对冲不视为已成交，不得按理想对冲头寸扩大报价。
import { yuanToCents } from './decimal.mjs';
import { Reason } from './reasons.mjs';

// 某一组报价全部成交后的组合敏感度区间
export function exposureIntervals({ account, liveQuotes, valuations }) {
  let dLo = 0, dHi = 0, gAbs = 0, vAbs = 0;
  let cashWorst = account.cashCents; // 分；最坏（最小）现金
  let optDelta = 0, optGamma = 0, optVega = 0;

  for (const [id, pos] of account.positions) {
    if (pos.qty === 0n) continue;
    const v = valuations.get(id);
    const q = Number(pos.qty);
    optDelta += v.delta * q;
    optGamma += v.gamma * q;
    optVega += v.vega * q;
  }
  dLo = dHi = optDelta;
  gAbs = Math.abs(optGamma);
  vAbs = Math.abs(optVega);

  const bidImpact = { delta: 0, gammaAbs: 0, vegaAbs: 0, cashCents: 0n };
  const askImpact = { delta: 0, gammaAbs: 0, vegaAbs: 0, cashCents: 0n };

  for (const q of liveQuotes) {
    const v = valuations.get(q.contract);
    const mult = BigInt(v.multiplier);
    const feeCents = BigInt(q.qty) * BigInt(q.feeCentsPerContract);
    const premiumCents = yuanToCents(q.price) * mult * BigInt(q.qty);
    if (q.side === 'buy') {
      // 我们买入：头寸 +q，现金流出
      const d = v.delta * Number(q.qty);
      dLo += d; dHi += d;
      gAbs += Math.abs(v.gamma * Number(q.qty));
      vAbs += Math.abs(v.vega * Number(q.qty));
      cashWorst -= premiumCents + feeCents;
      bidImpact.delta += d; bidImpact.gammaAbs += Math.abs(v.gamma * Number(q.qty));
      bidImpact.vegaAbs += Math.abs(v.vega * Number(q.qty));
      bidImpact.cashCents -= premiumCents + feeCents;
    } else {
      const d = -v.delta * Number(q.qty);
      dLo += d; dHi += d;
      gAbs += Math.abs(v.gamma * Number(q.qty));
      vAbs += Math.abs(v.vega * Number(q.qty));
      cashWorst += premiumCents - feeCents;
      askImpact.delta += d; askImpact.gammaAbs += Math.abs(v.gamma * Number(q.qty));
      askImpact.vegaAbs += Math.abs(v.vega * Number(q.qty));
      askImpact.cashCents += premiumCents - feeCents;
    }
  }

  return {
    delta: [Math.min(dLo, dHi), Math.max(dLo, dHi)],
    gammaAbs: gAbs,
    vegaAbs: vAbs,
    cashWorstCents: cashWorst,
    bidImpact,
    askImpact,
    current: { delta: optDelta, gamma: optGamma, vega: optVega, cashCents: account.cashCents },
  };
}

// 标的库存区间：真实库存 + 全部在挂报价全成交后的期权 delta 等价股数（展示用）
export function underlyingExposure({ account, liveQuotes, valuations }) {
  let eqShares = 0;
  for (const q of liveQuotes) {
    const v = valuations.get(q.contract);
    eqShares += (q.side === 'buy' ? 1 : -1) * v.delta * Number(q.qty);
  }
  return {
    actual: account.underlying,
    deltaEquivalentIfAllFill: account.underlying + BigInt(Math.round(eqShares)),
  };
}

export function hardLimits(entities, config) {
  const tol = config.tolerancePct;
  const lim = entities.riskLimits;
  const num = (key) => Number(lim[key]);
  return {
    delta: num('delta') * (1 + (tol.delta ?? 0) / 100),
    gamma: num('gamma') * (1 + (tol.gamma ?? 0) / 100),
    vega: num('vega') * (1 + (tol.vega ?? 0) / 100),
    cashCents: -BigInt(Math.round(num('cash') * (1 + (tol.cash ?? 0) / 100))), // 现金最坏不得低于 -硬线
    inventoryLow: BigInt(Math.floor(config.minUnderlying * (1 - (tol.inventory ?? 0) / 100))),
    inventoryHigh: BigInt(Math.ceil(config.maxUnderlying * (1 + (tol.inventory ?? 0) / 100))),
    soft: {
      delta: num('delta'), gamma: num('gamma'), vega: num('vega'),
      cashCents: -BigInt(num('cash')),
      inventoryLow: BigInt(config.minUnderlying),
      inventoryHigh: BigInt(config.maxUnderlying),
    },
  };
}

// 检查一组在挂报价是否满足硬线
export function checkLimits(exposure, limits, underlyingInfo) {
  const breaches = [];
  if (Math.abs(exposure.delta[0]) > limits.delta || Math.abs(exposure.delta[1]) > limits.delta) {
    breaches.push({ metric: 'delta', value: Math.max(Math.abs(exposure.delta[0]), Math.abs(exposure.delta[1])), limit: limits.delta });
  }
  if (exposure.gammaAbs > limits.gamma) breaches.push({ metric: 'gamma', value: exposure.gammaAbs, limit: limits.gamma });
  if (exposure.vegaAbs > limits.vega) breaches.push({ metric: 'vega', value: exposure.vegaAbs, limit: limits.vega });
  if (exposure.cashWorstCents < limits.cashCents) breaches.push({ metric: 'cash', valueCents: exposure.cashWorstCents.toString(), limitCents: limits.cashCents.toString() });
  const u = underlyingInfo;
  if (u.actual < limits.inventoryLow || u.actual > limits.inventoryHigh) {
    breaches.push({ metric: 'inventory', value: u.actual.toString(), low: limits.inventoryLow.toString(), high: limits.inventoryHigh.toString() });
  }
  return breaches;
}

// 对单档新报价求可执行张数（0..maxQty），要求与全部既有在挂报价合并后满足硬线。
// 返回 { qty, breachesAtFull, halt }；halt=true 表示存量报价本身已越线。
export function sizeNewQuote({ candidate, existingQuotes, account, valuations, limits, maxQty, underlyingInfo }) {
  const base = exposureIntervals({ account, liveQuotes: existingQuotes, valuations });
  const baseBreaches = checkLimits(base, limits, underlyingInfo);
  if (baseBreaches.length) {
    return { qty: 0, halt: true, baseBreaches, tried: [] };
  }
  const tried = [];
  for (let q = maxQty; q >= 0; q--) {
    const trial = q === 0 ? [] : [{ ...candidate, qty: q }];
    const exp = exposureIntervals({
      account,
      liveQuotes: [...existingQuotes, ...trial],
      valuations,
    });
    const breaches = checkLimits(exp, limits, underlyingInfo);
    tried.push({ qty: q, breaches: breaches.map((b) => b.metric) });
    if (breaches.length === 0) return { qty: q, halt: false, baseBreaches: [], tried };
  }
  return { qty: 0, halt: false, baseBreaches: [], tried };
}
