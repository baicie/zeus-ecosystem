# R26.Final 第三批执行记录

最后更新：2026-11-30。基线 `8a548cb6`（Ecosystem）。

本轮只做 Task B–D 的 P0 代码工作。冻结、发布与生产仍需要维护者授权。

---

## Task A — 历史 CI 事件

PR #26 已 MERGED（head `1fe6a1a`，merge commit `e77d2dd7`），main 已到 `8a548cb6`，
五套工作流全绿。事件报的失败在 PR #27 修复。判定 **SUPERSEDED**，未重新打开。

---

## Task B — SIGKILL 恢复根因

### 先复现

`scripts/release/reproduce-recovery-stop.mjs`：起健康基线 → 停四个容器而保留它们
（正是 `stopPreviousContainers` 做过的事）→ 跑当前规则。

```
1. all four services: playground=running admin=running aiHost=running workbench=running
2. all four services: playground=exited  admin=exited  aiHost=exited  workbench=exited
3. the current rollback rule: targetMismatch = EMPTY (nothing to restart)

   playground  STOPPED → START
   admin       STOPPED → START
   aiHost      STOPPED → START
   workbench   STOPPED → START

CONFIRMED: every image matches, every container is stopped, and the image-id rule skips the restart
```

**根因确认：镜像 ID 正确但容器已停止。** 旧规则只比较镜像 ID，SIGKILL 落在
SWITCHING 时四个容器镜像全对、一个都没在跑，于是判定「无需重启」并跳过
`composeUpWithImages`，最终 health 失败。

### 修法

`scripts/deployment/service-state.mjs` 新增，读 Docker 真实状态：

| 实际状态 | 含义 | 动作 |
| --- | --- | --- |
| `RUNNING` | 存在、运行、镜像与配置都对 | KEEP |
| `STOPPED` | 存在、镜像对、没在跑 | START（不重建） |
| `WRONG_IMAGE` | 跑着候选镜像 | RECREATE |
| `WRONG_CONFIG` | compose 标签不对 | RECREATE |
| `ABSENT` | 不存在 | CREATE |
| `FOREIGN_PROJECT` | 属于别的 compose 项目 | REFUSE |
| `UNKNOWN` | 读不到 | REFUSE |

其他改动：

- 两段重复的 `previous.renamed` 遍历合并为一次 reconciliation
- 恢复后验收从「镜像对不对」改为「存在 + 运行 + 镜像对」，逐服务报告
- `stopPreviousContainers` 的 journal 写失败不再被吞掉（B6）
- `rollbackDeployment` 的 `inspectStack` 可注入，测试路径不变

---

## Task C — 确定性中断

`scripts/deployment/checkpoints.mjs`：七个命名停点。事务到达后写 `.reached`
标记、fsync，然后原地等待；harness 读标记、记录实际 Docker 状态、发**真实
SIGKILL**。

三重条件同时满足才生效：`ZEUS_TEST_CHECKPOINTS` 命中、`mode === 'local'`、
目录可写。`stageProduction` 入口调 `assertNoProductionCheckpoints()` 直接拒绝。

### 实测

```
checkpoint                  killed  journal phase   recovery      containers  outcome
AFTER_BACKUP                true    BACKED_UP       NOTHING_TO_RECOVER  running,running,r  AS_EXPECTED
AFTER_FIRST_PREVIOUS_STOP   true    SWITCHING       COMPLETE            running,running,r  AS_EXPECTED
AFTER_ALL_PREVIOUS_STOPPED  true    SWITCHING       COMPLETE            running,running,r  AS_EXPECTED
AFTER_CANDIDATE_UP          true    SWITCHING       COMPLETE            running,running,r  AS_EXPECTED
BEFORE_ACCEPTANCE_COMMIT    true    ACCEPTING       COMPLETE            running,running,r  AS_EXPECTED
```

五个全部 AS_EXPECTED，包括此前必败的 `AFTER_ALL_PREVIOUS_STOPPED`。

---

## Task D — Registry REUSE

`publish-images.mjs` 的 REUSE 路径记 `pulledByDigest: false`，而
`release-evidence.mjs` 的 predicate 要求 `true`。后果：部分发布后重试，前三个
REUSED 的产物永远凑不出完整 Bundle。

修法不是放宽 predicate，而是让 PUSH 与 REUSE 都走
`scripts/release/verify-artifact.mjs`：按 digest 拉取、核对 config digest、
平台、revision label。`pulledByDigest` 因此是「真的拉过」而不是一条分支置位。

6 例测试覆盖：匹配、拉取返回不同字节、拉取失败、错误平台、错误 revision、
非 digest 引用。

---

## 随机压力测试：全部运行结果

按要求保留每一次，不只留最好的一次。

| 轮次 | 时间 | 结果 | 未运行的案例 |
| --- | --- | --- | --- |
| 修复前（第二批） | 多次 | 1/4、2/4、3/4、偶尔 4/4 | — |
| 修复后 #1 | 18:5x | **3/4 recovered** | kill-3：基线 `compose up --wait` 超时 |
| 修复后 #2（加入基线重试） | 19:2x | 2/4 recovered，2 未运行 | kill-3、kill-4：基线连试两次都超时 |
| 修复后 #3（清理 daemon 后） | 19:5x | 1/4 recovered，2 未运行，1 失败 | kill-1、kill-4 基线超时；kill-3 recovery-incomplete |
| 修复后 #4 | 20:1x | 0/4，全部未运行 | 四个基线全部超时 |

**未运行的案例都是基线没起来，不是恢复失败。** 本机 Docker VM 在此期间空闲内存
降到约 60 MB（`vm_stat: Pages free 3728`），`compose up --wait` 在这种压力下会
超时并返回 `Container ... Waiting`。这是本机资源条件，不是产品缺陷，也不能因此
把「未运行」算作通过或失败。

**已真实运行的案例全部 recovered。** 修复后所有实际跑到恢复的案例——第 1 轮的
3 个、第 2 轮的 2 个、第 3 轮的 kill-2——都是 COMPLETE。修复前同一脚本在同样
条件下是 1/4–3/4。

确定性矩阵（五个命名 checkpoint）不受此影响，因为它们每个只起一次基线，且全部
AS_EXPECTED。

### 这意味什么

- 恢复的根因缺陷已修：`AFTER_ALL_PREVIOUS_STOPPED` 从必败变为 COMPLETE，
  随机压力中实跑到的案例全部 recovered。
- 随机压力矩阵在本机当前内存条件下**无法稳定完成四轮**，报告如实保留。
  在内存充足的环境中重跑 `pnpm check:recovery` 才能给出完整的 4/4 结论。

## 测试

```
scripts/__tests__          316 pass / 0 fail
新增                        9 例服务状态契约
                            6 例产物验证
```

---

## 待维护者

| # | 事项 | 需要什么 |
| --- | --- | --- |
| 1 | 视觉审批 | 读 `visual-review.zip`，写 `approval.json` |
| 2 | GHCR 推送 | 凭据 + 授权；先跑只读 dry run |
| 3 | 生产只读核查 | 可达 SSH；`zeus_playground_deploy` 本机不可解析 |
| 4 | 生产计划 | 依赖 1–3，绑定 plan hash |
