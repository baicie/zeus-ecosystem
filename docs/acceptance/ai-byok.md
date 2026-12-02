# AI BYOK 产品验收

**日期** 2026-12-02（报告）；2026-12-03（按当前门禁源码复核）
**报告** `apps/ai-workbench/temp/ai-workbench-byok/report.json` — 23 项通过，`passed: true`
**报告源码** `e65d0e6fefd32ed14255d3b9352cb30cf4a6875c`
**门禁** `apps/ai-workbench/scripts/checks/check-ai-workbench-byok.ts`

同版本恢复是另一份验收，见 [`ai-byok-restore.md`](./ai-byok-restore.md)。

## 这份报告是什么

浏览器驱动真实页面，Gateway 是确定性的 fixture（不是 mock 的函数调用，是一个真实的
HTTP 服务）。因此它验证的是**产品行为**，不是「页面上有个按钮」。

## 覆盖的能力

| 能力 | 检查项 |
| --- | --- |
| 配置流程 | 打开设置 → 创建并解锁 vault → 保存 provider，并检查保存状态 |
| 密钥安全 | 扫描已知的三个 IndexedDB 数据库及 `indexedDB.databases()` 枚举出的数据库、localStorage、sessionStorage、`document.cookie`；报告 `storageLeakCheck.checked` 与实际 `leaked` 列表 |
| 发送与流式 | 回复逐段渲染；第二轮带走完整历史且顺序正确 |
| 取消 | 生成可以被停止；两轮之后 composer 只有一个 |
| 错误处理 | 401 / 403 / 404 / 429 / 500 分别呈现为对应错误 |
| 异常流 | `split`（事件被拆包）、`nodone`（无终止事件）、`partial`（上游中途失败）、`reasoning`（推理增量） |
| 推理增量 | 推理内容**不**作为答案显示 |
| Vault | 锁定后禁止输入；用口令重新解锁；错误口令被拒绝 |
| 持久化 | 会话文本在页面刷新后仍在；不额外断言 vault 或 provider 也持久化 |
| 页面 | 零 page error |

`document.cookie` 只包含页面脚本可见的 cookie，不包含 HttpOnly cookie。这个检查证明的是
BYOK 明文 API key 没有出现在上述页面可访问的存储中，不是对浏览器全部存储的穷举。

已保存的报告生成早于 `document.cookie` 扫描和 `storageLeakCheck` 字段加入当前门禁，
因此它不能作为「报告已经覆盖 cookie」的运行证据；当前源码的 cookie 覆盖由
`scripts/__tests__/deployment/byok-restore-contract.test.mjs` 锁定。

## 这份报告不能证明什么

- **没有对真实商业 Provider 发过请求。** fixture 是确定性的，这一点是刻意的：把一个
  真实模型接进验收会让结果随它的版本变化。LIVE 验收需要真实且已授权的凭据；没有凭据时
  状态是 `LIVE_BLOCKED`，不是「已验证」。
- **已保存报告只有一个引擎（chromium）。** 门禁默认 chromium，可通过
  `ZEUS_AI_WORKBENCH_BROWSERS` 选择更多引擎；不能把单引擎报告写成多引擎结论。
- **不证明跨版本升级。** 跨版本由独立的 baseline → candidate → baseline 演练证明；
  同版本恢复与 E3 的边界见 [`ai-byok-restore.md`](./ai-byok-restore.md)。

## 同版本恢复的边界

`CURRENT_VERSION_RESTORE` 只重放同一个 BYOK 镜像，不是跨版本演练。恢复后的 `read` 只有
`vault`、`thread`、`providerProfile` 三项同时为真才返回 `ok`；全新的浏览器 profile 必须
三项都不存在才通过 fresh 负向对照。恢复报告里的 `e3Status` 与 `linuxAmd64Qualified`
是独立门槛。macOS arm64 本地运行只能得到 `ENVIRONMENT_BLOCKED`；GitHub 托管的
`ubuntu-24.04` 独立运行已得到 `QUALIFIED`，两者不得混写。完整流程见
[`ai-byok-restore.md`](./ai-byok-restore.md)。

## 跨版本写读

`apps/ai-workbench/scripts/checks/rehearse-byok-cross-version.ts` 用真实 Docker 与
真实 Chromium 执行 `baseline → candidate → baseline`。baseline 是已发布的旧镜像
`7d439e7`，candidate 是 `zeus-ai-workbench:local`（产品文件与当前生产
`b7fd3a4/5a3ba00c` 相同，仅 `build-info.json` 不同）。候选读取旧版会话、追加消息并
新建会话，切回旧版后两个会话都可读。报告为 `zeus.ecosystem.ai-rehearsal/v1`，位于
`temp/rehearsal/`，不要求商业 Provider，也不冒充 LIVE。

## 与部署的关系

生产和部署验收检查的是另一件事：线上那个镜像会不会发起它不该发起请求。
2026-12-02 那次工作里有三条独立的代码路径在 BYOK 构建里探测 `/ai-host/`：

1. `createSseHostAdapter` 在模块作用域构造，session 一订阅就请求 `/ai-host/health`
2. `session.connect()` 无条件调用，打开事件流
3. read-only 探测无条件 `fetch('/ai-host/health')`

三条都修了（`b7fd3a4`、`7d439e7`、`a0ded91`），修法各不相同：一个不建 adapter，
一个不连接，一个不探测。这解释了为什么「页面零错误」是一条需要单独验证的结论，而不是
打包进 BYOK 检查里。
