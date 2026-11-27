# 数据契约

期权为欧式，以现金结算，金额以分计、标的价格采用元、小数使用十进制字符串。无股息，利率年化，年按365日，风险参数delta/gamma/vega为按multiplier折算的组合量，vega针对绝对波动率变化0.01。无套利界限针对同到期、同类型看涨价格：非负、上限标的价格，随strike不增且凸，斜率不得小于负贴现因子；报价最小档0.01元。报价有效期30秒，spot数据TTL10秒。如何构建满足约束曲面、分配风险预算及安排对冲由产品决定，必须在输出中保留实际使用参数。

session.json 的 entities 为初始登记资料，events 为按 sequence 送达的事实或用户请求。observedAt 是导入观察时间；业务生效时点取载荷中的 date、at、effective、block 等字段，不因数组位置改变这些时点。type 标识记录类别，payload 保留原始业务字段；请求不是已经发生的结果。例中回报用可读 instruction、request、trade、group 等关联键；实际执行可为请求生成稳定身份并在查询中返回映射。

金额和数量采用十进制整数字符串；业务协议明确的小数率、价格和风险值使用十进制字符串，不使用二进制浮点隐式改写输入。Bps为万分比，时间为UTC；未提供业务日期的报价在观察日生效。status中的pending或未知不等于失败，显式的done/paid/settled/accepted依其事件种类解释。

事件种类与载荷字段：
- spot：ask, bid, depth, published。
- vol_surface：nodes, ratesBps, version。
- quote_cycle：id。
- option_fill：contract, price, qty, quoteVersion, side。
- cancel_reply：contract, quoteVersion, status。
- hedge_fill：price, qty, side, underlying。

这些输入可复制并修改为新的独立会话；它们没有预存成交分配、决策结果或业务账目。

alternative.json 是独立会话，改变了一项实际输入事实；不要把两个会话合并成同一业务事件流。

行情与波动率记录的published是对业务可见的时点，observedAt是本地收到时点；quote_cycle没有独立at时使用observedAt评估数据可见性与TTL。样例中报价前已收到相关观测，仍需自行检查价格约束。
