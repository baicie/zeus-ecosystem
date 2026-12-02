# R26.Final 结项状态

**截至** 2026-12-03 03:50 CST（2026-12-02 19:50 UTC）
**结论** **未完成，不能标记结项。**

工程整改、十八场景隔离、BYOK 当前版本恢复机制、单元级发布代码均已完成并有真实执行证据。以下硬条件仍未满足：48 小时观察期、A2 接管记录真实性、生产 BYOK CSP 授权、独立 Linux AMD64 的 E3、真实生产 registry 发布、AI 跨版本恢复、J4 遗留资产清理条件。

---

## 1. 三仓基线

| 仓库 | 工程 HEAD | CI |
| --- | --- | --- |
| `zeus` | `836171b8cd1e11d6c418353d25fbe1ba1a3761ed` | 4/4 workflow success（CI、Docs、Compiler Native Matrix、Release Canary） |
| `zeus-ui` | `b84eca3eadf53f7272b13004988e7307256a9e02` | CI、docs、Zeus Canary Compatibility 均 success |
| `zeus-ecosystem` | `050e3458666cff682b126054952b0c743613e0a0`（工具链） | 5/5 push workflow success（Repository policy、AI Apps、App images、Published consumer、Published Core consumer smoke） |

`zeus-ecosystem` 的 `da7ddbc` 修复发布 REUSE 判定，`050e345` 修复发布门禁的
生产 registry 身份判定；两者都不改变任何产品构建输入。本状态文档由后续
docs-only 提交发布，因此 `git rev-parse HEAD` 会指向该文档提交，而隔离与
生命周期证据的 tooling 仍是 `050e345`。

## 2. 生产与 Journal（A）

2026-12-02T19:12:58Z 只读复核，生产未被修改：

| 单元 | Container | Image ID | Config Digest | Started (UTC) | Restarts | Health |
| --- | --- | --- | --- | --- | --- | --- |
| playground | `c28c2789e986` | `562a804b8174` | `f931de59a120` | 08:04:36 | 0 | healthy |
| admin | `98fe1b6b28ca` | `02232023b09f` | `0415b2ca806d` | 08:30:40 | 0 | healthy |
| ai | `55bfb6459a28` | `5a3ba00c2d07` | `8dd9c0cd820f` | 09:15:50 | 0 | healthy |

三个单元均有 COMMITTED Journal。28 个事务中 3 COMMITTED、25 ROLLED_BACK、0 未终结；18 份有 scope 的事务 canonical hash 全部匹配 Journal；18 份 previous snapshot 全部存在且 sha256 与 previous-deployment composeSha256 一致。

**A2 失败，不是“已确认一致”：**

- 三份 `adopted.json` 的 `candidateId` 均不等于对应 COMMITTED Journal：
  - playground `6a967fbb…` vs `acb377e0…`
  - admin `18103685…` vs `87fc8d39…`
  - ai `e68e8a43…` vs `446c19ed…`
- adopted 记录与 approved-plan candidate 一致，当前运行镜像也未漂移；漂移发生在“计划 candidate”和“事务实际 COMMITTED candidate”之间。
- Playground/Admin 的 `evidenceSha256` 在 deploy/state 树中找不到对应文件；AI 的 evidence 存在且 hash 匹配。
- 三份 `adopted.json` 均没有 journal 绑定字段。

复核证据：`temp/r26-final-production-recheck.json`。这不能通过改写生产记录来“修复”，本轮也未改写。

`DATA_LOSS_UNKNOWN` 继续成立。Admin/AI/AI Host SQLite `integrity_check=ok`、Workspace 存在、事故前写入时间早于事故，只能降低疑虑，不能证明零损失。

### 观察期（I）

- 起点：`2026-12-02T08:04:36Z`（三单元实际 COMMITTED/StartedAt 最早者）
- 已观察：约 11.7h / 48h
- 最早完成：`2026-12-04T08:04:36Z`
- 最新样本：5 个（2026-12-02T19:48:26Z），三端点 HTTP 200，Admin DB ok，零重启，无异常

`OBSERVATION_COMPLETE=IN_PROGRESS`。不能用文档时间或当前健康状态代替观察期。

## 3. 工程整改（B/C/G）

### deploy:simulate

`563f46a` 修复模拟入口未建立 `deploymentUnit`、`plannedProducts`、`topology` 的问题，并把生产/模拟共享字段收敛到 transaction options。真实执行：

- `pnpm deploy:local`：四镜像构建，四产品 `LOCAL_VALIDATED`
- `deploy:simulate`：`STAGE2_LOCAL_INTEGRATION_PASS`，四产品 `LOCAL_VALIDATED`
- 单元模拟、启动失败、自动回滚、首次失败 `ROLLED_BACK` 均真实执行

报告：`temp/deploy/local/simulate/deployment-transaction.json`，`status=PASS`、`acceptance.decision=LOCAL_VALIDATED`。

### 恢复作用域

`685bbf8` 让 `recoverFromJournal` 从 Journal 读取 scope/scopePath，校验 schema、digest、unit，并把 scoped layout 传给 rollback。真实 SIGKILL 后的独立 `deploy.mjs recover` 已覆盖三个 checkpoint。

### 发布 REUSE

`da7ddbc` 修复 `planProduct`：present tag 不再用 `docker manifest inspect` 的 config digest 对比本地 image ID，而是按发布平台真实拉取 tag，比较远端镜像与本地镜像的 `imageId`。这正是 buildkit index 与 Docker 本地 `.Id` 的身份差异，也移除了 HTTP registry 上不可用的 manifest inspect 依赖。

### 生产交付门禁

`050e345` 修复 `release-candidate` 的 `image-delivery` 身份缺陷：此前任何
`PUSHED` 报告（包括隔离 `127.0.0.1:5000`）都能让产品候选通过。现在要求
生产 primary 已配置、非 loopback、报告 schema/conclusion 为 `PUSHED`、
报告命名的主 registry 与环境一致、全部产品 reference 以
`host/namespace/` 开头。离线候选因此如实显示
`INCOMPLETE — no production primary registry is configured`。回归测试
51/51，通过全量 656/656。

## 4. 十八场景隔离（C）

最终矩阵：`r26final4`，tooling `050e3458666c`，平台 host `darwin/arm64`、Docker `linux/arm64`，**18/18 PASS**。

| 场景 | playground | admin | ai |
| --- | --- | --- | --- |
| successful-deployment | PASS | PASS | PASS |
| candidate-startup-failure | PASS | PASS | PASS |
| after-health-failure | PASS | PASS | PASS |
| sigkill-after-previous-stop | PASS | PASS | PASS |
| sigkill-before-acceptance-commit | PASS | PASS | PASS |
| sigkill-during-recovery | PASS | PASS | PASS |

关键事实：

- 三个 `candidate-startup-failure` 均为真实 `candidateVariant=bad` 镜像，不是 `--fail-at`。
- 三个 SIGKILL 场景均为真实进程 kill，`processKilled=true`，checkpoint 分别为 `AFTER_ALL_PREVIOUS_STOPPED`、`BEFORE_ACCEPTANCE_COMMIT`、`DURING_RECOVERY`；恢复由独立 `deploy.mjs recover` 完成。
- 18 个 case 的 `foreignContainerEvents=[]`、`foreignDataMutations=[]`、`foreignServicesAvailable=true`。
- 所有故障 case `failureActuallyInjected=true`；成功路径为 `target=PASS, recovery=NOT_APPLICABLE`。

正式证据：`docs/acceptance/deployment-isolation.json`，18 cases、0 problem、tooling `050e345`、`DEPLOYMENT_ISOLATION=PASS`、`PRODUCTION_TOPOLOGY_COMPATIBILITY=PASS`。原始报告：`temp/deploy/isolation-r26-final4/isolation-matrix.json`。

**平台限制：** 这是 macOS arm64 上的 linux/arm64 真实 Docker 运行，不是 Linux AMD64 主机。报告如实记录平台，不冒充跨平台矩阵。

## 5. AI BYOK（D/E）

Fixture 产品验收：23 项 PASS，覆盖 vault 创建/解锁/锁定、Provider 保存、API Key 不进入浏览器存储、streaming、Stop、错误状态、刷新后会话恢复、Theme/Locale。没有商业 Provider 凭据，`LIVE_BLOCKED`；fixture 不能冒充真实 Provider。

生产 CSP 仍为 `connect-src 'self'`，`ZEUS_BYOK_CONNECT_SRC` 为空。页面与 vault 可用，但浏览器请求用户配置的外部 Gateway 会被 CSP 阻断；`byokReadiness.status=BLOCKED`。放开所有来源不是修复方式，需要维护者提供批准的 Gateway Origin 并授权 AI 单元重新部署。

### CURRENT_VERSION_RESTORE

`temp/deploy/production/ai/restore.json`，`passed=true`：

- 按 digest 拉取 `linux/amd64` 的 `5a3ba00c…`，用生产 compose 在隔离 project 启动
- 真实 Chromium profile 在第一个容器创建 vault、保存 Provider、发送消息
- 销毁容器，按同一 digest 重建
- 同一 profile 读取：vault=true、thread=true、providerProfile=true
- 全新 profile 读取：vault=false、thread=false、providerProfile=false（对照成立）

`e3Status=ENVIRONMENT_BLOCKED`：运行在 darwin/arm64 + Docker linux/aarch64，不是独立 Linux AMD64 主机。**机制 PASS，E3 未完成。**

`BYOK_CROSS_VERSION=NOT_RUN`：只有一个 BYOK 镜像，不能把同一镜像跑两次称为升级。

基线：`infra/deployment/production/ai/byok-baseline.json`。运行容器仍带 legacy `ZEUS_AI_UPSTREAM_TOKEN`（43 bytes），BYOK 镜像不读取；只能在下次授权 AI 部署时清理，不得为清理而重启健康生产。

历史 AI Host 资产（容器、镜像、SQLite、Workspace、私有配置）全部保留。责任分类为 `DEMO_SEED`，但仅针对当前可读资产，不证明历史上从未存在真实用户数据；恢复策略为独立产品操作，不由 BYOK 失败自动触发。

## 6. 单元级独立发布（F）

发布范围从 `products.json` 派生：

- `--unit playground` → playground
- `--unit admin` → admin
- `--unit ai` → ai-workbench
- `--products ai-host` → ai-host
- `--all` → 四产品

在隔离 HTTP registry 上真实执行，不使用 mock：

| 验收 | 结果 |
| --- | --- |
| 四个单元分别首次发布 | 各自仅 PUSH 自己的产品，其他单元 digest 不变 |
| 同 tag 再发布 | 四产品全部 REUSED |
| 同 tag 换成本地不同镜像 | REFUSE，exit 2，理由为 image id 不同且 published tag 不覆盖 |
| 断 registry 后部分失败 | playground PUSHED、admin FAILED（connection refused），报告 INCOMPLETE |
| 恢复 registry 后重试 | playground REUSED，其余 PUSHED，报告 PUSHED |

证据：`docs/acceptance/r26-final-release-rehearsal.json`、`temp/release-local/*.log`、`temp/release-local/*-delivery.json`。

**生产发布未执行。** 生产 primary registry 未配置，也没有生产发布授权；本次只验证隔离 registry 上的代码与范围语义。`DELIVERY_READY=INCOMPLETE`，不能称“已发布生产镜像”。

## 7. 八态生命周期

`docs/acceptance/r26-final-lifecycle.json`，`lifecycleComplete=false`：

| 状态 | 判定 | 依据 |
| --- | --- | --- |
| ENGINEERING_COMPLETE | PASS | 656/656 tests，exit 0，CURRENT |
| PRODUCT_ACCEPTED | INCOMPLETE | browser-gates、cross-version 未 PASS |
| DEPLOYMENT_ISOLATION_PASS | PASS | 18/18 cases，tooling CURRENT（050e345） |
| DEPLOYMENT_REHEARSED | PASS | simulate PASS，LOCAL_VALIDATED |
| DELIVERY_READY | INCOMPLETE | release-evidence bundle STALE，未做生产 registry 发布 |
| PRODUCTION_ACCEPTED | FAIL | 三份 adopted candidateId 与 Journal 漂移 |
| OBSERVATION_COMPLETE | IN_PROGRESS | 11.7h / 48h |
| LEGACY_REMOVED | BLOCKED | J4 保留条件未满足 |

工程测试报告：`temp/release/unit-tests.json`，`sourceCommit=050e345`，656 passed、0 failed、0 skipped。生命周期报告：`docs/acceptance/r26-final-lifecycle.json`，八态 `lifecycleComplete=false`。

## 8. CI 与证据

`050e345` push 的 5 个 workflow 全部 success：Repository policy `46953800341`、Published Core consumer smoke `46953800431`、App images `46953800278`、AI Apps `46953800257`、Published consumer `46953800025`。Demos Pages 未在该 commit 触发（路径过滤），不冒充已运行。

正式或可复核证据：

- `docs/acceptance/deployment-isolation.json`：18/18，tooling `050e345`
- `docs/acceptance/r26-final-lifecycle.json`：八态，tooling `050e345`
- `docs/acceptance/r26-final-release-rehearsal.json`：隔离 registry 发布演练，tooling `da7ddbc`，明确非生产发布
- `temp/release/unit-tests.json`：656/656，`sourceCommit=050e345`
- `temp/r26-final-production-recheck.json`：生产只读复核
- `temp/deploy/production/ai/restore.json`：BYOK 当前版本恢复
- `temp/deploy/isolation-r26-final4/isolation-matrix.json`：最终矩阵原始报告

## 9. 剩余阻断与结论

| 阻断 | 为什么现在不能关闭 |
| --- | --- |
| 观察期 | 已观察 11.7h / 48h，最早 2026-12-04T08:04:36Z 才满 |
| 产品验收 | `browser-gates` 仍有 STALE 报告，AI BYOK 为 23/69 checks；`design-review` 没有当前候选的人工批准；`cross-version` / `data-compatibility` 报告属于其他树 |
| A2 接管记录 | candidateId 漂移、两份 evidence 缺失、无 journal 绑定；不得伪造或静默改写 |
| 生产 BYOK | CSP 无外部 Gateway origin；无商业 Provider 凭据，LIVE_BLOCKED |
| E3 | 缺独立 Linux AMD64 环境，现结果为 ENVIRONMENT_BLOCKED |
| 跨版本 | 没有第二个真实 BYOK 产物，BYOK_CROSS_VERSION=NOT_RUN |
| 生产发布 | 无生产 primary registry 配置/授权，DELIVERY_READY 未完成 |
| J4 | 观察期未满，历史 Host 资产保留条件未满足 |

在上述条件满足前，R26.Final 的状态是：**工程整改与隔离能力已完成，正式结项未完成。**

本轮未发布 rc.9，未修改已发布 npm 包或 Tag，未修改健康生产容器、数据、旧镜像或 Caddy，未执行 force push。
