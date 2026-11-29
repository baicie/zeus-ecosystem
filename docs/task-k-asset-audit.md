# Task K — 三仓最终资产清理核查

最后更新：2026-11-29。

## Core

### 已确认不在 Core 的

| 资产 | 状态 |
| --- | --- |
| `deploy/` | 目录不存在 |
| `scripts/release/deployment-*` | 不存在 |
| `host-deployment-{prepare,stage2}.yml` | 不存在（#426 删除） |
| `deploy:stage1` / `deploy:stage2` 脚本 | 不存在 |

### 保留且有活消费者的

| 模块 | 调用方 | 职责 |
| --- | --- | --- |
| `scripts/release/network-policy.ts` | `online-url-policy.ts` | npm 发布期 URL 校验 |
| `scripts/release/build-info.ts` | `demo-pairing.ts`、`write-provenance.ts` | 发布产物身份、demo 配对 |

两者与 Ecosystem 的同名模块不重复：Core 那两份服务 npm 发布，Ecosystem 的
服务产品部署。两条代码路径。

### 孤儿脚本：`write-provenance.ts`

`package.json` 有 `"release:provenance": "tsx scripts/release/write-provenance.ts"`。
核查结果：

| 核查项 | 结果 |
| --- | --- |
| 静态调用方 | 只有 `package.json` 这一条 |
| `.github/workflows/` 引用 | **无** |
| 其他 package script | 无 |
| 文档入口 | 只在 `docs/internal/` 与 `docs/architecture/r19-scripts-audit.md` 的历史记录里被提到 |
| CLI 用户 | **无法核实** |

脚本自己的文件头写着它的输出「merged into one provenance.json consumed by
online acceptance」。线上验收已迁到 Ecosystem，而那边用
`scripts/release/build-info.mjs` 的 `createBuildInfo`，不读这个脚本的输出。

**未删除。** 理由：它是 Core 的代码，本轮 Core 的改动限于文档；「没有工作流调用」
不等于「没有人手工调用」——`package.json` 脚本正是人工入口。删除属于单独的清理
决定，应该先搜发布记录里有没有手工调用的痕迹，而不是夹在一份交接里顺手删。

本轮已做的事：把这个判断写进 `docs/task-m-asset-ownership.md`（Ecosystem 仓库），
让它成为一条有记录的待办，而不是一个没人知道的死文件。

### 文档

`docs/deployment/host-validation.md` 是**当前的操作 runbook**，但它的 §2 指向
`pnpm deploy:stage1`、`deploy/host-validation/` 与
`host-deployment-stage2.yml`——三者在 #426 里全删了。

照它执行的运维会得到一条 shell 错误，然后要自己判断是命令搬走了、改名了，还是
自己站错了分支。已修正（Core PR #428）：该节现在写明已迁移，把每个旧入口映射到
新入口，并给出当前的生产调用方式。

其余内容不动。`NOT_RUN` 状态与授权前置条件仍然准确，改写历史证据以匹配后来的
结构是这份任务禁止的行为。

`docs/deployment/` 下另有 5 份历史记录提到已迁移的脚本（`host-security-review.md`、
`r4-4-release-closure-2026-11-07.md` 等）。它们是**某次事故的记录**，不是操作
指南，因此不改写。

## Examples

Core 保留 14 个基础示例与 fixture：

```
admin  context  counter  devtools-panel  fixtures  headless
headless-demo  light-dom-slots  next-boundary  playground-editor
react-wrapper  registry-react  registry-vue  …
```

按职责分类：

| 类别 | 示例 | 归属 |
| --- | --- | --- |
| 框架回归 | `counter`、`context`、`light-dom-slots`、`headless` | Core（保留） |
| 互操作 | `react-wrapper`、`registry-react`、`registry-vue` | Core（保留） |
| 编译边界 | `next-boundary` | Core（保留） |
| fixture | `fixtures` | Core（保留） |
| 产品 Demo | `playground-editor`、`devtools-panel`、`admin` | 名义上属于 Ecosystem |

`playground-editor` 与 `devtools-panel` 仍作为编译目标的回归场景被 Core 的门禁
使用；`examples/admin` 已在 #418 删除。**本轮没有删除任何示例**——「为了目录
美观删除有价值的回归场景」是任务明确禁止的。

## UI

未核查。本轮的 UI 工作限于确认 #175 已合并、CI 与 docs 通过（见 Task A）。
「AI Workbench / AI Host 的旧实现是否仍被生产使用」需要生产主机访问，本轮标记
为 **UNKNOWN**（见 `docs/task-j-workflow-handover.md`）。在确认生产入口仍在使用之前，
不得删除。
