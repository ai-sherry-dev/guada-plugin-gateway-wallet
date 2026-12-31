# 中转余额（gateway-wallet）

> v0.6.0 起合并了原 **cpa-quota** 插件：中转站余额与 CPA（CliProxyAPI）额度在同一个悬浮窗里，
> 每个实例单独一个小球（分离式竖排、整体拖拽），不做跨源聚合。

GuaDa 的**中转站余额悬浮窗**：读站点账本上的**真实余额与今日实扣**（不是本地 token × 单价的估算），
常驻小球显示合计，点开看每个站点的余额 / 今日 / 累计 / 趋势 / 令牌信息。

移植自 [dsh-gateway-wallet](https://github.com/MuAllen/dsh-gateway-wallet)（MIT）的思路：
**不猜**——每套账本用自己的口径读，认不出程序就明说，不按另一套换算。

## 支持的站点

| 站点程序 | 接口 | 读到什么 |
|---|---|---|
| **Sub2API** | `GET /v1/usage` | 余额、今日实扣（含标价对比）、累计已用、token 桶、RPM/TPM、套餐 |
| **New API**（含 One API / Veloera / OneHub / DoneHub 等分支） | `GET /api/usage/token/`，改版分支回退 `/api/user/self` | 额度（按 `quota_per_unit` + `price` 换算币种）、已用、令牌名/到期/模型限制、今日消费 |
| **DeepSeek 官方** | `GET /user/balance` | 余额、赠金、充值、其它币种 |

- **New API 今日消费**三级降级：`/api/log/self/stat` → `/api/data/self` → `/api/log/token` 翻页聚合；都不行就显示「—」并说明原因。
- `unlimited_quota` 只标「这把 key 额度不限」，**不**写成账户余额不限。
- 站点没公布的字段显示「—」，不填 0。

## 识别（不猜）

不带密钥探测 `/api/status` 与 `/v1/usage`：

| 结论 | 判定 | 展示 |
|---|---|---|
| `newapi` | `/api/status` 存在**且内容像 New API**（带 `quota_per_unit` / `quota_unit` / `success` 等） | 正常读账本 |
| `sub2api` | `/v1/usage` 存在且没有 `/api/status` | 正常读账本 |
| `not-newapi` | `/api/status` 有响应但内容是自研格式 | 「这个站有 /api/status 但不像 New API（自研面板）」 |
| `web-session-only` | 账本接口带 key 仍返回「用户未登录」 | 「只对网页登录态开放额度接口，API Key 读不到余额」 |
| `no-signature` / `unreachable` | 三套路径都不存在 / 连不上 | 明说 |

认出程序的结果缓存 1 小时；认不出的不缓存（避免一次抖动锁死）。

## 数据来源与安全

- **API Key 只在后端**：手动添加的写进本机插件数据目录的 `config.json`；从宿主供应商发现的**不落盘、插件里也没有 Key**——v6 用 `ctx.providerHttp.request()` 由宿主代发，插件只拿到状态码和响应体。完整 Key 只在宿主进程内作为请求头使用，**RPC 返回值只有脱敏的 `sk-••••abcd`**，也不写日志。
  - 数据目录：生产 `%USERPROFILE%.guadaplugins-datagateway-wallet`，开发态跟随宿主的 `USERDATA_DIR`（如 `.guada-dev`）。设置页会直接显示当前路径。
  - 注意：写入时用 `mode: 0o600`，但**在 Windows NTFS 上这个 mode 基本无效**（只映射只读位，实际权限继承自父目录 ACL）。需要更强的隔离请自行收紧该目录的 ACL，或把宿主数据目录放在加密卷里。
- **每日快照**落在 `dataDir/snapshots.json`（保留 90 天），用来画趋势和估算「约还能撑 N 天」：日均消耗取相邻两天的余额下降（充值上升不算），不足时退回站点今日实扣。
- 刷新失败**保留上次数字**并标注原因，不清空（否则看着像余额没了）。

## 界面

- **悬浮球**：合计余额（有人民币优先人民币），边框按最差站点着色；任一站点余额低于阈值或可撑天数不足时显示提醒点。
- **面板**：每个站点一张卡——余额 / 今日实扣 / 累计已用、14 天余额曲线（带最小/最大标注）、可撑天数、"更多"展开令牌信息与用量桶、底部标注读取时间与主机。
- **设置页**（设置 → 插件 → 中转余额）：站点与 Key、刷新间隔、余额阈值（¥ / $）、可撑天数阈值、宿主供应商的自动发现开关。

## 安装

```text
github:ai-sherry-dev/guada-plugin-gateway-wallet
local:<本插件目录>
```

## 开发

```bash
npm run check    # node --check 全部后端文件
npm test         # node:test，46 个用例；内置三种站点的进程内 mock，不访问外网
npm run build    # 前端 → frontend/dist/{WalletOverlay,WalletSettings}.{js,css}（产物需提交）
```

后端模块：

| 文件 | 职责 |
|---|---|
| `lib/money.js` | 金额模型（quota / USD / CNY）、额度换算、合计 |
| `lib/fingerprint.js` | 无密钥探测 + `/api/status` 内容校验 |
| `lib/adapters.js` | 三套账本读取（含 New API 今日消费三级降级） |
| `lib/history.js` | 每日快照、日均消耗、可撑天数 |
| `lib/store.js` | 配置与快照持久化 |
| `lib/provider-access.js` | 宿主供应商访问（v6 `ctx.providerHttp`：元信息 + 宿主代发，插件不接触 Key） |
| `lib/service.js` | 站点合并、刷新、评级、汇总 |

RPC：`get_state` / `discover` / `refresh` / `save_manual` / `update_settings` / `set_provider`。
槽位：`overlay`（immediate）+ `shell.titlebar` + `settings`。

## 已知限制

- 只对**网页登录态**开放的站点（返回「用户未登录」）读不到余额——这是站点接口设计，不是 Key 配错。
- 自研面板（`/api/status` 不是 New API 格式）不支持，会明确标注。
- DeepSeek 官方不提供今日消费。
- 有些分支把今日日志接口关掉了，此时只能看到余额与累计，没有今日实扣。

## 许可证

[MIT](./LICENSE)
