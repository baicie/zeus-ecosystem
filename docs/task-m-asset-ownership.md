# Task M — 资产归属与三仓合并状态

最后更新：2026-11-29。

## 三仓状态

| 仓库 | 分支 / PR | 状态 |
| --- | --- | --- |
| `baicie/zeus` | #426 → `62d8c70c` | **已合并**，`deploy/` 与 `deployment-*.ts` 已从 main 消失 |
| `baicie/zeus-ui` | #175 → `c0f16303` | **已合并** |
| `baicie/zeus-ecosystem` | #19 → `6eb4347` | **已合并**（部署接收方） |
| `baicie/zeus-ecosystem` | #20（本分支） | 待合并：本轮九个提交 |

合并顺序符合「先完成 Ecosystem 接收方，再合并 Core 部署删除方」：#19 先于 Core #426。
Core #426 是 squash 合入的 `62d8c70c`，内容与分支上的 `d6324f9c` 一致
（`git diff d6324f9c origin/main -- deploy scripts/release` 为空）。

## Core 里还剩下什么与部署有关的代码

`deploy/` 目录已不存在；`scripts/release/` 下没有 `deployment-*`。两个模块被有
意保留，且**都有活的调用方**：

| 模块 | 调用方 | 属于哪一职责 |
| --- | --- | --- |
| `scripts/release/network-policy.ts` | `online-url-policy.ts` | npm 发布期的 URL 校验 |
| `scripts/release/build-info.ts` | `demo-pairing.ts`、`write-provenance.ts` | 发布产物身份与 demo 配对 |

两者与 Ecosystem 的同名模块不重复：Core 的这两份服务于 npm 发布，Ecosystem 的那份
服务于产品部署。两条代码路径，不是一份遗留。

## 一个真正的孤儿

`package.json` 里有：

```json
"release:provenance": "tsx scripts/release/write-provenance.ts"
```

而**没有任何工作流调用它**。`grep -rn "release:provenance" .github/workflows/` 无
结果；其他命中都是 release 流程里「验证 npm provenance」的步骤，与被 `--require-provenance` 调用的
npm 自带 provenance 无关。

脚本自己的文件头写着：

> Records the CI-generated artifact digest for a product. The record is merged
> into one `provenance.json` **consumed by online acceptance**.

线上验收已经迁到 Ecosystem（`scripts/deployment/acceptance.mjs`），而那边用的是
`scripts/release/build-info.mjs` 的 `createBuildInfo`，不读这个脚本的输出。所以它记录
的东西没有消费者。

**本轮没有删除它。** 理由：

1. 它是 Core 的代码，而本轮的 Core 只有一条已合并的部署迁移分支；在这里改 Core 会
   产生一个没有经过任何验证的新改动。
2. 「没有任何工作流调用」与「没有别的调用方式」不同——发布流程有一部分是人工执行的，
   而 `package.json` 脚本正是人工入口。用户可能手动跑过它。
3. 删除它属于「清理未使用代码」，应该单独判断，而不是夹在一份部署交接里。

建议：把它列进 Core 的清理清单，单独一次改动处理，并在删除前搜索一次发布记录里是否
有手工调用的痕迹。

## Ecosystem 侧不再有 Core 的路径

`scripts/deployment/layout.mjs` 的 `TRUSTED_DEPLOYMENT_ROOT = 'infra/deployment'`。
Core 时期这个常量是字面量 `deploy/`；路径变了两次（Core `deploy/` → 本仓库
`infra/deployment/`），而检查的意图没变：文件必须在受信任目录下。这条检查现在在
Ecosystem 生效，Core 侧没有对应物。

## 未做

- 没有在 Core 开新 PR。本轮 Core 是只读复验（Task K），加上这一份归属核对。
- 没有删除 `write-provenance.ts`，理由见上。
- PR #20 需要合并后才算完成收口；本文件写在分支上，合并时一并进入 main。
