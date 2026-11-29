# Task H — 生产交接准备

最后更新：2026-11-29。

## 当前真实限制

生产主机不可达。这不是「没有生产环境」，是这台机器无法确认它的状态。

```
$ ssh -o ConnectTimeout=4 -o BatchMode=yes zeus_playground_deploy 'echo ok'
ssh: Could not resolve hostname zeus_playground_deploy: nodename nor servname provided
```

历史记录里这个别名存在过，所以它可能只配置在特定机器的 `~/.ssh/config` 里。

## H2 — 需要的只读核查（取得授权后）

以下十一项**全部未核实**。`production.layout.json` 里的值是**声明**，不是实测：

| 项 | 状态 |
| --- | --- |
| Docker 容器列表 | UNKNOWN |
| 实际 Image ID 与 Registry Digest | UNKNOWN |
| 服务端口 | UNKNOWN（布局声明播放器 host/sandbox、admin、workbench 四个） |
| 当前反向代理配置 | UNKNOWN |
| 数据卷 | UNKNOWN（布局声明 `/home/ubuntu/zeus-admin/data`、`/home/ubuntu/zeus-ai/data`） |
| SQLite 及 Workspace 路径 | UNKNOWN |
| 磁盘剩余空间 | UNKNOWN |
| 备份能力 | UNKNOWN |
| 回滚镜像可用性 | UNKNOWN |
| 部署用户权限 | UNKNOWN |
| Caddy 状态 | UNKNOWN |

只读核查清单（**不要执行写操作**）：

```bash
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
docker inspect <container> --format '{{.Image}} {{json .Mounts}}'
docker image inspect <image> --format '{{index .RepoDigests 0}}'
df -h / /var/lib/docker
ls -la /home/ubuntu/zeus-admin/data /home/ubuntu/zeus-ai/data
caddy adapt --config /etc/caddy/Caddyfile 2>/dev/null | head -40
```

## H3 — Workflow

`product-deployment.yml` 保留三个 job，本轮没有新增自动化生产部署：

| job | 状态 |
| --- | --- |
| `guard` | 纯字符串比较，只能由 `workflow_dispatch` 触发 |
| `preflight` | 命令链在本地实跑通过（六项检查 `READY`）；**GitHub 上未 dispatch** |
| `rehearse` | 命令链在本地实跑通过（`LOCAL_VALIDATED`）；**GitHub 上未 dispatch** |

本地命令通过不等于 Workflow 已执行。两者的差别在编排层：checkout、setup-node、
artifact 上传、环境变量注入。本轮没有 dispatch 过任何一次——它需要仓库变量
（`vars.ZEUS_DEPLOYMENT_LAYOUT` 与四个 `vars.ZEUS_*_IMAGE`），而那些变量没有设置。

## H4 — 生产计划

要生成一份可执行的生产计划，需要按顺序：

1. **推送镜像**（Task G）：`bash scripts/release/publish-images.sh --confirm <sha>`
   → 得到四个 `repository@sha256:<manifest-digest>`
2. **只读核查生产主机** → 用实际镜像填 `expectedCurrentImages`
3. **生成证据包**：`pnpm deploy:evidence`
4. **生成计划**：`pnpm deploy:approve --unit full-stack --layout … --evidence …`
   → 得到 `approved-plan.json` 与其 sha256
5. **人工审核该计划**，明确：停机窗口、回滚目标、观察期
6. **执行**：`pnpm deploy:production --plan … --plan-sha256 … --evidence … --confirm production`

第 4 步生成的计划会记录：

- 当前镜像集合（`expectedCurrentImages`，逐产品）
- 候选镜像集合（`services`，manifest digest + platform）
- 部署作用域（`deploymentUnit`）
- Layout 与 Compose 的 sha256
- 证据包的 sha256

执行时 `assertPlanIsCurrent` 会逐产品比对实际运行镜像与计划记录。任何一项不符
报 `PLAN_STALE` 并拒绝——这时需要重新核查并生成新计划，而不是放宽检查。

## 部署单元作用域：目前只支持 full-stack

`deploy:approve --unit` 接受 `full-stack`、`admin`、`ai`、`playground`，但
**底层事务只实现了完整栈**：

`compose.yml` 声明四个服务，`compose up` 会协调全部四个。一个只含 admin 的计划
在执行时仍然会因为 `compose up` 而触及另外三个——`--remove-orphans` 已经移除，
但「不替换」不等于「不停止」。

**结论：生产执行只允许 `--unit full-stack`**，由 `deploy:production` 强制：

```
REFUSED: this plan deploys only admin, and the transaction reconciles all four
services: a unit-scoped production deployment is not implemented. Approve a
full-stack plan, or deploy that unit by hand.
```

拒绝而不是警告，因为一个只部署 admin 却静默重启了 AI 和 Playground 的执行，
比一个说自己做不到的执行危险得多。

## 剩余阻塞（生产侧）

| 项 | 解除条件 |
| --- | --- |
| 生产主机访问 | 维护者提供可达的 SSH 别名与只读凭据 |
| 镜像推送授权 | 维护者明确授权 `ghcr.io` 推送 |
| 数据兼容方向 | 本轮 `data-compatibility` 已 PASS（admin 向后读）；AI 单元仍缺 |
| 单元级部署 | 已在 `deploy:production` 拒绝非 full-stack；若要真正支持，需要先实现并验证 |
| 生产计划审批 | 人看过计划并授权 |
| 观察期 | 部署后按计划执行 |
