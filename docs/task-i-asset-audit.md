# Task I — 最终资产清理核查

最后更新：2026-11-29。

## Core

| 资产 | 状态 |
| --- | --- |
| `deploy/` | 不存在（#426） |
| `scripts/release/deployment-*` | 不存在 |
| `host-deployment-{prepare,stage2}.yml` | 不存在 |
| `docs/deployment/host-validation.md` | **已修正**（#428 → `300c45f6`）：指向已删除命令的那节改为迁移映射 |
| `write-provenance.ts` | **保留**，见下 |
| `docs/` 的 Vue 插值崩溃 | **已修正**（#429）：9 处 `{{ }}` 用 `<v-pre>` 包裹 |

### `write-provenance.ts` 的结论：不删

| 核查项 | 结果 |
| --- | --- |
| 静态调用方 | 只有 `package.json` 的 `release:provenance` |
| Workflow 引用 | 无 |
| 文档入口 | 只在历史记录里出现 |
| CLI 用户 | **无法核实** |

它的文件头写着输出「consumed by online acceptance」，而线上验收已迁到 Ecosystem。
但「没有工作流调用」不等于「没有人手工调用」——`package.json` 脚本正是人工入口。

**删除属于单独决定**，需要先搜发布记录里有没有手工调用的痕迹。本轮不删。

### Core 保留的示例（14 个）

`counter`、`context`、`light-dom-slots`、`headless`、`react-wrapper`、
`registry-react`、`registry-vue`、`next-boundary`、`fixtures` 等，都是编译目标的
回归场景，被 Core 自己的门禁使用。**没有删除任何一个。**

## Ecosystem

### 没有重复的基础设施

| 关注点 | 实现 | 重复？ |
| --- | --- | --- |
| 部署引擎 | `scripts/deployment/transaction.mjs` | 唯一 |
| 事务日志 | `scripts/deployment/journal.mjs` | 唯一 |
| 批准计划 | `scripts/deployment/approved-plan.mjs` | 唯一 |
| 证据包 | `scripts/deployment/release-evidence.mjs` | 唯一 |
| CLI 入口 | `scripts/deploy.mjs` | 唯一 |

`scripts/release/deployment-plan.mjs` 与 `deploy:plan` 不是两套：前者是后者的实现，
只有 `deploy:plan` 这个入口可达。

### 一处真实的实现缺口（不是重复）

`deploy:approve --unit` 能生成单单元计划，但事务只能执行完整栈。本轮在
`deploy:production` 里拒绝了非 `full-stack`，见 `docs/task-h-production-handover.md`。

## UI

**未核查。** 本轮 UI 的工作限于确认 #175 已合并、CI 与 docs 通过。

「AI Workbench / AI Host 的旧实现是否仍被生产使用」需要生产主机访问——现在标记
`UNKNOWN`。在确认生产入口仍在使用之前，**不得删除**。

## 结论

本轮没有删除任何文件。修正了两个会误导人的东西（部署 runbook、Docs 构建），记录
了一个待决的孤儿脚本，其余保持原样。

在有生产访问、镜像推送与观察期之前，删除都是过早的。
