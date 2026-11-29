# 部署故障注入矩阵

最后更新：2026-11-29。下面每一行来自一次真实运行，不是设计意图。

## 怎么跑

```bash
# 需要一个基线镜像集和一个候选镜像集
docker tag zeus-playground:d-compose zeus-playground:base
# … ai-host / admin / ai-workbench 同理
docker tag zeus-playground:d-compose zeus-playground:next   # 或另一次构建

bash scripts/deployment/fault-matrix.sh
```

脚本对每个注入点做两件事：先用 `base` 镜像集部署一个健康的栈并保留它，再用
`next` 镜像集升级并在指定位置抛错。然后读事务报告，而不是看进程退出码。

## 结果

| 注入点 | 事务状态 | 恢复容器 | 健康 | 需要人工 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `before-up` | `ROLLED_BACK` | 4 | PASS | 否 | 旧容器已改名为 `-r44-rollback-*`，尚未替换；按镜像集重新拉起 |
| `after-up` | `ROLLED_BACK` | 4 | PASS | 否 | 候选容器已启动，回滚以旧镜像集重跑 compose |
| `after-health` | `ROLLED_BACK` | 4 | PASS | 否 | 四个服务全部 healthy 之后失败，仍完整回滚 |
| `after-acceptance` | `ROLLED_BACK` | 4 | PASS | 否 | 验收已通过但写状态前失败，仍完整回滚 |
| `after-backup` | `FAILED` | 0 | — | — | 注入点在停止旧容器**之前**，什么都没改变，因此没有回滚可做 |

`after-backup` 的 `FAILED` 是对的：那一刻容器没被停止、数据库没被替换、没有候选镜像在跑。
把它写成 `ROLLED_BACK` 会让一次什么都没发生的运行看起来像一次恢复。

## 这一轮修掉的两个真实缺陷

### 1. 回滚曾经销毁自己要恢复的东西

`stopPreviousContainers` 把每个旧容器改名为 `<name>-r44-rollback-<stamp>`，以便回滚时改回来。
但 `docker compose up` 按 compose 标签与 `container_name` 协调：改名后的容器在 compose
看来是**孤儿**，候选栈启动时被删除。回滚随后对四个容器报：

```
failed to rename zeus-stage2-drill-playground-r44-rollback-… -> zeus-stage2-drill-playground:
Error response from daemon: No such container
```

也就是说：事务记录了四个健康的旧容器，升级在 `after-health` 失败，然后回滚**删掉了它正要恢复的
容器**。修法是回滚按 `previous.containers[*].imageId`（`docker inspect` 读到的 config digest，
不是 tag）重写 env 文件并重新 `compose up`。容器在不在都不影响结果——`compose up` 会把栈带回到
那组镜像。

改名路径保留：容器若真的还在，改名后 `start` 是零成本；不在了就交给镜像集重启。

### 2. `compose down --remove-orphans` 不能出现在回滚路径

回滚只需要**停止**候选容器。`down --remove-orphans` 会连改名后的旧容器一起删除——上面那条
`No such container` 就是它造成的。回滚改用 `compose stop`。

`composeDown` 本身保留，只用于两处：首次部署的失败清理（没有旧容器需要保留），以及本地跑完后的
清理。

### 3. 清单脚本用了 bash 专有语法

`TREE_MANIFEST_SCRIPT` 用 `read -r -d ''`，而 `dash` 与 `busybox` 都不支持——
`/bin/sh` 在 AI Host 镜像里是 dash，在 Playground 镜像里是 busybox。循环因此
**一条条目都产不出来**，一个已经正确解压的工作区被报成
`missing entry "public-replay"`，恢复被回滚，事务报 `requiresManualIntervention`。

改为 `find -exec sh -c`，除 POSIX 之外不依赖任何东西。这个缺陷只有在真实容器里
才会出现：本地 `node --test` 用的是 macOS 的 bash 5，行为完全正常。

### 4. 工作区恢复失败不再冒充「回滚失败」

`restoreWorkspace` 失败曾被推进 `errors`，而 `errors` 同时表示「旧容器起不来」。
两者后果不同：工作区丢了是对话记录丢失（严重，`requiresManualIntervention` 会置位），
容器起不来是**部署没在跑**。混在同一个数组里，让一次恢复了全部容器的回滚也报告失败。
工作区失败现在进 `warnings`。

## 仍然成立的既有语义

`after-up` 与 `after-health` 之间没有第三个注入点不是遗漏：`waitForHealth` 是同步阻塞的，
工具链里唯一的中间态是它内部的重试，注入它等同于注入 `after-health`。

## 未被这一轮覆盖

- 生产模式（`mode: 'online'`）。矩阵全部跑在 `local` 布局上；线上模式的差异在于布局来自
  受信任的文件、凭据来自 secrets 文件、并且要求 registry digest。回滚代码是同一条，
  但线上路径没有被真实执行过。
- 跨主机恢复（容器在另一台机器上）。`previous.containers[*].imageId` 在那台 daemon 上
  未必存在，`composeUpWithImages` 会失败——目前会如实报告为回滚失败，没有自动拉取。
- SIGKILL 期间的容器状态。工作区恢复有 SIGKILL 用例（见
  `scripts/__tests__/deployment/deployment-transaction-recovery.test.mjs`），事务本身没有。
