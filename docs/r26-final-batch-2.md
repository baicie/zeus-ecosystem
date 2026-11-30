# R26.Final 第二批执行记录

最后更新：2026-11-30。

本轮只做自主工程任务（Task A–E）。Registry 发布、生产切换、观察期都需要
独立授权，清单见末节。

---

## Task A — 首次发布路径闭环

### 缺陷

`remote_digest()` 只有两个答案：

```sh
if ! out=$(docker manifest inspect "$reference" 2>/dev/null); then
  echo "UNKNOWN"
fi
printf '%s' "$out" | shasum -a 256 | cut -d' ' -f1
```

1. **没有 ABSENT**。新候选 tag 天然不存在，所以**第一次发布永远做不到**。
2. **摘要是对格式化 JSON 做 sha256**。registry 的摘要是它对自己存的字节算的，
   终端打印的缩进和键序是工具的选择，两者只可能碰巧相符。
3. **dry run 在查询 registry 之前就返回**，恰好漏掉它唯一能回答的问题。

### 修法

`scripts/release/registry-tag-state.mjs`：

| 状态 | 条件 |
| --- | --- |
| `PRESENT` | 认证成功，200，`Docker-Content-Digest` 存在且为 `sha256:<64 hex>` |
| `ABSENT` | 认证成功且 registry **明确 404** |
| `UNKNOWN` | 匿名 404、401、403、5xx、超时、TLS、无摘要头、非 JSON |

**匿名 404 是 UNKNOWN。** 私有仓库对无凭据客户端就是回答 404，与「不存在」不可
区分。把这条写成 ABSENT 就是「把 Registry 所有查询错误视为 ABSENT」的变体。

`manifestDigestSource` 记录摘要来自哪个头；`bodySha256` 单独存，用来暴露不一致，
**永不作为身份**。

`scripts/release/publish-preflight.mjs` 逐产品核对：

- product id、source commit、lockfile、schema
- 本地 image id **必须等于**验收记录里的 id（tag 可变，证据不可变）
- **revision label 缺失即拒绝**，不是跳过
- platform 必须在已通过构建的集合里

产品集合精确等于四个，缺一、重复、未知都拒绝。

`publish-images.sh` 变成一行 exec，逻辑在 `publish-images.mjs`。dry run 现在
真的查 registry，四个产品全部预检通过才开始推。

### 实测

对 `8cb5a458`：四个 `:publish` 的 revision 是 `e2648cc0`，预检逐项拒绝。
对冻结候选 `6995f9a7`：预检四产品全过；dry run 因本机无 GHCR 凭据返回
`UNKNOWN`（正确行为，不是 ABSENT）。

---

## Task B — 视觉审批

`reportVerdict` 找 `passed`/`verdict`/`conclusion`；审批的 schema 是
`products[].decision`。一份合法的三产品 APPROVED 读出来是 `UNKNOWN`。

修法是给视觉审批专用判定（复用 `validateApproval` 与 `approvalApplies`），
**不是**要维护者往审批里加一个多余的 `"verdict": "PASS"`：

| 状态 | 含义 |
| --- | --- |
| `PASS` | 三产品全 APPROVED，记录合法，绑定当前候选 |
| `STALE` | 记录合法，但属于另一个候选或另一份报告字节 |
| `REJECTED` | 某个产品被明确拒绝 |
| `FAIL` | 结构非法，或没有可对照的视觉报告 |
| `BLOCKED` | 没有审批记录 |

证据包的 `visual-review` predicate 同步改为复用审批自己的校验器，并核对候选 ID
与实际报告字节。

---

## Task C — 证据集合完整性

### C1 必需集合

`data-compatibility` 与 `image-delivery` 原来只检查「报告里有的都 PASS」。
一份只写一个单元或一个产品的报告即可通过。现在必需集合从契约派生：三单元、
四产品，缺一 / 重复 / 未知都拒绝，并有负向测试分别覆盖。

### C4 机器测试记录

`--unit-tests-passed` 写的是调用者声明。新增
`scripts/release/run-unit-tests.mjs`：跑 `node --test --test-reporter=tap`，
记录 runner 打印的计数与退出码。predicate 拒绝没有 `exitCode` 的报告；
`--unit-tests-passed` 也不再覆盖机器记录。

本机实测：301 passed / 0 failed / 0 skipped，exit 0。

### C6 故障矩阵与崩溃恢复

两处都是真实缺陷：

**故障矩阵只跑第一个案例。** 五个案例共用一个 state 目录，第一个切换后的案例
把 journal 停在 ACCEPTING，后续基线全被「unfinished deployment」拒绝。每案例
独立 state 后 5/5 PASS。

**崩溃恢复矩阵从未存在。** inventory 的 next 文本指向 `deploy:recover --matrix`，
这个 flag 不存在。新增 `scripts/release/recovery-matrix.mjs`：SIGKILL 真实事务、
读它留下的未完成 journal、再 recover，按 journal 相位与实际结果分类。

实测 4/4 recovered。

### C7

生成端与消费端共用 `checkReport`；路径安全检查保留（绝对路径、`..`、越界符号
链接一律拒绝）。

---

## Task D — 候选冻结与镜像

### 冻结

| 项 | 值 |
| --- | --- |
| Ecosystem commit | `0b8df506`（最终冻结） |
| Lockfile sha256 | `0af7752991d0…` |
| Core | 0.2.0-rc.8 `c508b035` |
| UI | 0.2.0-rc.8 `56ae1649` |
| Platform | linux/arm64（单一平台，不声明 amd64） |

### 交付证据（最终候选上重跑）

| 项 | 结果 |
| --- | --- |
| unit-tests | 301/301，exit 0，runner 记录 |
| fault-matrix | 5/5 注入点 PASS |
| crash-recovery | **1/4 recovered** —— 见下 |
| cross-version | admin 20/20、ai 26/26 七维 PASS、playground 33 步三闸 PASS |
| data-compatibility | 三单元全 PASS |
| 视觉包 | 34 张图，解压到任意路径可打开 |
| Registry dry run | 预检四产品通过；查询 401 → UNKNOWN（无凭据） |

### 崩溃恢复：真实缺陷，不冒充通过

`recovery-matrix.mjs` 在最终候选上只恢复 4 个 SIGKILL 案例中的 1 个；此前几轮
分别是 2/4、3/4，甚至有 4/4 —— 失败位置每轮不同。失败的表现是
`verdict.services=FAIL` /「the stack is not answering after recovery」/
`restoredContainers` 为空。

故障矩阵在同样的镜像上 5/5 通过，因为它在命名时点注入；SIGKILL 落在任意位置。
这是 rollback 路径的真实缺陷，已记入 `delivery/known-defect-recovery.json`，
需要单独改 `transaction.mjs` 1280–1400。**本轮不把 crash-recovery 计为 PASS。**

### 四镜像

用 `build-image.mjs` 从冻结 main 重建，`BUILD/STARTUP/HEALTH` 全 PASS。

### Playground 的构建契约

`VITE_ZEUS_SANDBOX_ORIGIN` 在**构建期**烧进 bundle。用生产 origin 构建的镜像
在本地模拟里 preview 永远不就绪 —— 它 frame 的是生产域名，本机解析不到。

这不是缺陷：本地验收用本地 origin 的构建（`LOCAL_VALIDATED` 四产品全过），
生产镜像只能对着生产布局验收。`build-image.mjs` 现在把构建参数写进证据。

---

## Task E — 视觉审查包

`temp/visual-review/visual-review.zip`，34 张图，自包含：

- Admin 8 场景：结构一致；候选与参考语言不同，像素 `NOT_RUN` 并注明原因；
  `roles` 一页有实际变化
- AI Workbench 11 张新基线（`NEW_BASELINE`），另有 3 个 `NOT_REACHABLE` 附原因：
  streaming 是 live provider 的传输态；Workbench 无 BYOK 密钥录入界面；
  replay Host 拒绝未录制命令，待批准抽屉恒为空
- Playground 6 场景

解压到任意路径验证：34 张图全部可解析，0 个绝对路径。

**Agent 没有也不能填写 APPROVED。**

---

## 交给维护者

| # | 事项 | 状态 | 需要什么 |
| --- | --- | --- | --- |
| 1 | 视觉审批 | 材料齐备（ZIP 已交付） | 人读后写 `approval.json` |
| 2 | Registry 推送 | 预检通过；dry run 因无凭据返回 UNKNOWN | GHCR 推送授权 + 凭据 |
| 3 | Evidence Bundle | 依赖 #2 | 推送后 `pnpm deploy:evidence` |
| 4 | 生产只读核查 | 阻塞 | 可达 SSH（`zeus_playground_deploy` 本机不可解析） |
| 5 | 生产计划 | 依赖 #2 #3 #4 | 审批具体 plan hash |
| 6 | 观察期与旧实现清理 | 依赖 #5 | 24–72 小时 |

第 6 项之外的自主工作已全部完成。
