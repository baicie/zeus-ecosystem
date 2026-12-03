# R27 Demo 持续交付状态

**截至** 2026-12-03 16:21 CST（2026-12-03 08:21 UTC）

**结论** **DEMO 交付目标已完成。**

当前部署等级是 `DEMO`。R26.Final 的生产治理项按真实状态归档并延期，不阻断
Demo 交付；它们没有被改写成 PASS。

## 1. 最终状态

| 应用 | 当前 Commit | 镜像 Digest | 部署 run | 访问 |
| --- | --- | --- | --- | --- |
| Playground | `80455f88bfa8` | `sha256:565d1960…` | `47063883768` | <https://playground.moonbyte.top:8443> |
| Admin | `32626c1d7279` | `sha256:ddfce534…` | `47062905746` | <https://admin.moonbyte.top:8443> |
| AI Workbench | `32626c1d7279` | `sha256:c6269ea1…` | `47062905746` | <https://ai.moonbyte.top:8443> |

三个应用均 `healthy`。Playground 顶栏显示
`0.2.0-rc.8 · 80455f8`，并在 `aria-label` 与 `data-deployment-id` 中携带完整
commit 和部署 run id。

版本端点：

```text
https://playground.moonbyte.top:8443/deploy/deployment-info.json
https://admin.moonbyte.top:8443/deploy/deployment-info.json
https://ai.moonbyte.top:8443/deploy/deployment-info.json
```

## 2. 已实际完成

- push 到 `main` 自动触发部署；PR 不部署。
- 范围分析按应用选择单元；锁文件、已发布配对、构建/部署工具变化选择全部。
- GitHub Actions 在 `linux/amd64` 构建镜像，以 Commit SHA 为 tag 推送到 TCR。
- 部署按 registry digest 固定，不跟随可变 tag。
- 部署只执行 `docker compose up -d --no-deps <single service>`，不重启无关应用。
- 部署前记录当前镜像 digest；新版本健康检查失败自动恢复上一 digest。
- 主程序健康、首页、健康端点、`/build-info.json`、`/deploy/deployment-info.json`
  和公网版本端点均参与验收。
- 工作流并发 + 主机 `flock` + runId 单调检查阻止旧提交覆盖新提交。
- Admin SQLite、Playground/AI 浏览器 storage 在部署边界前后保持一致。
- BYOK CSP 使用严格白名单：`connect-src 'self' https://gw.moonbyte.top:8443`。

## 3. 真实验证

| 验证 | 结果 | 证据 |
| --- | --- | --- |
| Playground 可见改动、push 自动部署 | PASS | run `47057915799`，3m38s |
| 浏览器确认最新 commit | PASS | 徽标 `0.2.0-rc.8 · 80455f8` |
| Admin 独立部署 | PASS | run `47060216897`，1m41s |
| AI 独立部署 | PASS | run `47060975295`，2m31s |
| 公共依赖更新触发三个应用 | PASS | run `47061933551`，4m39s |
| 隔离环境健康失败自动回滚 | PASS | run `47062921556`；`docs/acceptance/r27-demo-rollback.json` |
| 连续提交不倒退 | PASS | run `47063710977` → `47063883768`，最终 `80455f8` |
| Admin 数据保持 | PASS | `docs/acceptance/r27-admin-persistence.json` |
| AI 浏览器数据保持 | PASS | `docs/acceptance/r27-browser-persistence.json` |
| AI CSP 白名单 | PASS | 响应头 `connect-src 'self' https://gw.moonbyte.top:8443` |
| 单应用部署不重启无关应用 | PASS | 部署前后容器 `StartedAt` 对比 |

完整证据：`docs/acceptance/r27-demo-cd.json`。

## 4. 性能

| 场景 | 实测 |
| --- | --- |
| Playground 单应用（首次手动） | 3m18s |
| Playground push 自动 | 2m59s |
| Admin 独立 | 3m01s |
| AI 独立 | 2m31s |
| 三个应用 + 公共依赖 | 4m39s |
| 三个应用 + 部署引擎更新 | 4m15s |

目标 3–5 分钟，硬上限 10 分钟。单应用与三应用共享依赖场景均在目标内；并发
run 的 7m39s 包含排队等待，不是实际部署耗时。

## 5. 凭据与配置

GitHub Secrets：

- `TCR_USERNAME`
- `TCR_PASSWORD`
- `ZEUS_DEMO_SSH_KEY`
- `ZEUS_DEMO_KNOWN_HOSTS`

GitHub Variables：

- `ZEUS_DEMO_HOST=ubuntu@82.156.234.84`
- `ZEUS_DEMO_DEPLOY_ENABLED=true`

私钥未进入仓库、日志或构建产物。部署脚本由 Runner 通过 SSH 上传到带 Commit
SHA 的运行时目录，演示主机不再需要在部署时访问 GitHub。

## 6. 非目标（已移出 R27）

- 48 小时连续观察。
- A2 历史 Bundle 接管证明。
- 正式 Evidence Bundle。
- 完整灾难恢复资格。
- 与实际 Demo 主机无关的跨平台矩阵。
- J4 历史资产退役。

这些项目**不是 R27 的未完成项**，也不是 Demo 的阻断项。它们不再作为当前交付
要求，也不会自动成为后续必做项；进入 BETA/PRODUCTION 时是否需要，必须另行决策。
它们在 `docs/acceptance/r26-final-disposition.json` 中标记为
`OUT_OF_SCOPE_FOR_DEMO`，原始 R26 状态按实测结果保留。

## 7. 已知问题

- Playground 的迁移生成器 spec 仍引用源仓库的 `../../shared/utils`；Demo 验证
  只运行应用源码测试。该问题不修复、不伪装为通过。
- TCR 与 GitHub 到演示主机偶发网络超时。已加入 TCR 登录重试，并改为 SSH 上传
  运行时包；一次真实 GitHub 拉取失败记录在 R27 过程记录中。
- Admin 运行环境原先使用占位管理员邮箱；候选版本因此 fail closed。实际回滚恢复了
  旧容器，但当时的辅助函数把继承 stdio 的空返回值当成错误，状态误报为
  `FAILED_ROLLBACK_FAILED`。修正邮箱为数据库中的 `admin@moonbyte.top`、修复
  null 处理后，正式部署与隔离回滚均通过，数据库未变化。
- `80455f8` 的 AI Apps 工作流首次运行触发 R26 已记录的 P0 浏览器时序 flake；
  重跑失败 Job 后通过。

## 8. 最终判定

R27 的 DEMO DONE 条件已满足：push 自动部署、三个应用可访问、浏览器可确认最新
commit、无需人工 SSH、单应用隔离、数据保持、失败可发现并安全回滚。

R27 已完成；上节列出的生产治理项不属于 R27，不构成“欠账”。本项目当前不能据此
宣称 BETA/PRODUCTION 级结项。
