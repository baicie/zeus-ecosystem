# AI BYOK 同版本恢复验收

**脚本** `scripts/deployment/restore-byok-baseline.mjs`
**浏览器检查** `apps/ai-workbench/scripts/checks/verify-byok-restore.ts`
**报告** `temp/deploy/production/ai/restore.json`
**静态契约** `scripts/__tests__/deployment/byok-restore-contract.test.mjs`

本页描述恢复门禁的边界。它不构成一次 E3 通过记录。

## 同版本恢复，不是跨版本

`CURRENT_VERSION_RESTORE` 拉取生产当前运行的同一个镜像 digest，启动、销毁、再启动同一份
镜像，并检查浏览器数据在容器替换后仍然存在。报告把边界写成：

- `kind: "CURRENT_VERSION_RESTORE"`
- `notA: "cross-version rehearsal"`

因此它不是跨版本升级演练。仓库里只有一个 BYOK 镜像；把同一版本运行两次不能证明
`BYOK_CROSS_VERSION`。后者的状态仍是 `NOT_RUN`，除非另有明确的跨版本报告。

## 隔离的 production compose 实例

恢复使用仓库的 production compose 文件，而不是用 `docker run` 重新拼装镜像参数。脚本为
本次运行创建独立 project：

- project 与容器名：`zeus-byok-restore-${process.pid}`
- 默认应用端口：`18193`；默认 fixture gateway 端口：`19599`
- `ZEUS_AI_WORKBENCH_ENV_FILE=/dev/null`
- `ZEUS_AI_WORKBENCH_IMAGE`：baseline 的 digest-pinned reference
- `DOCKER_DEFAULT_PLATFORM`：baseline 的 `linux/amd64`
- compose 从临时目录运行，结束和失败路径都会 `compose down --remove-orphans`

它不占用生产端口 `8083`，也不使用生产 project `zeus-ai-workbench`。仍在验证的是 production
compose 模板，但运行实例与生产隔离。

## 执行顺序

门禁的顺序是：

`pull → up → write → down → up → read → fresh（负向）→ down`

1. 用 `--platform` 拉取 baseline 记录的镜像，并核对 digest/identity。
2. 用 production compose 启动第一个实例，检查页面挂载点和入口脚本。
3. `write`：真实 Chromium profile 创建 vault、保存 provider profile，并通过 fixture
   gateway 发送一条消息。
4. `compose down`，销毁第一个容器。
5. 用同一 digest 和同一端口/域重新 `compose up`，确认容器 id 已更换。
6. `read`：同一浏览器 profile 重新打开页面，用同一口令解锁 vault，并检查 thread 与
   provider profile。
7. `fresh`：全新的浏览器 profile 访问同一 origin，作为负向对照。
8. 无论成功或失败，最终执行 `compose down`，并清理临时 profile。

## read 的三项强断言

`read` 的 `ok` 不是一个总的“页面看起来正常”，而是三个独立事实同时成立：

```ts
ok: checked.vault && checked.thread && checked.providerProfile
```

- `vault`：页面加载时已解锁，或用恢复前的同一口令成功解锁。
- `thread`：恢复后的 `byok-thread` 仍包含写入阶段的固定消息。
- `providerProfile`：provider 列表中仍包含写入阶段保存的 profile 名称。

任何一项缺失都会让 `read` 失败。外层脚本只有在 `ran === true` 且 `passed === true` 时才
接受该阶段。

## fresh 负向对照

`fresh` 使用一个从未访问过该 origin 的新 profile。只有页面确实读到了非 `null` 的状态，
并且 vault、thread、providerProfile 三项都不存在时，它才返回 `ok: true`。如果页面没有
加载完成，或任一历史数据出现在新 profile 中，这个负向对照失败；它不能用“没找到”掩盖
“页面没渲染”。

外层脚本还会再次要求 fresh 的 `checked` 全部为 `false`，否则恢复报告失败。

## 报告字段

恢复报告包含以下字段：

| 字段 | 含义 |
| --- | --- |
| `environment` | 实际 host 的 platform/arch/kernel，以及 Docker engine 的 platform/arch/kernel |
| `linuxAmd64Qualified` | 仅当 host 是 Linux x64 **且** Docker engine 也是 Linux x64 时为 `true` |
| `e3Status` | 仅当 `linuxAmd64Qualified && passed` 时为 `QUALIFIED`，否则为 `ENVIRONMENT_BLOCKED` |
| `freshProfile` | fresh 阶段的运行包装；必须 `ran: true`、`passed: true`，且 `detail.checked` 三项都为 `false` |
| `mechanism` | 固定为 `production-compose` |

此外还有 `browserPersistence`，其中 `read` 的 `ok` 必须同时满足上述三项；`passed` 只代表
本地恢复机制通过，不等同于 E3 通过。

## 当前 macOS arm64 与 E3

当前开发机是 macOS arm64。即使 Docker Desktop 能运行 `linux/amd64` 容器，
`process.platform` 仍是 `darwin`、`process.arch` 仍是 `arm64`，不满足
`linuxAmd64Qualified` 的 host 条件。因此这里只能得到：

```text
e3Status: "ENVIRONMENT_BLOCKED"
```

真实的 E3 必须在独立的 Linux AMD64 host 和 Linux AMD64 Docker engine 上运行。Docker
Desktop 的模拟执行不算这个独立环境。

不得宣称 E3 已完成，除非有一份恢复报告同时满足：`passed: true`、
`browserPersistence.ran: true`、`linuxAmd64Qualified: true`、`e3Status: "QUALIFIED"`。

## 2026-12-03 实际运行

`node scripts/deployment/restore-byok-baseline.mjs` 在 macOS arm64 上实际执行：

- production compose 拉起 `linux/amd64` 镜像，页面与镜像身份匹配；
- 容器销毁并由同一 digest 重建，容器 id 改变；
- `read` 用同一口令解锁 vault，thread 与 provider profile 均存在；
- `fresh` 新 profile 三项均为空；
- 报告 `passed: true`，但 `linuxAmd64Qualified: false`、`e3Status: "ENVIRONMENT_BLOCKED"`。

因此本次证明了恢复机制，不证明 E3。报告见 `temp/deploy/production/ai/restore.json`。
第一次真实运行曾在 `read` 中把 vault 的异步首帧 `empty` 误读为“vault 丢失”；检查器现在
等待 `vault-state` 落定为 `locked`/`unlocked` 再判断，产品数据本身仍在 IndexedDB 中。
