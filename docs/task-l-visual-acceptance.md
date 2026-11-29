# Task L — 三个 GUI 产品的视觉验收

最后更新：2026-11-29。每一条来自一次真实运行，且每条都说清"证明了什么"。

## 结论

| 产品 | 结构/交互 | 像素 | 判定 |
| --- | --- | --- | --- |
| Admin | 8/8 场景地标与文本一致 | **0/8**（参考镜像语言不同） | 结构 PASS，像素不可比 |
| AI Workbench | 48/48 断言（chromium + webkit） | 截图已存，**未与基线比对** | 交互 PASS，视觉无判定 |
| Playground | 6/6 场景文本与地标一致 | 6/6 记录但判 MATCH 依据是文本 | PASS |

「结构 PASS」不等于「视觉 PASS」。下面逐条说明差在哪。

## Admin — 8/8 结构，0/8 像素

```
STRUCTURE_MATCHES_TRANSLATED  audit — 6 landmark(s) in the same order,
                              22/57 string(s) shared — different interface
                              language, not a different layout
          screenshot: NOT_RUN — the two builds render different interface
                      languages; a pixel comparison across a translation
                      measures the translation, not the layout
8/8 scenarios match the reference
screenshot dimension: 1/8 scenarios compared pixels (the rest were not comparable)
```

参考物是已发布的 `ghcr.io/baicie/zeus-admin@sha256:faf238d3…`。那个构建**忽略**
`navigator.languages`、`accept-language` 与 per-account 的 `localStorage` 键，
永远渲染 `lang="zh-CN"`。本地构建渲染英文，于是每个场景都判为「翻译不同、布局相同」。

门禁拒绝跨语言比像素，把 `NOT_RUN` 与原因一起写进报告。这是正确的：跨语言像素
差异是一个没人能据此行动的数值。**但这意味着 Admin 的像素维度本轮没有被验证**——
参考物本身不具备可比性，要修只能重新发布一个尊重语言设置的 Admin 镜像。

## AI Workbench — 48/48 交互通过，视觉无判定

```
chromium interactive  total 16  failed 0
chromium replay       total  8  failed 0
webkit   interactive  total 16  failed 0
webkit   replay       total  8  failed 0
firefox  interactive  total  0  ERROR
firefox  replay       total  0  ERROR
```

Firefox 的零执行是环境阻塞，不是产品缺陷：

```
browser.newContext: Protocol error (Browser.setDownloadOptions):
  ERROR: failed to call method 'Browser.setDownloadOptions' ...
```

这是 Playwright 与这台机器上 Firefox 构建的协议不匹配。Chromium 与 WebKit 跑了
完整的 48 条断言并全部通过。

**视觉维度的真实缺口**：P0 门禁每个状态都截图（`chromium-01-agent-empty.png` 等），
但**从不与任何基线比对**。截图存在不等于视觉被验证——它可以每天都不一样而门禁
全绿。要补这一项需要一个视觉基线文件与一个比对步骤，本轮没有做。

## Playground — 6/6，但读的时候要知道依据

```
MATCH  native-editor-light-en: text same, landmarks same, pixels differ
…
all 6 scenario(s) match the baseline.
```

判定字段是 `verdict: "MATCH"`，依据是**文本与地标相同**；像素差异被单独列出供人
复查。代码注释写明了原因：同一份源码在不同机器上渲染出的像素本就不同，让哈希
决定会让一个未改动的构建报 6/6「全变了」——一个没人能行动的告警。

所以这里的「PASS」是「文本与地标一致」，不是「像素一致」。两者都写在报告里。

## 未覆盖

- Admin 的像素比对（参考物语言不匹配，需重新发布参考镜像）。
- AI Workbench 的视觉基线（P0 只截图，不比对）。
- Firefox（协议错误，零执行）。
- 三者的暗色主题单独场景：只有 Playground 与 Admin 覆盖，Workbench 依赖 P0 的
  状态截图，没有独立的主题场景。
