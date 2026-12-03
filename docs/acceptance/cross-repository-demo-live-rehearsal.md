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

## 待完成

- 等待本次 Core + UI 联合候选完成三单元部署
- 记录漏通知补跑、旧 run 重排和真实回滚演练结果
