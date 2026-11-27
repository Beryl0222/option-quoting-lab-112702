# 期权做市的波动率报价与成交后风险处置

本项目资料用于本地期权做市的波动率报价与成交后风险处置业务演练。所有客户、账户、市场和交易都是合成内容，金额口径与业务日历见 [数据契约](docs/wire.md)，实现口径与模块职责见 [设计说明](docs/design.md)。

运行环境为 Node.js 22.23.4，无第三方运行时依赖。准备依赖使用 `npm ci --ignore-scripts`。

## 资料与行情服务

- `npm run inspect` 查看原始资料；`npm run feed` 启动本机只读资料服务，
  启动输出提供实际端口，`GET /session.json` 返回整个会话。该服务只提供事实输入，不受理交易。
- `fixtures` 保存合成输入，`tools` 是读取工具，`test` 是自动检查，`docs` 是格式与领域约定。
- `alternative.json` 是独立会话，仅改变一项实际输入事实（首个 spot 的 depth），不会与主会话合并。

## 做市报价服务（src/ + bin/）

服务只连接合成行情（只读 HTTP 或本地文件）与进程内模拟交易所，不连接真实交易账号。

```bash
# 回放整个会话，输出估值与真实成交分栏的完整报告
node bin/desk-cli.mjs replay fixtures/session.json --out report.json

# 对接本机行情服务
PORT=8731 npm run feed
node bin/desk-cli.mjs replay http://127.0.0.1:8731/session.json

# 查询：报价依据 / 成交依据 / 合约状态 / 费用后损益
node bin/desk-cli.mjs query fixtures/session.json pnl
node bin/desk-cli.mjs query fixtures/session.json quote <quoteId>
node bin/desk-cli.mjs query fixtures/session.json fill <eventId>
node bin/desk-cli.mjs query fixtures/session.json contract C100

# 做市员操作：启停合约、钉住/放开参数版本
node bin/desk-cli.mjs desk fixtures/session.json disable C100
node bin/desk-cli.mjs desk fixtures/session.json pin 1
node bin/desk-cli.mjs desk fixtures/session.json latest
```

关键业务口径：

- 报价只使用 `published <= 评估时间` 的数据；spot TTL 10 秒、参数与报价有效期 30 秒，
  缺标的价或参数过期即停止相应报价并保留原因码。
- 波动率节点缺失插值、噪声剔除、越界平坦外推；理论价经公开无套利界限
  （非负、上限标的价、随行权价不增且凸、斜率下界）投影修复，
  矛盾过大或无法修复的曲面不会进入客户报价，修复过程全部留痕。
- 风险按真实头寸 + **全部在挂报价同时成交**的最坏情形计量；撤单 pending 的旧单与改单并存期新单都计入。
  成交后立即重估并决定报价保留、缩量或撤回；守不住硬线时进入 halt 并暴露风险。
- 对冲受标的最小手数、可用资金、盘口深度与库存上下限约束，可部分成交；
  在途不视为已对冲。到期合约停止计敏感度，结算现金保留在账户。
- 参数版本切换不改写任何历史成交使用的价格与风险依据。

## 自动检查

- `npm test`：62 个测试，覆盖十进制口径、BS 定价、时间可见性、曲面无套利修复、
  交易所订单状态机、TTL/参数过期、改单并存、成交校验、风险缩量/halt、对冲约束、到期结算与回放报告。
- `npm run build`：对 `src/`、`bin/`、`tools/`、`test/` 全部文件做语法检查。
