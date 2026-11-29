# Task J — 部署 Workflow 实跑与 Runner 只读交接

最后更新：2026-11-29。

## J1 — Workflow 链路真跑

`product-deployment.yml` 依赖仓库变量，本仓库尚未设置。为执行链路本身，用与
workflow 相同的命令、以 local 输入跑了一遍：

```
$ node scripts/deploy.mjs preflight \
    --layout infra/deployment/host-validation/production.layout.json \
    --env-file /tmp/j/production.env \
    --playground zeus-playground:base --admin zeus-admin:base \
    --ai-host zeus-ai-host:base --ai-workbench zeus-ai-workbench:base

ok   published-pair-present: Core 0.2.0-rc.8 / UI 0.2.0-rc.8
ok   all-four-images-present: playground=sha256:f37e6d60… admin=sha256:e8e5e80f…
ok   one-platform: linux/arm64
ok   images-share-one-revision: 0ebe59da…
ok   layout-valid: ok
ok   secrets-readable: ZEUS_ADMIN_EMAIL, ZEUS_ADMIN_PASSWORD, ZEUS_ADMIN_VIEWER_PASSWORD
READY
```

`rehearse` 那条链路在本轮其他任务里已经真实执行过：`deploy:local` 构建四个镜像，
`deploy:simulate` 起栈并返回 `LOCAL_VALIDATED`（见 `docs/r26.3-final-report.md`）。

**这不是 workflow 在 GitHub 上的执行。** 它证明的是 workflow 调用的那条命令链在本机
真实可用；GitHub 上的 job 编排（checkout、setup-node、artifact 上传）本轮没有跑。
两者不是同一件事，报告里分开写。

`guard` job 的确认逻辑是纯字符串比较，未单独执行——它的输入只能来自
`workflow_dispatch`。

## J2 — Runner 只读交接

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| 原 Core Runner 工作流 | **已移除** | `host-deployment-{prepare,stage2}.yml` 在 Core #426 中删除 |
| Ecosystem Runner | GitHub 托管 `ubuntu-24.04` | 七个 workflow 全部钉死该镜像 |
| Docker 权限 | **UNKNOWN** | 本机 Docker Desktop 可用；仓库 CI runner 上的 Docker 权限未验证 |
| Caddy 读取权限 | **UNKNOWN** | 生产主机不可达 |
| Secret 文件权限 | 已实现并验证 | `readProductionSecrets` 要求 mode 0600 且属主为部署用户；preflight 实测通过 |
| 实际生产容器 | **UNKNOWN** | 生产主机不可达 |
| 当前生产镜像 Digest | **UNKNOWN** | 同上 |
| 数据目录 | 布局声明 `/home/ubuntu/zeus-admin/data`、`/home/ubuntu/zeus-ai/data` | 来自 `production.layout.json`，**未在主机上核对** |
| 备份与恢复位置 | `--state-dir` 默认 `~/.zeus/deploy-state` | 本机验证；生产位置未确认 |

### 生产主机不可达

```
$ ssh -o ConnectTimeout=4 -o BatchMode=yes zeus_playground_deploy 'echo ok'
ssh: Could not resolve hostname zeus_playground_deploy: nodename nor servname provided
```

按任务要求，这是 `UNKNOWN`，不是「没有」。历史记忆里这个别名存在过（
`zeus_playground_deploy`），说明它可能只配置在特定机器或 SSH config 里，本机没有。

### 生产布局声明了什么

```
hosts:      playground.moonbyte.top, panel.moonbyte.top,
            admin.moonbyte.top, ai.moonbyte.top
products:   webc-studio, native-lab, admin, ai-workbench
containers: playground, admin, aiHost, workbench
dataDirs:   /home/ubuntu/zeus-admin/data, /home/ubuntu/zeus-ai/data
```

这份文件是**声明**，不是实测。四条数据里没有一条本轮在真实主机上核对过。

## J3 — 生产准入清单

正式生产操作前必须具备的，逐项对照：

| 前置条件 | 当前状态 |
| --- | --- |
| 冻结候选 | **未冻结**——本轮仍在产生提交 |
| 已发布镜像 | **未发布**——四个镜像只有本地 config digest |
| 完整必要验收 | **部分**——见 Task L |
| 数据兼容证据 | **缺失**——`data-compatibility` 维度 INCOMPLETE |
| 可信回滚目标 | **本地有，registry 无** |
| 可恢复部署 Journal | **已实现并验证**（SIGKILL 七场景） |
| 已验证的生产计划 | **无**——`deploy:approve` 未对真实 registry digest 运行过 |
| 真实维护者授权 | **无**——本轮不执行生产部署 |

八项里只有一项齐备。这不是进度问题，是**这一轮按设计不碰生产**的结果。
