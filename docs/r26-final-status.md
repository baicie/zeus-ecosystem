# R26.Final 结项状态

> **R27 处置说明（2026-12-03）**：项目当前交付等级为 `DEMO`。以下 R26 状态按
> 原样归档，**没有**被改写为 PASS。48 小时观察、A2、Evidence Bundle、完整灾难
> 恢复资格、跨平台矩阵与 J4 已从 Demo 关键路径移除，延期至 BETA/PRODUCTION。
> 见 `docs/acceptance/r26-final-disposition.json` 与 `docs/r27-demo-status.md`。

**截至** 2026-12-03 13:55 CST（2026-12-03 05:55 UTC）
**结论** **未完成，不能标记结项。**

工程整改、十八场景隔离、AI BYOK 跨版本、AI 当前版本 E3、单元级发布代码、
产品验收与自动化设计验收均已完成并有真实执行证据。仍存在的硬阻断是：48 小时
观察期、A2 接管记录真实性、生产 BYOK CSP 授权、生产 registry 发布授权、
J4 历史资产保留条件。

---

## 1. 三仓基线

| 仓库 | 工程 HEAD | 说明 |
| --- | --- | --- |
| `zeus` | `836171b8cd1e11d6c418353d25fbe1ba1a3761ed` | 本轮未修改 |
| `zeus-ui` | `b84eca3eadf53f7272b13004988e7307256a9e02` | 本轮未修改 |
| `zeus-ecosystem` | `68fda5f` | 工具链 `1157328`；最终证据报告提交仅改 docs/acceptance |

`zeus-ecosystem` 本轮新增：

- `apps/ai-workbench/scripts/checks/rehearse-byok-cross-version.ts`
- `.github/workflows/byok-restore.yml`（手动触发，GitHub 托管 `ubuntu-24.04`）
- `scripts/deployment/observation-window.mjs`、`observation-browser.mjs`
- `scripts/deployment/isolation-observer.mjs`
- `scripts/deployment/historical-adoption-assessment.mjs`
- `docs/acceptance/historical-adoption-assessment.json`
- `docs/acceptance/production-baseline.json`
- `docs/acceptance/retention-inventory.json`

发布身份仍是 Core `0.2.0-rc.8` / UI `0.2.0-rc.8`。没有发布 rc.9，没有修改已发布
npm 包或 Tag，没有 force push。

## 2. 生产与 Journal（A）

2026-12-03T01:47:12Z 只读复核，生产未被修改：

| 单元 | Container | Image ID | Config Digest | Started (UTC) | Restarts | Health |
| --- | --- | --- | --- | --- | --- | --- |
| playground | `c28c2789e986` | `562a804b8174` | `f931de59a120` | 08:04:36 | 0 | healthy |
| admin | `98fe1b6b28ca` | `02232023b09f` | `0415b2ca806d` | 08:30:40 | 0 | healthy |
| ai | `55bfb6459a28` | `5a3ba00c2d07` | `8dd9c0cd820f` | 09:15:50 | 0 | healthy |

三个单元均有 COMMITTED Journal。28 个事务中 3 COMMITTED、25 ROLLED_BACK、
0 未终结；18 份有 scope 的事务 canonical hash 全部匹配 Journal；18 份 previous
snapshot 全部存在且 sha256 与 previous-deployment composeSha256 一致。

**A2 仍失败：**

- 三份 `adopted.json` 的 `candidateId` 均不等于对应 COMMITTED Journal：
  playground `6a967fbb…` vs `acb377e0…`；
  admin `18103685…` vs `87fc8d39…`；
  ai `e68e8a43…` vs `446c19ed…`。
- adopted 记录与 approved-plan candidate 一致，当前运行镜像也未漂移；漂移发生在
  “计划 candidate”和“事务实际 COMMITTED candidate”之间。
- Playground/Admin 的 `evidenceSha256` 在 deploy/state 树中找不到对应文件；AI 的
  evidence 存在且 hash 匹配。
- 对整台生产主机 `/home/ubuntu` 的 5,673 个文件做了只读 SHA-256 搜索，仍未找到
  Playground `91de215a…` 与 Admin `d5430b3f…` 的原始证据文件。
- 三份 `adopted.json` 均没有 journal 绑定字段。
- 有边界的 GitHub Actions Artifacts 与本地旧交付包搜索也未找到这两个原始摘要。

这些事实已写入 [历史接管评估](acceptance/historical-adoption-assessment.json)：
三份 Journal candidate 均可从 journal 字段逐字节复算；AI 的 plan candidate 也能
从原始 bundle 复算；Playground/Admin 的原始 bundle 缺失。结论是
`HISTORICAL_PROOF_INCOMPLETE`，不是当前容器故障。旧代码的
`candidateId: approvedPlan.candidateId` 与事务 Journal 公式的差异已保存在报告的
`rootCause` 中。

这是历史接管记录的真实缺陷，不是可以通过改写生产记录消除的问题。当前健康生产
不得为补记录而重启或重新接管。复核证据：`temp/r26-final-production-recheck.json`、
`temp/r26-final-recheck/identity-20261203T014712Z.json`。后者只读确认三个容器、
Registry manifest/config 与上次复核一致，并确认三份归档 `adopted.json` 与 Journal
的候选仍不一致。

独立的 [当前生产基线](acceptance/production-baseline.json) 已按三个单元记录当前
容器、Registry manifest/config、Compose/Scope 和恢复资产；三个当前身份均为
`VERIFIED_CURRENT_BASELINE`。Playground/Admin 的恢复资产是已验证但未演练的
Snapshot，AI 是 E3 `QUALIFIED`；该基线不会把历史 Receipt 升级为有效。

`DATA_LOSS_UNKNOWN` 继续成立。Admin/AI/AI Host SQLite `integrity_check=ok`、
Workspace 存在、事故前写入时间早于事故，只能降低疑虑，不能证明零损失。

### 观察期（I）

- 起点：playground `2026-12-02T08:05:09.779Z`、admin `2026-12-02T08:30:43.118Z`、
  ai `2026-12-02T09:15:59.374Z`（各自 COMMITTED Journal 的 `updatedAt`）
- 已观察：全单元最小值 20.64h / 48h（第 21 个样本，`2026-12-03T05:54:28.641Z`）
- Journal 时间边界：`2026-12-04T09:15:59.374Z`（最晚单元满 48h）
- 覆盖窗口起点：`2026-12-03T01:30:14.834Z`（最后一个超过三小时采样间隔之后）
- 最早完成：`2026-12-05T01:30:14.834Z`（覆盖窗口满 48h；覆盖条件晚于 Journal 时间边界）
- 样本：三端点 HTTP 200，Admin DB `ok`，零重启，零产品异常；每个样本同时记录
  Playground 编译/preview/CSP、Admin 登录页/API、AI BYOK/vault/会话和浏览器错误

第 14、15 个样本的浏览器工具被系统缓存清理破坏，记录为 `MEASUREMENT_UNAVAILABLE`
且不参与观察时长；外部 curl 同时确认三站点均 200、三容器均 healthy。重装
Playwright Chromium 后第 16 个样本恢复，后续样本正常。

当前覆盖字段：21 个样本，其中 19 个有效健康样本、2 个测量失败样本；覆盖窗口内
9 个有效样本，最大有效间隔约 68 分钟，`browserValidSamples` 持续增长，未解决异常为 0。
`OBSERVATION_COMPLETE=IN_PROGRESS`。
不能用文档时间或当前健康状态代替观察期。

## 3. 工程整改（B/C/G）

### deploy:simulate

`563f46a` 修复模拟入口未建立 `deploymentUnit`、`plannedProducts`、`topology` 的
问题，并把生产/模拟共享字段收敛到 transaction options。真实执行：

- `pnpm deploy:local`：四镜像构建，四产品 `LOCAL_VALIDATED`
- `deploy:simulate`：`STAGE2_LOCAL_INTEGRATION_PASS`，四产品 `LOCAL_VALIDATED`
- 单元模拟、启动失败、自动回滚、首次失败 `ROLLED_BACK` 均真实执行

报告：`temp/deploy/local/simulate/deployment-transaction.json`。

### 恢复作用域

`685bbf8` 让 `recoverFromJournal` 从 Journal 读取 scope/scopePath，校验 schema、
digest、unit，并把 scoped layout 传给 rollback。真实 SIGKILL 后的独立
`deploy.mjs recover` 已覆盖三个 checkpoint。

### 发布 REUSE 与生产门禁

`da7ddbc` 修复 `planProduct`：present tag 不再用 manifest config digest 对比本地
image ID，而是按发布平台真实拉取 tag，比较远端镜像与本地镜像的 `imageId`。

`050e345` 修复 `release-candidate` 的 `image-delivery` 身份缺陷：生产 registry
必须是已配置、非 loopback，报告必须为 `PUSHED` 且 reference 属于该 registry。
离线候选因此如实显示 `INCOMPLETE — no production primary registry is configured`。

## 4. 十八场景隔离（C）

最终矩阵：`r26final11`，tooling `3eb1893fc432`，平台 host `darwin/arm64`、
Docker `linux/arm64`，**18/18 PASS**。

| 场景 | playground | admin | ai |
| --- | --- | --- | --- |
| successful-deployment | PASS | PASS | PASS |
| candidate-startup-failure | PASS | PASS | PASS |
| after-health-failure | PASS | PASS | PASS |
| sigkill-after-previous-stop | PASS | PASS | PASS |
| sigkill-before-acceptance-commit | PASS | PASS | PASS |
| sigkill-during-recovery | PASS | PASS | PASS |

关键事实：

- 三个 `candidate-startup-failure` 均为真实 `candidateVariant=bad` 镜像。
- 三个 SIGKILL 场景均为真实进程 kill，`processKilled=true`，checkpoint 分别为
  `AFTER_ALL_PREVIOUS_STOPPED`、`BEFORE_ACCEPTANCE_COMMIT`、`DURING_RECOVERY`；
  恢复由独立 `deploy.mjs recover` 完成。
- 18 个 case 均在事务期间持续采样非目标端点；每个 case 至少 8 个样本、0 次失败。
- Admin 作为非目标单元时，矩阵通过 Admin 容器内的 SQLite 执行连续写入；写入数与
  样本数一致，业务表摘要与数据库 inode 不变。
- 18 个 case 的 `foreignContainerEvents=[]`、`foreignDataMutations=[]`、
  `foreignServicesAvailable=true`、`targetVerified=true`、`sentinelUnchanged=true`，
  且每个 case 都有真实 Docker Events。
- 所有故障 case `failureActuallyInjected=true`；成功路径为
  `target=PASS, recovery=NOT_APPLICABLE`。

正式证据：`docs/acceptance/deployment-isolation.json`，18 cases、0 problem、
tooling `3eb1893`、`DEPLOYMENT_ISOLATION=PASS`、
`PRODUCTION_TOPOLOGY_COMPATIBILITY=PASS`。原始报告：
`temp/deploy/isolation-r26-final11/isolation-matrix.json`。

本轮使用了从 `b7fd3a4` 构建的 base 与当前 `3eb1893` 构建的 next，均为
`linux/arm64`，base/next 容器内容不同。`r26final8` 没有作为正式证据：首次把
Admin 连续写入放在宿主机、通过 Docker Desktop 共享挂载访问 SQLite，污染了隔离
测试库；随后改为在 Admin 容器内写入并重新运行。`r26final9` 是修复后的过渡报告，
`r26final11` 是最终工具链上的报告。

**平台限制：** 这是 macOS arm64 上的 linux/arm64 真实 Docker 运行，不是 Linux
AMD64 主机；E3 另由独立 Linux AMD64 CI 主机完成。隔离矩阵报告没有冒充跨平台。

## 5. AI BYOK（D/E）

### 产品门禁

Fixture 产品验收 69 项 PASS，覆盖 vault 创建/解锁/锁定、Provider 保存、API Key
不进入浏览器存储、streaming、Stop、错误状态、刷新后会话恢复、Theme/Locale。
P0 72 项、CSP 5 项、视觉 6 项均 PASS。没有商业 Provider 凭据，
`LIVE_BLOCKED`；fixture 不冒充真实 Provider。

生产 CSP 仍为 `connect-src 'self'`，`ZEUS_BYOK_CONNECT_SRC` 为空。
页面与 vault 可用，但浏览器请求用户配置的外部 Gateway 会被 CSP 阻断；
`byokReadiness.status=BLOCKED`。放开所有来源不是修复方式，需要维护者提供批准的
Gateway Origin 并授权 AI 单元重新部署。

### CURRENT_VERSION_RESTORE / E3

`temp/deploy/production/ai/restore.json` 现在是 GitHub Actions run
[46966250025](https://github.com/baicie/zeus-ecosystem/actions/runs/46966250025)
的正式报告，**`passed=true`、`e3Status=QUALIFIED`**：

- 环境：`linux/x64` host，Docker `linux/x86_64`，独立于生产主机；
- 镜像：按 digest 拉取 `5a3ba00c…` 的 `linux/amd64`；
- 容器：第一次 `698c3aea…`，销毁后第二次 `2756e9b7…`，两者镜像相同；
- 浏览器：同一 Chromium profile 在重建后解锁 vault、保留 thread 与 provider；
- 负向：全新 profile 三项均为空；
- `problems=[]`。

本地 macOS arm64 运行仍只证明恢复机制，报告保留在历史记录中；
`infra/deployment/production/ai/byok-baseline.json` 已把 E3 记为 `QUALIFIED`。

### BYOK_CROSS_VERSION

`temp/rehearsal/byok-cross-version-2026-12-02T20-34-31-909Z-18481.json`，
schema `zeus.ecosystem.ai-rehearsal/v1`，`passed=true`：

- baseline：已发布旧镜像 `ccr.ccs.tencentyun.com/zeus123/ai-workbench:7d439e7`
  （`03d099df…`）；
- candidate：`zeus-ai-workbench:local`（`00a1383e…`），产品文件与当前生产
  `b7fd3a4/5a3ba00c` 相同（排除 `build-info.json`）；
- 正向：candidate 读取 baseline 的 vault/provider/会话；
- 候选写入：candidate 追加消息，并新建第二个会话；
- 反向：切回 baseline 后，两个候选写入的会话都可读；
- 真实 Docker、真实 Chromium、同一 Origin；不是同一镜像改名。

`cross-version` 与 `data-compatibility` 因此均 PASS。

历史 AI Host 资产（容器、镜像、SQLite、Workspace、私有配置）全部保留。责任分类
为 `DEMO_SEED`，但仅针对当前可读资产，不证明历史上从未存在真实用户数据；
恢复策略为独立产品操作，不由 BYOK 失败自动触发。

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
| 同 tag 换成本地不同镜像 | REFUSE，exit 2 |
| 断 registry 后部分失败 | playground PUSHED、admin FAILED，报告 INCOMPLETE |
| 恢复 registry 后重试 | playground REUSED，其余 PUSHED，报告 PUSHED |

证据：`docs/acceptance/r26-final-release-rehearsal.json`、`temp/release-local/*`。

**生产发布未执行。** 生产 primary registry 未配置，也没有生产发布授权；本次只验证
隔离 registry 上的代码与范围语义。`DELIVERY_READY` 仍为 `INCOMPLETE`。

## 7. 八态生命周期

`docs/acceptance/r26-final-lifecycle.json`，`lifecycleComplete=false`：

| 状态 | 判定 | 依据 |
| --- | --- | --- |
| ENGINEERING_COMPLETE | PASS | 667/667 tests，exit 0 |
| PRODUCT_ACCEPTED | PASS | browser-gates、visual、cross-version、persistence-contract 全 PASS |
| DEPLOYMENT_ISOLATION_PASS | PASS | 18/18 cases，tooling `3eb1893` |
| DEPLOYMENT_REHEARSED | PASS | simulate PASS，LOCAL_VALIDATED |
| DELIVERY_READY | INCOMPLETE | release-evidence bundle STALE；无生产 registry 发布 |
| PRODUCTION_ACCEPTED | FAIL | 三份 adopted candidateId 与 Journal 漂移 |
| OBSERVATION_COMPLETE | IN_PROGRESS | 20.64h / 48h（全单元最小值） |
| LEGACY_REMOVED | BLOCKED | J4 保留条件未满足 |

工程测试报告：`temp/release/unit-tests.json`，667 passed、0 failed、0 skipped，
报告在最终代码 HEAD 上重跑。产品候选：`temp/release-candidate.json`，仍有
`image-delivery` 与 `production-authorization` 未 PASS；`DELIVERY_READY` 同时
记录 release-evidence bundle 对当前工具链 STALE。

## 8. CI 与证据

工具链提交 `3eb1893` 已推送。该 HEAD 上五个 Workflow 均 success：

- Repository policy：`47035524139`
- App images：`47035524138`
- AI Apps：`47035524141`
- Published Core consumer smoke：`47035524171`
- Published consumer：`47035524135`

更早的 `0362d3b` 上五个 Workflow 也 success；首次 Published consumer 运行
`47024087412` 在 `Install browsers` 卡住并取消，随后同 HEAD 重跑
`47027897365` success。取消记录保留为基础设施异常，不写成产品失败。
其后的 docs/evidence 提交 `a1db4f4` 上五个 Workflow 同样全部 success：
Repository policy `47036080269`、App images `47036080388`、AI Apps
`47036080339`、Published Core consumer smoke `47036080289`、Published consumer
`47036080271`。
最终证据提交 `68fda5f` 上五个 Workflow 也全部 success：
Repository policy `47046640832`、App images `47046640916`、AI Apps
`47046640801`、Published Core consumer smoke `47046640873`、Published consumer
`47046640816`。
`BYOK Restore E3` 在 `0b99364` 上 success（run `46966250025`）。

正式或可复核证据：

- `docs/acceptance/deployment-isolation.json`：18/18，tooling `3eb1893`
- `docs/acceptance/r26-final-lifecycle.json`：八态，当前 HEAD
- `docs/acceptance/historical-adoption-assessment.json`：历史证据缺口
- `docs/acceptance/production-baseline.json`：当前生产基线
- `docs/acceptance/retention-inventory.json`：J4 保留清单
- `docs/acceptance/r26-final-release-rehearsal.json`：隔离 registry 发布演练
- `temp/release/unit-tests.json`：667/667
- `temp/r26-final-production-recheck.json`：生产只读复核
- `temp/deploy/production/ai/restore.json`：E3 `QUALIFIED`
- `temp/rehearsal/byok-cross-version-2026-12-02T20-34-31-909Z-18481.json`：
  BYOK 跨版本
- `temp/deploy/isolation-r26-final11/isolation-matrix.json`：最终矩阵原始报告
- `temp/deploy/production/observation.json`：21 个观察样本

## 9. 剩余阻断与结论

| 阻断 | 为什么现在不能关闭 |
| --- | --- |
| 观察期 | 全单元最小 20.64h / 48h；覆盖窗口起点 2026-12-03T01:30:14Z，最早 2026-12-05T01:30:14Z 才满足覆盖 |
| A2 接管记录 | candidateId 漂移、两份 evidence 缺失、无 journal 绑定；历史证明保持 INCOMPLETE |
| 生产 BYOK | CSP 无外部 Gateway origin；无商业 Provider 凭据，LIVE_BLOCKED |
| 生产发布 | 无生产 primary registry 配置/授权，DELIVERY_READY 未完成 |
| J4 | 观察期未满，历史 Host 资产保留清单已建立，删除未授权 |

在上述条件满足前，R26.Final 的状态是：**工程整改、隔离能力、BYOK 跨版本与 E3
已完成；正式结项未完成。**

本轮未发布 rc.9，未修改已发布 npm 包或 Tag，未修改健康生产容器、数据、旧镜像或
Caddy，未执行 force push。
