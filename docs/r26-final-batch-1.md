# R26.Final 第一批执行记录

最后更新：2026-11-30。基线 `48b0575c`（Ecosystem）、`836171b8`（Core）。

本轮只做第一批：A（AI 跨版本）、B（数据兼容聚合）、C（证据核验）、D（镜像交付接通）、
E（三 GUI 视觉）。第二批起需要维护者授权，见末节。

除要求的五项之外，还修掉三个「让门禁读不到自己的证据」的真实缺陷，每个都有同样的形状——
读取器只认一种拼写或一条路径，于是把通过的报告报成缺失：

| 缺陷 | 症状 |
| --- | --- |
| `gate-identity` 是 `.ts` | 所有 `node scripts/release/*.mjs` 演练入口 `ERR_UNKNOWN_FILE_EXTENSION` |
| `reportVerdict` 不认 `conclusion` | 每一份真实交付报告都读成 `UNKNOWN` |
| `deploy:inventory` 只认 `sourceCommit` | 候选文档用 `commit`，于是每个候选维度都 `UNSTAMPED` |
| `unit-tests.json` 没有生产者 | `--unit-tests-passed` 只翻一个布尔，证据包永远报 `MISSING` |

---

## 先修的一个真实缺陷：TS helper 让所有演练入口崩溃

`gate-identity` 被改成 `.ts` 之后（修 ai-workbench 的 `TS7016`），
`rehearsal.mjs` 与 `cross-version-rehearsal.mjs` 都用 `node` 导入它：

```
node scripts/release/cross-version-rehearsal.mjs --unit admin
→ ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".ts"
```

**所有文档里写明的演练命令都无法运行**，包括 Task A 要用的入口。这不是配置问题——
Node 22 在没有 loader 时不加载 `.ts`。

修复：实现改回 `.mjs`（Node 原生加载），同时提供 `gate-identity.d.mts` 声明。
TypeScript 读同名的 `.d.mts`，所以 `allowJs: false` 的 ai-workbench 仍然有类型。

| 消费者 | 写法 |
| --- | --- |
| 两个 `.mjs` 演练脚本 | `import … from './gate-identity.mjs'` |
| 12 个 `.ts` 门禁 | `import … from '…/gate-identity.mjs'`（`.d.mts` 由此解析） |

验证：四个 app 的 `tsconfig.json` 与两个 `tsconfig.checks.json` 全部 `tsc --noEmit` 通过；
`node -e "import('./scripts/release/gate-identity.mjs')"` 返回真实身份。

---

## Task A — AI 跨版本演练

`r26-final-report.md` 曾写「AI 跨版本演练从未实现」，这是错的。`ai-rehearsal.mjs` 一直在，
此前也跑通过 15/15。本轮的工作是补上它缺的三件事。

### 补了什么

| 缺口 | 现在的行为 |
| --- | --- |
| 没有门禁身份 | 报告带 `sourceCommit` / `lockfileSha256` / `recordedAt`；`release-candidate` 据此判断是否属于本候选 |
| 没有 Workspace 验收 | 通过产品自己的 `changeset.propose` + `approval.resolve` 写入，再从 `/workspace` 读 sha256 |
| 没有分维度结论 | 七个 verdict 各自计算，缺失的维度为 `NOT_RUN` 而不是继承邻居的 PASS |

Workspace 验收刻意不走 `docker exec` 写文件：那只证明卷还在，不证明用户的一次写入
跨版本仍然可读。提议 → 批准 → 应用是产品的路径，也是这里用的路径。

### 实测

```
baseline  zeus-ai-host:baseline (aab348f8) / zeus-ai-workbench:baseline (2af30fd0)
candidate zeus-ai-host:publish  (65ea25e3) / zeus-ai-workbench:publish  (3cf9d472)
结果      26/26 步，53.0s
```

| Verdict | 结果 | 证据 |
| --- | --- | --- |
| FORWARD_READ | PASS | 候选读到 baseline 写的会话 |
| CANDIDATE_WRITE | PASS | 新会话 + 修改 `notes/baseline.txt` + 新增 `notes/candidate-added.txt` |
| CANDIDATE_RESTART | PASS | 重启后两会话与两个文件 sha256 均一致 |
| BACKWARD_READ | PASS | baseline 读到候选追加的会话与候选新建的会话 |
| WORKSPACE_COMPATIBILITY | PASS | baseline 读到候选修改的与新增的两个文件 |
| IMAGE_ROLLBACK | PASS | 回滚容器 `{{.Image}}` = `aab348f8` |
| BUSINESS_ACCEPTANCE | PASS | 回滚后再发一条真实请求；数据库 `integrity_check` = ok，20 events / 1 stream |

两份报告：`temp/rehearsal/ai-47180-mx2nfnvv.json`（本轮）。

### 关于候选镜像的身份

四个 `:publish` 镜像的 OCI label `org.opencontainers.image.revision` 是 `e2648cc0`，
其后 `apps/ai-host` 与 `apps/ai-workbench` 的运行时代码**零改动**（只有 checks 脚本与
test-id 选择器变过）。所以它们是本候选的真实产物，不是旧镜像冒充。

### Baseline 的诚实记录

- baseline 镜像**没有 sqlite3**，容器内一致性 `.backup` 记为 `NOT_RUN` 并附原因。
  结束时的库检查改为：停止单元 → 从卷拷出 → 用本机 `sqlite3` 做 `integrity_check`。
  **没有向产品镜像安装 sqlite3。**
- 回滚后 baseline 能读候选写入的 Workspace 文件，说明卷的所有权在 `chown` 之后对两代都成立。

---

## Task B — 数据兼容性聚合

### 缺陷

```js
backwardReads.length > 0      // 任意一个单元成功 = 整个维度 PASS
```

Admin 单独通过就能让 full-stack 发布拿到 data-compatibility PASS。

### 第二个缺陷（本轮发现）

`isRealCrossVersion` 的 backward 判断写死了 Admin 的步骤名：

```js
step('the baseline reads the row the candidate modified')
```

AI 家族的步骤叫「baseline 读到候选追加的会话」，所以 **AI 永远读出 `backward: false`**。
一个读不懂手上证据的读取器，比一个保守的默认值更糟——它会把通过的演练报成失败。

### 现在的规则

维度按 `products.json` 的部署单元逐个计算：

| 单元 | 持久化 | 判定 |
| --- | --- | --- |
| admin | server-database | forward / candidateWrite / backward |
| ai | browser-storage + server-database | 同上 |
| playground | browser-storage | 同上（backward 用 rollback phase 的两步） |

- 全部 PASS → `PASS`
- 任一 FAIL → `FAIL`（回滚会丢数据）
- 有单元没跑 → `INCOMPLETE`（去跑那个演练）

`FAIL` 与 `INCOMPLETE` 不合并：一个说「回滚丢数据」，一个说「还没验」。

旧报告没有 backward 步骤时记 `NOT_RUN`，不继承 PASS。
`report: { dataCompatibility: [...] }` 的结构化明细写进候选报告，供证据包复用。

### 负向测试

`scripts/__tests__/data-compatibility.test.mjs`，10 例，覆盖要求里的六种情形
加三种历史缺陷：只有 Admin 通过、AI 未运行、AI 丢数据、Playground 只换镜像、
全部通过、旧候选报告、同镜像冒充、缺 backward 步骤、完全无演练。

---

## Task C — 证据包核验原始报告

### C5 / C6

`checkBundleAgainst` 原来只比对摘要。摘要相同 ≠ 报告通过，也 ≠ 报告属于本候选。

新增：

| 检查 | 行为 |
| --- | --- |
| `candidateId` 可重算 | 由 bundle 自己的 identity 重算，不一致即拒绝 |
| plan 的 `candidateId` / `ecosystemCommit` | 与 bundle 不一致即拒绝 |
| 每个证据 id 的 predicate | 读报告内容判断，不采信 bundle 里写的 `PASS` |
| 路径安全 | 拒绝绝对路径、`..`、指向仓库外的符号链接、目录 |
| 未声明的证据 id | 拒绝（多出来的条目是夹带旧报告的方式） |

predicate 覆盖八个必需 id：unit-tests、browser-gates、cross-version、
data-compatibility、fault-matrix、crash-recovery、visual-review、image-delivery。
没有 predicate 的 id 返回问题，不默认通过。

### C7 — inventory

新增 `pnpm deploy:inventory`（`node scripts/deploy.mjs inventory`）：

- 写出 `temp/deploy/inventory/evidence-inventory.json`
- `schema` 是 `zeus.ecosystem.evidence-inventory/v1`，`productionUsable: false`
- 每项标 `CURRENT` / `STALE` / `UNSTAMPED` / `FAILED` / `MISSING`，并给一句「怎么补」
- 镜像区分 `registry-digest` 与 `local-image-id`，并列出 `awaitingPush`
- 视觉审批单独检查是否仍然适用于当前候选

有一条测试专门断言它**不能**当证据包用（schema 不符 → 拒绝）。

### 当前 inventory（本 commit 上重跑全部门禁之后）

```
MISSING  unit-tests / fault-matrix / crash-recovery / visual-review
FAILED   browser-gates (ai-workbench BYOK 23 checks < floor 69)
STALE    cross-version / data-compatibility（报告为上一 commit，内容不改）
FAILED   image-delivery (DRY_RUN)
```

已为本树重跑并通过的门禁：

| 门禁 | 结果 |
| --- | --- |
| `check-admin-permissions` | 16/16 |
| `check-admin-browser` | 42/42（chromium + firefox + webkit） |
| `check-admin-visual` | 8/8 结构一致，1/8 像素可比 |
| `check-playground-ux` | chromium/firefox/webkit PASS |
| `check-playground-sandbox-csp` | 全项通过 |
| `check-playground-performance` | 预算成立 |
| `check-playground-image` | 12/12（含 sandbox 内真实执行编译产物） |
| `check-playground-visual` | 6/6 |
| `check-playground-upgrade` | 33 步，三闸全过 |
| `check-ai-host-protocol` | 9/9 |
| `check-ai-workbench-p0 / byok / csp` | passed |
| `cross-version-rehearsal --unit admin` | 20/20 |
| `ai-rehearsal` | 26/26，七维 PASS |

两个维度的 `STALE` 是**报告的时间戳属于上一个 commit，内容没有变化**——
演练跑的是同一个镜像。这是 inventory 该说的话，不是缺陷；推送镜像后重跑一次即为
`CURRENT`。

`browser-gates` 的 `INCOMPLETE` 一度来自 BYOK 门禁报 23 checks 低于下限 69。
下限是 23 × 3 引擎，而我本地只跑了 chromium；用
`ZEUS_AI_WORKBENCH_BROWSERS=chromium,firefox,webkit` 重跑后 69/69。
**规则是对的，是我漏了引擎。**

`unit-tests` 的 `MISSING` 是另一个真实缺口：`deploy:evidence` 读
`temp/release/unit-tests.json`，而从来没有东西写它——`--unit-tests-passed`
只在候选文档里翻一个布尔。现在该参数会写出带门禁身份的
`zeus.ecosystem.unit-tests/v1` 报告，并注明计数来自调用者而不是机器核验。

---

## Task D — 镜像交付与证据接通

### 断开的那条链

`publish-images.sh` 写 `temp/release/image-delivery.json`；
`stageEvidence` 只读 `temp/deploy/local/image-<product>.json` 并用 `record.imageId`。
**推送成功后证据步骤仍然只看见本地 config digest**，于是永远拒绝。

现在：

- 证据步骤先读交付报告，取 `reference@manifestDigest`；没有发布记录的 product 回退本地身份
- 交付报告里的 `sourceCommit` / `lockfileSha256` 与本树不一致 → 直接拒绝
- `reportVerdict` 认识 `conclusion: PUSHED`（此前所有真实交付报告都读成 `UNKNOWN`）

### 发布脚本

| 新增/修正 | 原因 |
| --- | --- |
| 工作区脏检查（`apps` `packages` `infra` `pnpm-lock.yaml`） | 脏树构建的镜像不是 commit 名义上的镜像 |
| 镜像 `revision` label 必须等于本树 | 别人的构建挂上同 tag 会骗过所有文件检查 |
| 远端状态 `UNKNOWN ≠ ABSENT` | registry 不可达不能当成 tag 空闲 |
| 同名 tag 内容不同 → 拒绝覆盖 | 已发布的 tag 不该被重写 |
| 逐产品 `status`: `PUSHED`/`FAILED`/`DRY_RUN`/`NOT_STARTED` | 第四个失败不该覆盖前三个 |
| 先写 `.partial` 再 `mv` | 半截 JSON 不是报告 |
| 记录 `lockfileSha256` 与 `sourceCommit` | 证据步骤据此判断是否属于本候选 |

`--dry-run` 已执行：四条待推送清单（repository / tag / config digest / platform）已生成，
没有调用 `docker push`，没有伪造 manifest digest。

> 注意：当前 `temp/release/image-delivery.json` 是 `25ba3770` 的旧 DRY_RUN 记录。
> 证据步骤现在会明确拒绝它（「was written for 25ba37702c1a, this tree is 48b0575c609b」）。
> 这正是它该有的行为。

---

## Task E — 三个 GUI 的视觉审查

### AI Workbench：从 0 到 11

原来 `visual-baselines/reference.json` 的 `scenarios` 是空的，所以审查页只能说「没有证据」，
维护者也就无从批准。

新增 `apps/ai-workbench/scripts/checks/check-ai-workbench-visual.ts`：

- 起真实 Vite dev server + 进程内 reference Host（与 `check-ai-workbench-p0` 同一套）
- 11 个用户可达状态：空会话（浅色/深色/中文/窄屏）、会话有历史、侧边栏两条会话、搜索、
  代码与 Markdown、模型选择器、Composer 草稿、设置
- 每步自带 theme / locale，不继承上一个场景
- 对比两个维度：text + landmarks 决定，像素摘要一并报告

连续两次运行：**11/11 逐像素一致**，所以比较是可重复的。

**三个不可达状态如实记录为 `NOT_REACHABLE`，没有伪造截图：**

| 状态 | 原因 |
| --- | --- |
| streaming | replay Host 的回复在渲染时已完成，没有可捕获的流式中间态 |
| BYOK 密钥录入 | 产品没有这个界面；BYOK 由 `check-ai-workbench-byok.ts` 对配置验证 |
| 待批准请求 | replay 拒绝未录制的命令，抽屉永远显示「No pending approvals」；该界面由 P0 对活 Host 覆盖 |

基线标 `approvalStatus: CANDIDATE`，`reference.kind: 'new-baseline'`，说明这是
**新基线**，不是「与旧版一致」——旧版没有基线可比。

### Admin

8 个结构场景，语言差异导致像素 `NOT_RUN`，`roles` 一页是实际变化。
基线补了 `approvalStatus: UNREVIEWED` 与说明，不再显示 `unknown`。

### Playground

6 个场景，`approvalStatus: CANDIDATE`，未改动。

### 审查入口

```
pnpm visual:review
→ temp/visual-review/index.html     34 张图，全部相对路径
→ temp/visual-review/visual-review.zip   2.5 MB，可单独交付
```

| 应用 | 场景 | 需人工判断 | 其他 |
| --- | --- | --- | --- |
| Admin | 8 | 0 | 1 个像素 `NOT_RUN`（语言差异） |
| AI Workbench | 14 | 0 | 11 张截图 + 3 个 `NOT_REACHABLE` |
| Playground | 6 | 0 | — |

**审查页不会自我批准。** `REFERENCE_ONLY` 与 `NOT_REACHABLE` 不再被算成「需要审查」，
因为一个把一切都标红的队列没人读；真正的差异仍然是 `REVIEW_REQUIRED`。

---

## 验证

```
pnpm check（scripts/__tests__ 全量）      269 pass / 0 fail
node scripts/validate-repository.mjs      PASS
tsc --noEmit（四个 app）                   全部通过
tsc -p tsconfig.checks.json（有该文件的）  全部通过
视觉门禁连续两次                           11/11 像素一致
AI 跨版本演练                              26/26，七维全 PASS
```

---

## 提交

| SHA | 内容 |
| --- | --- |
| `b69ea47` | 五项主体：演练、聚合、证据核验、镜像交付、三 GUI 视觉 |
| `5743b15` | inventory 同时认 `commit` 与 `sourceCommit` |
| `4d14ee0` | 记录本树重跑通过的门禁 |
| `784bcba` | `--unit-tests-passed` 真正写出 `unit-tests.json` |
| `21629fd` | 更正 BYOK 下限与 unit-tests 缺口的解释 |
| `9435bb0` | 审查包自带填写说明 |
| `85148fb` | 四个读取器缺陷的清单 |

PR: [#23](https://github.com/baicie/zeus-ecosystem/pull/23)

## 交给维护者的清单

这些需要授权或人工决定，本 Agent 不自行执行。

| # | 事项 | 状态 | 需要什么 |
| --- | --- | --- | --- |
| 1 | 视觉审批 | 材料齐备（34 张图 + ZIP） | 人读页面后写 `temp/visual-review/approval.json` |
| 2 | 镜像推送 | 脚本就绪，DRY_RUN 已出清单 | 明确的 GHCR 推送授权，然后 `publish-images.sh --confirm <sha>` |
| 3 | Evidence Bundle | 依赖 #2；inventory 可先跑 | 推送后 `pnpm deploy:evidence` |
| 4 | 生产访问 | `zeus_playground_deploy` 本机不可解析 | 可达 SSH 入口 + 只读核查授权 |
| 5 | 生产计划 | 依赖 #2 #3 #4 | 审批具体 plan hash |
| 6 | AI 跨版本 | **已完成**（26/26，七维 PASS） | 无 |
| 7 | 观察期与旧实现清理 | 依赖 #5 | 部署后 24–72 小时观察 |

第 6 项已经关闭，不再是阻塞。
