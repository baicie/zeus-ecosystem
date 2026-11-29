# Task K — Core 侧复验的真实状态

最后更新：2026-11-29。以下每条都来自一次真实运行。

## 结论

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| `check:native-install --version 0.2.0-rc.8` | **PASS** | 安装、加载、编译三步全过 |
| `check:create-zeus-versions` | **PASS** | 模板对 `0.2.0-rc.9` 一致 |
| `check:create-zeus-registry` | **不可完成** | `0.2.0-rc.9` 未发布 |
| `check:canary-readiness` | **NOT_READY** | 证据绑在旧提交 |

## Native 安装（R26 的 P0 缺陷，已关闭）

```
native install PASS: installs, loads and compiles
(@zeus-js/compiler-native-darwin-arm64@0.2.0-rc.8)
```

这条单独写下来是因为它曾经失败，且根因是两个叠加的事实：Node 22.12 低于包声明的
`engines ^22.18.0`，pnpm 因此静默跳过 optional 平台包；以及
`check-create-zeus-registry` 用 CJS `require.resolve` 去解析一个 ESM-only 包。
两个都修了。这一轮用**已发布的 rc.8** 验证，不是源码构建，也不是手工补的二进制。

## create-zeus 模板：一半可验证，一半不能

`check:create-zeus-versions` 通过：模板里声明的版本与仓库版本一致。

`check:create-zeus-registry` 失败，原因是真实的：

```
Error: Template dependencies have no published match:
  - basic-ts: @zeus-js/zeus@0.2.0-rc.9
  - application-ts: @zeus-js/zeus@0.2.0-rc.9
  - component-library-ts: @zeus-js/web-c@0.2.0-rc.9
  …
```

本地 `package.json` 是 `0.2.0-rc.9`，registry 上最新是 `0.2.0-rc.8`。`rc.9` 从未
发布，所以模板装不上。用官方开关 `ZEUS_CREATE_DEFER_TO_CANDIDATE=1` 可以跳过
「必须已发布」这一步——但跳过之后 `pnpm install` 仍报
`ERR_PNPM_NO_MATCHING_VERSION`，因为模板里写的就是 `0.2.0-rc.9`。

**这不是缺陷，是未发布状态。** 在 rc.9 真正发布之前这条检查不可能通过，而让它
通过的唯一办法是伪造一个版本号——本任务明令禁止。

要对已发布版本验证模板，需要 checkout 到 `v0.2.0-rc.8` 的树。本轮没有这样做：
rc.8 的模板在它发布时验证过，重跑它的价值低于在 rc.9 上留下一条**明确写着
「未发布」**的记录。

## Canary readiness：如实拒绝

```
NOT_READY: temp/release/canary-readiness.json
- version: package version 0.2.0-rc.9 does not match a canary version <missing>
- packed-consumers: packed consumer report is bound to a02bf6bd…, expected d6324f9c…
- create-zeus: create-zeus report is bound to 13a379c6…, expected d6324f9c…
```

三条是同一类问题：证据产生在别的提交上。`a02bf6bd` 与 `13a379c6` 是更早的提交，
`d6324f9c` 是本分支 HEAD。把旧证据算作新提交的证据，正是这份任务禁止的行为，所以
`NOT_READY` 是正确答案。

让它变成 READY 需要在 `d6324f9c` 上重跑 packed-consumers 与 create-zeus 两个
gate；这两条命令都需要一个**已发布的** Core 版本作为安装源，因此同样卡在 rc.9
未发布上。这是同一条阻塞，不是两个。

## 这一项没做什么

- 没有发布 rc.9。
- 没有伪造版本号让检查通过。
- 没有把 `NOT_READY` 或「不可完成」写成 PASS。
- 没有 checkout 到 rc.8 的树重跑模板脚手架（理由见上）。
- 没有改动 Core 的任何文件：本轮 Core 只有一条待合并分支
  `chore/move-deployment-to-ecosystem`（`d6324f9c`），Task K 是只读复验。
