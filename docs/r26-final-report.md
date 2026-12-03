# R26.Final — 最终交付报告

> 本文保留当时的验收记录。当前生产状态、观察起点和结项判定见 [R26.Final 结项状态](r26-final-status.md)。

最后更新：2026-11-29。每条结论有一次真实运行支撑，未运行的写「未运行」。

## 1 三仓状态

| 仓库 | Latest HEAD | CI |
| --- | --- | --- |
| `baicie/zeus` | `300c45f6`（#426、#428 已合并） | Core CI / Canary / Native Matrix / Bench 全绿；Docs 失败已定位并修复（#429） |
| `baicie/zeus-ui` | `b84eca3e` | #175 已合并，CI 与 docs 通过 |
| `baicie/zeus-ecosystem` | `97b12bb6`（#19/#20/#21 已合并） | 五套 Workflow 全部 success：Repository policy `46263012791`、App images `46263012797`、AI Apps `46263012804`、Published consumer `46263012800`、Core smoke `46263012798` |

## 2 Core Docs 失败的真实原因

任务描述是「Fetching artifact metadata failed / No artifacts named github-pages」。
那不是 artifact 的问题——**artifact 从未产生，因为构建从未完成**：

```
TypeError: Cannot read properties of undefined (reading 'environment')
TypeError: Cannot read properties of undefined (reading 'Manifest')
```

VitePress 把 markdown 编译成 Vue SFC，Vue 会解析文本节点里的 `{{ … }}`，而
**行内代码仍是文本节点**。五个页面在行内代码里写了 GitHub Actions 表达式或 Go
模板：

```
`${{ inputs.environment }}`          `'{{json .Manifest}}'`
```

`{{ inputs.environment }}` 于是成了一个针对不存在作用域的 JavaScript 表达式。
围栏代码块不被插值，所以另外两处安全的没有报错。

九处加 `<span v-pre>`，构建从五个 SSR 崩溃变成零。Core PR #429，未触碰 runtime、
compiler 或任何 workflow 配置。

## 3 本轮修掉的真实缺陷

### 生产准入（Task B）

| 缺陷 | 修法 |
| --- | --- |
| Evidence 是**可选**的（`if (values.evidence)`） | 强制要求 |
| 只验 hash，不验 verdict | `checkBundleAgainst` 读 schema、候选、commit、lockfile、镜像、八项必需检查、每份报告的摘要 |
| 计划里的当前镜像从不与实际比对 | `assertPlanIsCurrent`，不符报 `PLAN_STALE` |
| 生产接受 `--fail-at` | 拒绝：它存在的目的就是弄坏一个栈 |
| `--candidate` 可自造候选 ID | 拒绝；ID 只来自证据包 |

17 项负向测试，全部是拒绝。

### 并发与锁（Task C）

| 缺陷 | 修法 |
| --- | --- |
| 锁超过两小时无条件判失效 | 只看 pid 是否存活；其他主机 fail-closed |
| `release()` 无条件删锁 | 写 token、读回验证、只删自己的 |
| 未完成事务上可以开新部署 | 拒绝，要求先 `recover` |
| recover 不持锁 | 持同一把锁 |

**测试抓到一个真实竞态**：`rm(stale) + open(O_EXCL)` 两步之间两个进程都能成功，
五分之二概率出现 `ACQUIRED, ACQUIRED`。改为 `rename` 移开（原子）+ 空文件五秒宽限
+ 写 token 后读回。连续五次通过，整套连跑三次 259/259。

### 证据身份（Task D）

十二个门禁**没有一个**记录自己跑在哪棵树上。一旦 `UNSTAMPED` 不再算 PASS，
`browser-gates` 整维度变 INCOMPLETE——这是对现有证据的正确判定，修法是让报告说话，
不是放宽读者。

`gate-identity.mjs` 写入 `sourceCommit` / `lockfileSha256` / `recordedAt`，十二个
门禁全部接入。三个读者缺陷同时修掉：Playground 门禁硬编码 `NOT_CHECKED`、
`UNSTAMPED` 被接受、跨版本选 `newestPassingForUnit` 而不看候选。

### 视觉（Task F）

| 缺陷 | 效果 |
| --- | --- |
| Admin 写 `kind`，读取器读 `status` | 8 个场景全部 `REVIEW_REQUIRED` |
| `screenshot.verdict: NOT_RUN`（未比像素）被当成有问题 | 8 个进待审队列 |
| design-review 只读 Admin 基线的字符串 | 一个产品决定三个 |

修完 Admin 从 8 降到 1，而那 1 个是真实的视觉变化（`roles` 页新增 table/form）。

### 浏览器兼容（Task E）

**BCI-001 关闭。** headed Google Chrome 158.0.8127.37 对真实镜像：

```
the editor boots and compiles the native counter    Compiled 2 modules
a real click changes the rendered count             Count: 0 → Count: 1
pointer events delivered                            3 (pointerdown/mousedown/click)
the preview frame still has an opaque origin        origin=null
the WebC preview compiles                           Compiled 2 modules
the sandbox response still declares                 sandbox allow-scripts
```

`affectedUserBrowsers` 从 `UNKNOWN` 改为 `NOT AFFECTED`。

### 数据兼容（Task E）

`data-compatibility` 原本是硬编码 INCOMPLETE。admin 演练**本来就做**了向后读
（`the baseline reads the row the candidate modified`），没人看。现在接上了，PASS。

## 4 四应用与三部署单元

| 维度 | Admin | AI Workbench | AI Host | Playground |
| --- | --- | --- | --- | --- |
| Build | PASS | PASS | PASS | PASS |
| Unit Tests | PASS（259） | PASS | PASS | PASS |
| Browser ×3 引擎 | 42/42 | 72/72 + BYOK 69 | 9/9 | UX + theme 全过 |
| Security | 权限 16 | CSP 5 + BYOK | PASS | sandbox CSP 9 |
| Persistence | 跨版本 PASS | browser-storage | — | IndexedDB 跨版本 PASS |
| Visual | 结构 8/8，**1 项待审** | **无基线** | — | 结构 6/6 |
| Image | PASS | PASS | PASS | PASS |
| Registry | **未推送** | **未推送** | **未推送** | **未推送** |
| Rollback | PASS | PASS | PASS | 三 gate 分开 PASS |

## 5 最终候选与分层状态

```
Candidate: 2026-11-29 的自由提交 HEAD（重跑后绑定）
Core:      0.2.0-rc.8 / c508b035
UI:        0.2.0-rc.8 / 56ae1649
```

```
ENGINEERING_COMPLETE      ✅  259/259；主线五套 Workflow 全绿；Docs 修复
PRODUCT_ACCEPTED          ✅  12 门禁 × 三引擎；BCI-001 关闭；数据兼容 PASS
DEPLOYMENT_REHEARSED      ✅  SIGKILL 七场景、0/4–4/4、并发锁、故障矩阵门禁
DELIVERY_READY            ❌  镜像未推送 → 无法生成证据包
PRODUCTION_CUTOVER_READY  ❌  无生产访问、无授权
PRODUCTION_ACCEPTED       ❌  未执行
LEGACY_REMOVED            ❌  观察期未开始
```

## 6 真实剩余阻塞

只有这七项，没有一件需要新的架构工作。

| # | 项 | 性质 | 解除条件 |
| --- | --- | --- | --- |
| 1 | 视觉审批 | 人工 | 打开 `temp/visual-review/index.html`，看完 1 个 Admin 变化和 6 个 Playground 场景，写 `approval.json` |
| 2 | 镜像推送授权 | 外部授权 | 维护者授权后跑 `publish-images.sh --confirm <sha>` |
| 3 | 证据包 | 依赖 #2 | 推送后 `deploy:evidence` 才能生成（它拒绝本地 digest，这是设计） |
| 4 | 生产主机访问 | 外部 | `zeus_playground_deploy` 在本机不可解析；需要可达的 SSH |
| 5 | 生产计划 | 依赖 #2 #4 | 只读核查生产后 `deploy:approve` |
| 6 | AI 单元跨版本演练 | **已完成** —— 见 [`r26-final-batch-1.md`](r26-final-batch-1.md) | 已关闭 |
| 7 | 旧实现清理 | 观察期 | 生产切换后 |

### 关于第 6 项（原文有误，已更正）

本节原先写「AI 跨版本演练从未实现」，并据此把 `cross-version-rehearsal.mjs --unit ai`
报错当成「测试不存在」的证据。**两句话都是错的。**

- `scripts/release/ai-rehearsal.mjs` 一直存在，此前跑通过 15/15。
- `cross-version-rehearsal.mjs` 只做 Admin 是设计：AI 单元是两个服务，切换顺序与
  数据边界都不同，同一个 runner 覆盖两者需要一层只有这两个消费者的适配器。
- `--unit ai` 报错说明的是「这个脚本不接受 ai」，不是「这个测试没写过」。

R26.Final 第一批已在真实镜像上重跑并补齐缺的三个维度（门禁身份、Workspace 验收、
七项分维度 verdict），结果 26/26 步、七维全 PASS。记录见
[`r26-final-batch-1.md`](r26-final-batch-1.md)。

## 7 本轮没做

- 没有发布 rc.9，没有修改已发布 npm 版本，没有移动受保护 Tag。
- 没有执行任何生产部署，没有触碰线上服务器、DNS、Caddy、容器或用户数据。
- 没有推送任何镜像（未获授权）。
- 没有生成任何视觉审批记录。
- 没有把 `NOT_READY` / `INCOMPLETE` / `BLOCKED` 写成 PASS。
- 没有用本地 Image ID 冒充 Registry Digest。
- 没有用结构 MATCH 冒充像素一致。
- 没有删除任何文件。

## 8 结项

工程研发阶段到此结束。**不再有 R27。**

剩下七项里，四项是外部授权或人工决定（#1 #2 #4 #5），两项依赖它们（#3 #6 的
执行），一项属于观察期（#7）。继续加轮次只会重新打开已经完成的工作。
