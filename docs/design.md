# 做市报价服务设计

本服务只连接两类对象：**本地合成行情资料服务**（只读 HTTP，见 `tools/feed.mjs`）与
**进程内模拟交易所**（`SimExchange`）。不连接任何真实交易账号。

## 1. 模块划分

| 模块 | 职责 |
| --- | --- |
| `src/decimal.mjs` | 10^12 刻度定点十进制（bigint），金额/价格/波动率不经过二进制浮点回写 |
| `src/time.mjs` | UTC 毫秒时钟、365 日年分数、`published` 可见性与 TTL |
| `src/pricer.mjs` | 欧式 BS 定价与 delta/gamma/vega（vega 针对 0.01 波动率），含 IV 反推 |
| `src/surface.mjs` | 噪声节点剔除、缺失插值、平坦外推、call 价格域无套利投影与审计 |
| `src/marketdata.mjs` | spot/曲面的 as-of 存储：只用 `published <= now` 且未超 TTL 的数据 |
| `src/quoter.mjs` | tick 取整、edgeBps 价差、买卖界限、报价 basis 快照 |
| `src/risk.mjs` | 真实头寸 + 全部在挂报价的最坏敏感度区间、硬线检查、逐档缩量 |
| `src/hedge.mjs` | lot/深度/资金/库存约束下的对冲计划、在途跟踪、部分成交 |
| `src/account.mjs` | 现金（分）、标的库存、期权真实头寸、FIFO 已实现损益、到期结算 |
| `src/exchange.mjs` | 模拟交易所订单状态机；请求 ≠ 成交，pending ≠ 撤单 |
| `src/service.mjs` | 报价周期编排、成交处置、决策留痕、查询 |
| `src/replay.mjs` | 按 sequence 回放整个会话，产出估值/成交分栏报告 |
| `bin/desk-cli.mjs` | 命令行：replay / query / desk |

## 2. 时间与数据可见性

- 业务生效时点只取载荷字段（`published`、`date`、`at`、`effective`），不按数组位置推断。
- spot 仅在 `published <= now` 且年龄 ≤ 10 秒时可用；否则该周期停止全部报价并记 `SPOT_STALE`。
- 波动率参数仅在 `published <= now` 且年龄 ≤ 30 秒时可用于**新**报价；旧成交依据不受影响。
- 报价自身有效期 30 秒，超时后不再计入在挂风险。
- 研究员曲面通过 `vol_surface` 事件或 `MarketData.submitSurface` 进入，版本不可变。

## 3. 曲面治理（不能把套利矛盾直接用于客户报价）

1. **节点清洗**：波动率 outside (0.01, 3] 直接剔除；相对邻位线性插值偏离 > 0.25 视为噪声剔除，全部留审计。
2. **插值/外推**：缺失行权价在有效节点间线性插值（`VOL_NODE_MISSING`），越界平坦外推（`VOL_EXTRAPOLATED`）。
3. **BS 理论价**：按合约到期 T、曲面利率与清洗后 IV 计算。
4. **无套利投影**（同到期、同类型 call，wire.md 公开界限）：
   - 非负且不超过标的价；
   - 随行权价不增（斜率 s_i = p_i − p_{i+1} ≥ 0）；
   - 凸（相邻斜率递减 s_i ≥ s_{i+1}），用 PAVA 块合并；
   - 斜率下界 s_i/ΔK ≥ −贴现因子。
5. **阻断规则**：投影不收敛或残差不为零 → `SURFACE_ARBITRAGE`，该合约不报价；
   修复调整超过 `maxAdjustWarn`（默认 0.05 元）→ 视为曲面矛盾过大，同样禁止客户报价，
   但修复过程、原始价、修复价、调整量全部写入报价 basis 与周期快照。
6. put 由修复后的同履约 call 经 put-call parity 导出。

## 4. 报价与风险

- 每档报价同时挂买（我们买入）卖（我们卖出）两侧，价格按 edgeBps 对称展开并向最近 tick 取整，
  call 卖价不超过标的价，买价非负且 bid < ask；不满足时记 `QUOTE_BOUND_CONFLICT` 不报价。
- **在挂口径**：所有未收到终端撤单回报（accepted/done/paid/settled）的报价都计入风险，
  包括 `cancel_requested` 与撤单 `pending` 的旧单。改单时旧单与新单短暂并存，合并计量。
- **最坏情形**：假设全部在挂报价同时成交，叠加真实头寸得 delta/gamma/vega 与现金压力；
  买入侧权利金 + 费用是现金流出压力，卖出侧权利金单列流入。
- **硬线**：账户限额按 `tolerancePct` 放大为硬线。新报价从 maxQty 逐档向下试，
  取能与全部既有在挂单合并后通过硬线的最大张数；取不到则该侧不报价（`RISK_LIMIT`）。
- 存量在挂本身越线时先按 vega 贡献逐档缩量/撤回；若零新增承诺仍越线，记 `RISK_HALT` 并停止新增。
- 本周期已接受的新报价跨合约累积进后续合约的风险基准，避免多档合计绕开现金/希腊字母限额。

## 5. 成交与对冲

- 成交只来自 `option_fill` 事实；模拟交易所校验报价存在性、方向、剩余数量，拒绝项不改账户。
- 每笔成交冻结报价 basis（曲面版本、节点、spot 事件、IV、原始价/修复价、费用），
  之后切换参数版本不改写历史成交的价格与风险依据。
- 成交后用最新可见数据立即重估，决定其余报价保留、缩量或撤回。
- 对冲只针对**真实期权头寸 delta**，初始标的库存本身不触发交易。
  计划受 lot（向下取整）、盘口深度、可用资金（含费）、库存上下限约束；
  在途订单未完成前不追加同向承诺，深度为零时只暴露缺口（`HEDGE_NO_DEPTH`）。
- 对冲成交部分入账，未成交部分留在途；账户只反映实际成交，不按理想对冲头寸扩大报价。
- 到期后合约不再计未来敏感度；有真实头寸时按可见标的价现金结算，
  结算现金进入现金账本且不会消失，缺结算价则挂起（`SETTLEMENT_NO_SPOT`）。

## 6. 估值与真实成交分离

报告（`replay` 输出）顶层分栏：

- `valuation`：报价周期、报价簿、曲面估值快照、阻断原因、风险暴露、对冲计划（均为估值/请求）；
- `fills`：期权成交、对冲成交、结算、真实头寸（均为已发生事实）；
- `exchange`：在挂/已撤/已成交报价与撤单回报；
- `pnl`：现金、库存、费用合计、FIFO 已实现损益、浮动权益与费用后损益。

## 7. 做市员操作（`desk` 子命令或服务 API）

- `enableContract(id)` / `disableContract(id)`：启停单档合约，停用即撤在挂报价。
- `switchVersion(v)`：钉住参数版本；版本不存在返回 `PARAM_VERSION_UNKNOWN`。
- `setLatestPolicy()`：恢复自动使用最新可见版本。
- `queryQuote(id)` / `queryFill(eventId)` / `queryContract(id)` / `pnlSnapshot()`：
  查询每笔报价/成交使用的数据依据、实际与最坏风险、对冲缺口和费用后损益。

## 8. 可重复运行

- 纯函数式回放：同一份 fixture + 同一配置多次运行结果完全一致，无随机源、无真实时钟依赖
  （评估时间全部来自事件 `observedAt`/`published`）。
- `npm test` 运行 56 个自动检查；`npm run build` 对全部源码做语法检查。
