# Task F — 最终视觉审查

最后更新：2026-11-29。审查页：`temp/visual-review/index.html`（`pnpm visual:review`）。

## 现在的状态

```
visual review: INCOMPLETE
  Admin: 8 scenario(s), 1 needing review, baseline unknown
  AI Workbench: no evidence
  Playground: 6 scenario(s), 0 needing review, baseline CANDIDATE

STRUCTURAL_MATCH: no
PIXEL_COMPARED:   no
PIXEL_MATCH:      no
DESIGN_APPROVED:  no
```

页面自己说明了最后一条：`no scenario compared pixels; MATCH here is structural only`。

## 每个产品实际证明了什么

### Admin — 8/8 结构一致，7 个因语言不同未比像素

参考物是 `ghcr.io/baicie/zeus-admin@sha256:faf238d3…`。那个构建忽略
`navigator.languages`、`accept-language` 和 per-account 的 `localStorage` 键，
永远渲染 `lang="zh-CN"`。本地候选渲染英文，所以每个场景都判
`STRUCTURE_MATCHES_TRANSLATED`：地标顺序一致、文本部分共享、像素不可比。

门禁拒绝跨语言比像素，把 `NOT_RUN` 与原因写进报告。这是对的：跨语言像素差异
是一个没人能据此行动的数字。**代价是 Admin 的像素维度本轮没有被验证。**

**一个真实的视觉变化**：

```
roles | REGRESSION | kind: CANDIDATE_ADDED
  the candidate has landmarks the reference does not: table, form
  — added content, nothing lost
```

候选的 `roles` 页面比参考多了 `table` 与 `form` 两个地标。这需要人判断：是这个
版本有意新增，还是渲染错误。它是**唯一**一个真正待审项。

### AI Workbench — 无证据

`apps/ai-workbench/temp/ai-workbench-visual/report.json` 不存在。P0 门禁每轮截
33 张图，但**从不与任何基线比对**。

`visual-baselines/reference.json` 存在，但：

- `reference.kind: "rebuilt-from-source"` —— 不是从已发布镜像来的
- `approvalStatus: "CANDIDATE"`，note 明写「没人把迁移后的 workbench 和它比过」
- `scenarios: 0` —— 没有场景清单

按任务 F1，这属于「确实不存在可用历史基线」，可以建立当前候选的新基线，但必须
标明它不是历史迁移等价证据。**本轮没有建立**：建立基线需要一份场景定义与一次
截图采集，而 `scenarios` 是空的，说明这个文件只是占位。

### Playground — 6/6 结构一致

判定字段是 `verdict: "MATCH"`，依据是文本与地标相同；像素差异单独列出供人复查。
代码注释写明了原因：同一份源码在不同机器上渲染的像素本就不同。

## F2 — 候选级审批

`scripts/release/design-approval.mjs`：

```json
{
  "schema": "zeus.design-approval/v1",
  "candidateId": "sha256:…",
  "visualReportSha256": "sha256:…",
  "approvedBy": "…",
  "approvedAt": "…",
  "decisionReference": "…",
  "products": [
    { "productId": "admin", "decision": "APPROVED", "acceptedDifferences": [] }
  ]
}
```

`approvalApplies` 检查两件事，分开报告：

- 候选变了（树动了）
- 报告摘要变了（同一棵树但截图不同——视口、字体、浏览器变了）

任何一条变，旧审批不再生效。**没有代码路径能自己产生 `APPROVED`**：`visual-review.mjs`
生成页面，这份记录由读页面的人写。

聚合器现在读它，替换了原来只读 Admin 基线 `approvalStatus` 字符串的逻辑——
那个字段让 Admin 的一个字符串决定了三个产品的判定。

## 修复的三个读取器缺陷

| 缺陷 | 效果 |
| --- | --- |
| Admin 报告用 `kind`，读取器读 `status` | 8 个场景全部 `REVIEW_REQUIRED` |
| `screenshot.verdict: NOT_RUN`（未比像素）被当成"有问题" | 8 个场景进待审队列 |
| design-review 只读 Admin 基线的字符串 | 一个产品的字段决定三个产品 |

前两个修掉后，Admin 的待审项从 8 降到 1，而那 1 个是真实的视觉变化。

## 需要人做的

打开 `temp/visual-review/index.html`，看完 1 个 Admin 变化和 6 个 Playground 场景，
然后写 `temp/visual-review/approval.json`。模板：

```json
{
  "schema": "zeus.design-approval/v1",
  "candidateId": "<从 release-candidate.json 的 candidateId 抄>",
  "visualReportSha256": "<同上，页面显示的那个>",
  "approvedBy": "<你的名字>",
  "approvedAt": "<ISO 时间>",
  "decisionReference": "<这次决定记在哪>",
  "products": [
    { "productId": "admin", "decision": "APPROVED", "acceptedDifferences": ["roles: table 与 form 是有意新增"] },
    { "productId": "ai-workbench", "decision": "APPROVED", "acceptedDifferences": [] },
    { "productId": "playground", "decision": "APPROVED", "acceptedDifferences": [] }
  ]
}
```

三个产品都必须有决定。少一个会让那份记录读起来像完整审批，而第三个产品的视觉
输出没人看过——`validateApproval` 会拒绝。

## 本轮没有做

- 没有生成任何审批记录。研发 Agent 不得自行批准视觉差异。
- 没有为 Workbench 建立新基线（`scenarios` 为空，建立基线需要先写场景定义）。
- 没有重新发布 Admin 参考镜像以修复语言不匹配——那属于发布授权。
