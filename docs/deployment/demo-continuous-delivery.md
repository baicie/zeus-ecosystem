# Demo 持续交付（R27）

## 1. 当前部署等级

Zeus 当前是 Demo，不是商业化生产系统。部署等级固定为：

| 等级 | 目标 | 当前是否采用 |
| --- | --- | --- |
| `DEMO` | 提交后自动构建、发布、部署，开发者尽快在浏览器看到最新代码 | **是** |
| `BETA` | 更严格的兼容性、回滚与观察要求 | 否，延期 |
| `PRODUCTION` | 灾难恢复、证据包、长周期观察、正式发布授权 | 否，延期 |

R26.Final 的生产级治理能力仍然保留在仓库中，但**不再是 Demo 部署的强制门禁**。
它们没有被标记为 PASS，只是按真实状态归档并延期：

- 48 小时连续观察：延期到 BETA/PRODUCTION。
- A2 历史 Bundle 接管记录：保留 `FAIL`/`INCOMPLETE` 事实，延期。
- Evidence Bundle、完整灾难恢复资格、跨平台隔离矩阵：延期。
- J4 历史资产退役与清理：延期，历史数据继续保留。
- 生产 registry 发布授权：Demo 只需要 TCR 推送权限，不采用 R26 的正式发布审批链。

任何“未完成”项都不会因为等级调整变成“已完成”。等级调整只改变它是否阻断
Demo 部署。

## 2. 自动部署链路

```text
git push main
  -> Demo deploy / Scope
  -> Demo deploy / Verify
  -> Demo deploy / Build <unit>
       linux/amd64 Docker build
       -> 并行发布到 TCR（候选按 candidateId 标记，published 按 commit 标记）
       -> digest 回读与 revision/build-info 校验
  -> Demo deploy / Deploy
       SSH 上传带 Commit SHA 的运行时包（compose + 部署脚本）
       -> 主机 flock
       -> 记录当前镜像 digest
       -> docker pull <repo>@<digest>
       -> docker compose up -d --no-deps <service>
       -> 容器健康 + HTTP 首页 + /build-info.json + /deploy/deployment-info.json
       -> 失败时恢复上一成功 digest
  -> 公共 URL 版本校验
```

工作流：`.github/workflows/demo-deploy.yml`

部署分支：`main`

Core 与 UI 已接入候选工作流。`ZEUS_DEMO_SOURCE=published` 保留 R27 的固定
npm 版本回退路径；设为 `candidate` 后使用同一次运行构建的 Core/UI tarball。
[跨仓库 Demo 全自动交付设计](cross-repository-demo-delivery.md)

```text
Core/UI main push -> demo-notify.yml -> ecosystem workflow_dispatch
ecosystem push/schedule/manual -> demo-deploy.yml
  -> resolve three main SHAs
  -> read public + host baselines
  -> accumulate scope from last success
  -> Core tarballs -> UI tarballs -> temporary overrides + lockfile
  -> per-unit checks -> local image -> TCR
  -> post-build source recheck -> host deploy by digest -> public readback
```

入口工作流：

| 仓库 | 工作流 | 作用 |
| --- | --- | --- |
| Core | `.github/workflows/demo-notify.yml` | `main` push 后调用 ecosystem |
| UI | `.github/workflows/demo-notify.yml` | `main` push 后调用 ecosystem |
| ecosystem | `.github/workflows/demo-deploy.yml` | 三仓快照、候选、构建、部署、补跑 |

首次启用候选模式时先以 `units=all` 手动运行一次，确认三个单元的主机基线可读。
之后自动入口使用 `units=auto`；定时补跑周期为 `7,22,37,52 * * * *`。

PR 不部署。`workflow_dispatch` 可指定 `auto`、`all` 或逗号分隔的
`playground,admin,ai`。

## 3. 影响范围

`scripts/deployment/demo-source-scope.mjs` 从每个单元最后成功的 ecosystem/Core/UI
快照累计比较到本次三仓 `main`：

| 变更 | 部署单元 |
| --- | --- |
| ecosystem 单应用路径 | 对应单元 |
| ecosystem 根锁文件/共享构建输入 | 全部 |
| Core 运行时、编译器或未知构建输入 | 全部 |
| Core 纯文档 | 不部署 |
| UI 包源码 | 依赖闭包包含该包的 Admin/AI |
| UI 根锁文件/共享构建输入 | Admin、AI |
| UI 纯文档、未消费包 | 不部署 |
| Playground 的 UI 来源 | `null` |
| `apps/playground/**` | Playground |
| `apps/admin/**` | Admin |
| `apps/ai-workbench/**` | AI |
| `pnpm-lock.yaml`、根 `package.json`、`pnpm-workspace.yaml` | 全部 |
| `infra/contracts/published-pair.json`、`products.json` | 全部 |
| `scripts/release/build-info.mjs`、构建/部署工具 | 全部 |
| `docs/**`、`scripts/__tests__/**`、`.github/**` | 不部署 |
| 无法识别的路径 | 全部（fail-safe） |

选择“全部”是安全方向：多重建一个应用的成本远低于生产停在旧代码而工作流显示绿色。

## 4. 凭据

工作流复用现有 TCR 只读/推送账号，并新增一组专用 Demo 部署密钥。

| 名称 | 类型 | 用途 |
| --- | --- | --- |
| `TCR_USERNAME` | Secret | TCR 登录 |
| `TCR_PASSWORD` | Secret | TCR 登录 |
| `ZEUS_DEMO_SSH_KEY` | Secret | GitHub Actions 登录 Demo 主机 |
| `ZEUS_DEMO_KNOWN_HOSTS` | Secret | 固定主机公钥，禁止首次连接信任 |
| `ZEUS_DEMO_HOST` | Variable | `ubuntu@82.156.234.84` |
| `ZEUS_DEMO_DEPLOY_ENABLED` | Variable | 设为 `true` 后 push 自动部署 |
| `ZEUS_DEMO_SOURCE` | Variable | `published`（回退）或 `candidate`（三仓候选） |
| `ZEUS_DEMO_DISPATCH_APP_ID` | Variable（Core、UI） | Demo 通知 GitHub App ID |
| `ZEUS_DEMO_DISPATCH_APP_PRIVATE_KEY` | Secret（Core、UI） | App 安装令牌私钥 |

私钥只存在于 GitHub Actions Secret 和主机 `authorized_keys` 对应的公钥中；
仓库、日志与构建产物不含私钥。`ZEUS_DEMO_DEPLOY_ENABLED` 是一次性开关，
不是每次部署的人工审批。

GitHub App 只安装在 `baicie/zeus-ecosystem`，授予 `Actions: write`。Core/UI
通知工作流用它换取短期 installation token，调用固定的 `demo-deploy.yml`。
接收端重新解析三仓 `main`，所以 `source_repo`/`source_sha` 只用于摘要，不是构建输入。

## 5. 版本可见性

三个应用都提供：

```text
GET /build-info.json                构建身份（commit、builtAt、version、artifactDigest）
GET /deploy/deployment-info.json   部署身份（commit、buildTime、deploymentTime、imageDigest）
```

`deployment-info.json` 的 schema 为
`zeus.ecosystem.deployment-info/v1`，由主机部署脚本在容器启动前写入、健康检查后
补齐最终值。它通过只读 bind mount 进入容器，不写入镜像，也不依赖数据库。

浏览器验证示例：

```bash
curl -fsS 'https://playground.moonbyte.top:8443/deploy/deployment-info.json' | jq
```

三个应用均未注册 Service Worker；部署脚本和验证请求都使用 `no-cache`。
Cloudflare/Caddy 可能对静态资源提供缓存，因此验收以带查询串的
`deployment-info.json` 与 `build-info.json` 为准。

Playground 顶栏还显示 `version · short-commit` 徽标，`aria-label` 携带完整
commit，`data-deployment-id` 携带部署 run id。Admin 与 AI 使用同一
`/deploy/deployment-info.json` 端点。

## 6. 健康检查与回滚

部署成功不能只用 `docker ps` 的 `running` 判断。脚本依次检查：

1. 容器 `running` 且 Docker health 为 `healthy`。
2. 应用首页返回 2xx。
3. 应用健康端点返回 2xx。
4. `/build-info.json` 的 app commit 等于候选 commit。
5. `/deploy/deployment-info.json` 的 commit 等于候选 commit，状态为 `success`。
6. 公共 URL 的 `deployment-info.json` 返回同一 commit。

失败时：

- 保留 `docker logs --tail 300` 到
  `/home/ubuntu/.zeus/deploy-state/demo/<unit>/logs/`。
- 若存在上一成功 digest，自动恢复该 digest 并重新做同一组健康与版本检查。
- 回滚失败时状态为 `FAILED_ROLLBACK_FAILED`，不会误报成功。
- 数据库结构变更且无法安全回退时，请求必须携带 `rollbackAllowed: false`，
  脚本会停止而不是盲目回滚。
- 同一组源码输入因健康检查失败并回滚后，定时补跑不会自动重复同一候选。
  相关源码变化后自动恢复；维护者需要立即重试时显式指定单元，例如
  `units=admin`。

当前三个 Demo 应用的普通代码部署不包含不可逆数据库迁移。

### AI 主备切换

生产 AI Workbench 是静态应用。Caddy 的 AI 站点采用
[主备代理配置](../../infra/deployment/production/ai/reverse-proxy.caddy)，优先访问
`127.0.0.1:8083`。首次配置主机时只替换 AI 站点的 `reverse_proxy` 块，
保留证书和其他站点，校验通过后热加载。常规部署不会改写 Caddy。

部署脚本使用独立 Compose 项目 `zeus-ai-workbench-standby`，在
`127.0.0.1:18083` 启动同一摘要的备用实例。健康检查、首页、版本和部署记录
通过后才更新主实例。主容器重建期间由备用实例接流量，成功后保留同版本热备。
回滚时同样先更新备用实例，备用实例故障时仍会尝试恢复主实例。
Admin 的 SQLite、旧 AI Host 和隔离演练均不使用双实例。

## 7. 并发与版本倒退

- 工作流并发组固定为 `demo-deploy-refs/heads/main`，`cancel-in-progress: false`。
- GitHub 对同一并发组只保留一个 pending run；新提交替换旧的 pending run。
- 主机使用 `flock` 串行化实际部署。
- 主机状态记录 `runId`；低于已记录值的 run 被拒绝。
- 部署始终按 digest，不按可变 tag；旧 run 即使重新执行也不能覆盖新镜像。

## 8. 数据保护

- 只对选中的 compose service 执行 `up -d --no-deps`。
- 不执行 `docker compose down`、`down -v`、全局 prune 或镜像清理。
- Admin 的 `/home/ubuntu/zeus-admin/data` 继续 bind mount 到 `/data`。
- 历史 AI Host 容器、镜像、SQLite、Workspace 不在本链路中触碰。
- 部署前记录 Admin 数据库行数/完整性检查，部署后复核。

## 9. BYOK CSP

AI Workbench 的 CSP 由 `ZEUS_BYOK_CONNECT_SRC` 控制，默认 `connect-src 'self'`。
Demo 只允许项目自己的受控 Gateway Origin：

```text
ZEUS_BYOK_CONNECT_SRC=https://gw.moonbyte.top:8443
```

不关闭 CSP，不使用 `*`，不无条件放行外部连接。新增 Gateway 必须明确加入该
白名单并重新部署 AI 单元。

## 10. 性能目标

候选镜像在各自的 runner 并行构建。部署主机提供当前镜像各层的未压缩摘要，
工作流把它们与同一仓库、同一镜像摘要的 TCR 清单逐层对应。
[增量发布脚本](../../scripts/release/demo-image-layers.mjs) 通过固定版本和校验和的
`regctl` 复用相同层，校验并上传变动层和配置，回读清单摘要。
随后仍按摘要执行 `docker pull`，检查候选标签和容器内的 `build-info.json`。
缺少可复用层时走完整推送。发布步骤的 `TCR layers` 日志记录复用量和上传量。

基础镜像更新时，`Stage runtime layers` 和 Core 构建并行。独立的 runner 从
Docker Hub 解析 Dockerfile 中运行阶段的 Node 或 Nginx 镜像，校验 Linux AMD64
配置摘要，建立未压缩层与 gzip 层的对应关系。仅对主机基线缺失的层，
[主机脚本](../../scripts/deployment/demo-runtime-blobs.sh) 从腾讯云镜像源按摘要
下载，校验 SHA-256 后用主机已有的 Docker 凭据写入各自的 TCR 仓库。
Node 和 Nginx 并行同步，每路优先传输大层。Playground 和 AI 优先在 TCR 内
跨仓库复用 Nginx 层，失败后再上传已校验的文件。这个步骤不写标签，也不启动容器。
`TCR runtime` 分别记录主机上传、跨仓库复用和已存在的字节数。
发布时以实际构建的镜像配置逐层匹配，
未确认或不匹配的层仍由 runner 上传。

加速为可选项。主机使用与 [runner 安装脚本](../../scripts/release/install-demo-regctl.sh)
相同的 Linux AMD64 二进制，放在 `~/.zeus/deploy-state/demo/tools/regctl-v0.12.0`，
权限设为 `0700`。每次使用前验证校验和。若主机缺少工具、无写入权限、
镜像源不可用或传输超时，仍可直接发布，无需将 GitHub 的 TCR 凭据发送到主机。

需要复测 Rust 冷编译时，可在推到 ecosystem 的 main 的最后一条提交信息中加
`[rebuild-rust]`。该次推送跳过 Core、UI 候选包和 Rust 缓存的恢复，
保留常规影响范围、Docker 分层复用和部署校验。工作流中可分别查看
`Build Linux native compiler` 和 `Build WASM compiler` 的用时。
已有缓存和后续普通推送不受影响。

提交信息加 `[refresh-layers]` 可跳过从上一版镜像复用层，复测基础层同步和应用层上传。
此标记可与 `[rebuild-rust]` 组合。主机会按摘要重新下载和上传每个不同的
基础层，即使 TCR 已有该层。相同 Nginx 层仍跨仓库复用。
保留部署前的主机基线核验和回滚目标。
它不会更改 Dockerfile 版本，也不会强制选中无变更的应用。

目标链路耗时 3–5 分钟，硬上限约 10 分钟。真实耗时以
`demo-deploy` 工作流 run 与部署结果 JSON 的 `durationSeconds` 为准；未达到时
如实记录，不把目标写成结果。

R27 实测：单应用 2m31s–3m01s，三个应用共享依赖 4m39s，三个应用 + 部署引擎
更新 4m15s。完整记录见 `docs/acceptance/r27-demo-cd.json`。

## 11. 实际验收

R27 Demo 验收已完成，证据：

- `docs/acceptance/r27-demo-cd.json`
- `docs/acceptance/r27-demo-rollback.json`
- `docs/acceptance/r27-admin-persistence.json`
- `docs/acceptance/r27-browser-persistence.json`
- `docs/r27-demo-status.md`

R26 生产治理项的真实状态与延期结论：
`docs/acceptance/r26-final-disposition.json`。
