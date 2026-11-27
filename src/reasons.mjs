// 无法报价/无法执行的公开原因码，所有阻断都必须在输出中保留原因。
export const Reason = Object.freeze({
  NO_SPOT: 'NO_SPOT',                       // 没有已公布的标的盘口
  SPOT_STALE: 'SPOT_STALE',                 // 标的盘口超过 10 秒 TTL
  NO_VOL: 'NO_VOL',                         // 没有任何可用波动率节点
  VOL_NODE_MISSING: 'VOL_NODE_MISSING',     // 该行权价缺节点，依赖插值
  VOL_NODE_NOISY: 'VOL_NODE_NOISY',         // 节点超出噪声口径被剔除
  VOL_EXTRAPOLATED: 'VOL_EXTRAPOLATED',     // 超出有效节点范围，平坦外推
  PARAM_NOT_VISIBLE: 'PARAM_NOT_VISIBLE',   // 参数尚未公布
  PARAM_EXPIRED: 'PARAM_EXPIRED',           // 参数超过报价有效期
  PARAM_VERSION_UNKNOWN: 'PARAM_VERSION_UNKNOWN',
  CONTRACT_DISABLED: 'CONTRACT_DISABLED',   // 做市员手动停用
  CONTRACT_EXPIRED: 'CONTRACT_EXPIRED',     // 已过到期日
  SURFACE_ARBITRAGE: 'SURFACE_ARBITRAGE',   // 曲面套利矛盾且无法修复
  SURFACE_ADJUSTED: 'SURFACE_ADJUSTED',     // 原始价格违反无套利，已按公开界限投影修复
  QUOTE_BOUND_CONFLICT: 'QUOTE_BOUND_CONFLICT',
  QUOTE_TTL_EXPIRED: 'QUOTE_TTL_EXPIRED',   // 报价超过 30 秒有效期
  RISK_LIMIT: 'RISK_LIMIT',                 // 风险额度不足，缩量或撤回
  RISK_HALT: 'RISK_HALT',                   // 即使零新增承诺仍越限，停止新增
  HEDGE_NO_DEPTH: 'HEDGE_NO_DEPTH',
  HEDGE_CASH: 'HEDGE_CASH',
  HEDGE_LOT: 'HEDGE_LOT',
  HEDGE_INVENTORY: 'HEDGE_INVENTORY',
  HEDGE_IN_FLIGHT: 'HEDGE_IN_FLIGHT',
  SETTLEMENT_NO_SPOT: 'SETTLEMENT_NO_SPOT',
  FILL_UNKNOWN_QUOTE: 'FILL_UNKNOWN_QUOTE',
  FILL_SIZE_EXCEEDED: 'FILL_SIZE_EXCEEDED',
  FILL_SIDE_MISMATCH: 'FILL_SIDE_MISMATCH',
  CANCEL_UNKNOWN_QUOTE: 'CANCEL_UNKNOWN_QUOTE',
});

export const ReasonText = Object.freeze({
  NO_SPOT: '无已公布标的盘口',
  SPOT_STALE: '标的盘口超过10秒TTL',
  NO_VOL: '无可用波动率节点',
  VOL_NODE_MISSING: '该行权价缺波动率节点，使用插值',
  VOL_NODE_NOISY: '波动率节点超噪声口径被剔除',
  VOL_EXTRAPOLATED: '超出有效节点范围，平坦外推',
  PARAM_NOT_VISIBLE: '参数版本尚未公布',
  PARAM_EXPIRED: '波动率参数已过30秒报价有效期',
  PARAM_VERSION_UNKNOWN: '参数版本不存在',
  CONTRACT_DISABLED: '合约已被做市员停用',
  CONTRACT_EXPIRED: '合约已到期',
  SURFACE_ARBITRAGE: '曲面存在套利矛盾且无法修复，禁止客户报价',
  SURFACE_ADJUSTED: '原始理论价违反无套利界限，已投影修复后报价',
  QUOTE_BOUND_CONFLICT: '买卖价无法同时满足无套利界限与最小跳价',
  QUOTE_TTL_EXPIRED: '报价超过30秒有效期',
  RISK_LIMIT: '风险额度不足，报价缩量或撤回',
  RISK_HALT: '存量在挂报价已使风险越过容忍限额，停止新增承诺',
  HEDGE_NO_DEPTH: '标的盘口深度不足',
  HEDGE_CASH: '可用资金不足以按最小手数对冲',
  HEDGE_LOT: '对冲量不足一手',
  HEDGE_INVENTORY: '标的库存约束无法满足',
  HEDGE_IN_FLIGHT: '对冲订单在途，不得按已对冲处理',
  SETTLEMENT_NO_SPOT: '到期结算缺标的价，暂挂结算',
  FILL_UNKNOWN_QUOTE: '成交找不到在挂报价',
  FILL_SIZE_EXCEEDED: '成交数量超过报价剩余数量',
  FILL_SIDE_MISMATCH: '成交方向与报价方向不符',
  CANCEL_UNKNOWN_QUOTE: '撤单回报找不到对应报价',
});
