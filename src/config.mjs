// 做市台公开参数。研究员提交波动率曲面（事件或 submitSurface），
// 交易台通过这里的口径决定价差、数量、费用与容忍限额。
export const DEFAULT_CONFIG = Object.freeze({
  quoteTtlMs: 30_000,          // 报价有效期 30 秒（wire.md）
  spotTtlMs: 10_000,           // 标的盘口 TTL 10 秒
  paramTtlMs: 30_000,          // 新报价只允许使用 30 秒内公布的参数版本
  tick: '0.01',                // 最小报价档 0.01 元
  edgeBps: 150,                // 每半边价差 = 理论价 × 150bps，且不低于 1 tick
  minEdgeTicks: 1,
  maxQuoteQty: 3,              // 单档单边最大合约张数
  optionFeeCents: 2,           // 每张期权成交费用（分）
  hedgeFeeBps: 5,              // 对冲成交费用（名义金额 bps）
  maxUnderlying: 500,          // 标的库存上限（股）
  minUnderlying: 0,            // 不允许裸卖标的
  // 公开容忍限额：硬线 = 限额 × (1 + pct/100)，越线即停止新增承诺
  tolerancePct: { delta: 1, gamma: 1, vega: 1, cash: 1, inventory: 1 },
  // 波动率噪声口径：合法区间 (0, 3]；相对邻位线性插值偏离 > 0.25 视为噪声
  minVol: '0.01',
  maxVol: '3',
  noiseAbsVol: '0.25',
  repairMaxIter: 2000,
  repairTol: '0.0001',         // 无套利投影收敛容差（元）
  maxAdjustWarn: '0.05',       // 修复调整超过该值会在报价 basis 中显著标记
  ivTol: '0.00005',
  greekDecimals: 6,
  priceDecimals: 2,
  versionPolicy: 'latest',     // latest=自动使用最新可见版本；pinned=只走 switchVersion
});

export function makeConfig(overrides = {}) {
  const tol = { ...DEFAULT_CONFIG.tolerancePct, ...(overrides.tolerancePct ?? {}) };
  return { ...DEFAULT_CONFIG, ...overrides, tolerancePct: tol };
}
