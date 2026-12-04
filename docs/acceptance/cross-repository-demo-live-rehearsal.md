# 跨仓库 Demo 真实联调记录

本文件记录 2026-12-03/04 的真实三仓联调结果，作为
`cross-repository-demo-implementation.json` 的补充证据。

## 已完成的真实验证

- Core `main` 运行时改动：`packages/core/runtime-dom/src/dom.ts`
- UI `main` Button 包改动：`packages/primitives/button/src/button.tsx`
- ecosystem 单应用可见改动：Playground 顶栏增加 `Demo` 标识
- Playground 单应用发布成功，Admin/AI 的 `deploymentTime` 保持不变
- docs-only push、重复 `units=auto`、过期候选均通过
- 本文件自身就是一次 docs-only push，用于验证它不会覆盖等待中的部署

## 联合候选与范围传播

- 运行：`47180634254`
- Core：`4645cd00d5041a6c1bb4f66abc8c87dfefb8976a`
- UI：`dd9d1646cf3caf3d953fe20370038e4206d35906`
- Scope：Playground 只命中 Core 运行时；Admin 命中 Core + UI Button；
  AI 只命中 Core。Playground 的 `uiCommit` 保持 `null`。
- 三个单元均以候选身份部署并健康。

## 漏通知与并发

- 推送 Core `4645cd00` 前手动禁用了 Core `Notify Demo`；该提交没有产生
  Notify run。
- 随后用 `workflow_dispatch units=auto` 补跑，运行 `47180634254`
  解析到最新三仓并完成三单元交付。
- 旧 run `47183840401` 构建完成后，更新的相关提交 `194edbc5` 已存在；
  recheck 将 Playground 标记为 stale，`deployUnits` 为空，未覆盖公网。
  新 run `47184273044` 随后部署了 `194edbc5`。

## 回滚演练

- 运行 `47188231491` 故意让 Playground 首页返回 500。
- 主机返回 `status: rolled_back`，失败提交
  `154313001b0edc927c90982ac1e645758cd659f1` 被记录，恢复到上一成功
  `7b10167020b0857601daea6a3deffbf8486add9a`，首页恢复 HTTP 200。
- 随后运行 `47190186437` 恢复正确配置并成功部署
  `177b37130cbf4b1cdbebebe099f796dc5a2952cc`，状态 `healthy`。

## 2026-12-04 收尾复核

GitHub 上 Core 和 UI 的通知工作流均为 active，各有成功运行。ecosystem 已启用自动部署，来源为 `candidate`。 [Core 通知](https://github.com/baicie/zeus/actions/runs/47113097070) · [UI 通知](https://github.com/baicie/zeus-ui/actions/runs/47180355800)

三个公网首页均返回 HTTP 200。逐站比对两个版本端点，应用提交与候选 ID 一致，部署状态均为 `success`。三站使用 Core `4645cd00`，Admin 和 AI 使用 UI `dd9d1646`。

| 应用 | ecosystem 提交 | TCR digest 前 12 位 | 部署记录 |
| --- | --- | --- | --- |
| Playground | `177b3713` | `fd547d082ed8` | [部署运行](https://github.com/baicie/zeus-ecosystem/actions/runs/47190186437) |
| Admin | `2198eb68` | `081d6a4ed5dc` | [部署运行](https://github.com/baicie/zeus-ecosystem/actions/runs/47180634254) |
| AI Workbench | `2198eb68` | `7bc76688b830` | [部署运行](https://github.com/baicie/zeus-ecosystem/actions/runs/47180634254) |

## 补充验证

- Admin 数据库与 AI 浏览器数据在真实失败候选后的比对。
- 直接观测到 GitHub `schedule` 事件；`units=auto` 补跑入口已经真实验证。
