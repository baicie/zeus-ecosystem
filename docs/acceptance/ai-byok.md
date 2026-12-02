# AI BYOK 产品的实际验收

**日期** 2026-12-02
**证据** `apps/ai-workbench/temp/ai-workbench-byok/report.json` — 23 项全过，`passed: true`
**源码** `fbc1908a2fc1`

---

## 这份报告是什么

浏览器驱动真实页面，Gateway 是确定性的 fixture（不是 mock 的函数调用，是一个真实的
HTTP 服务）。因此它验证的是**产品行为**，不是「页面上有个按钮」。

## 覆盖的能力

| 能力 | 检查项 |
| --- | --- |
| 配置流程 | 打开设置 → 创建并解锁 vault → 保存 provider |
| 密钥安全 | **API key 不在任何浏览器存储中**：IndexedDB、localStorage、sessionStorage、cookie 都没有明文 |
| 发送与流式 | 回复逐段渲染；第二轮带走完整历史且顺序正确 |
| 取消 | 生成可以被停止；两轮之后 composer 只有一个 |
| 错误处理 | 401 / 403 / 404 / 429 / 500 分别呈现为对应错误 |
| 异常流 | `split`（事件被拆包）、`nodone`（无终止事件）、`partial`（上游中途失败）、`reasoning`（推理增量） |
| 推理增量 | 推理内容**不**作为答案显示 |
| Vault | 锁定后禁止输入；用口令重新解锁；错误口令被拒绝 |
| 持久化 | 会话在页面刷新后仍在 |
| 页面 | 零 page error |

## 这份报告不能证明什么

- **没有对真实商业 Provider 发过请求。** fixture 是确定性的，这一点是刻意的：把一个
  真实模型接进验收会让结果随它的版本变化。Task D3 要求的 LIVE 验收需要真实且已授权的
  凭据；没有凭据时状态是 `LIVE_BLOCKED`，不是「已验证」。
- **样本只有一个引擎（chromium）。** BYOK 的交互是 DOM 与 fetch，跨引擎差异小于渲染
  差异；Firefox 与 WebKit 由 CSP 与 visual gate 覆盖。

## 与部署的关系

生产和部署验收检查的是另一件事：线上那个镜像会不会发起它不该发起请求。
2026-12-02 那次工作里有三条独立的代码路径在 BYOK 构建里探测 `/ai-host/`：

1. `createSseHostAdapter` 在模块作用域构造，session 一订阅就请求 `/ai-host/health`
2. `session.connect()` 无条件调用，打开事件流
3. read-only 探测无条件 `fetch('/ai-host/health')`

三条都修了（`b7fd3a4`、`7d439e7`、`a0ded91`），修法各不相同：一个不建 adapter，
一个不连接，一个不探测。这解释了为什么「页面零错误」是一条需要单独验证的结论，而不是
打包进 BYOK 检查里。
