# Playground 跨版本验收 — 浏览器存储、镜像回滚、编译器回滚

最后更新：2026-11-29。结论只以本文件末尾那次真实运行为准。

## 为什么单独做这一项

`cross-version-rehearsal.mjs --unit playground` 检查的是服务端数据库：起容器、
挂卷、通过 API 写行、备份 SQLite、换镜像、读回。Playground 没有这些东西。
它的持久化是 **browser-storage** —— 项目在 `indexedDB`，设置在 `localStorage`，
两者都按 **host origin** 键控。用那个 harness 跑这个产品，检查的是一个不存在
的数据库，并且对它从未触碰的部分报告成功。

## 三个独立结论

指令要求三项分别回答，合并成一个 PASSED 会掩盖缺哪一项：

| 结论 | 本轮 | 步数 |
| --- | --- | --- |
| `IMAGE_ROLLBACK` | PASS | 3 个镜像阶段 |
| `STORAGE_ROLLBACK` | PASS | 20 条断言 |
| `COMPILER_ROLLBACK` | PASS | 7 条断言 |

一个运行可以在存储问题上通过而在编译器问题上失败，这正是对旧镜像使用宽松
引擎标志会产生的形状。

## 被测的两个版本

| 阶段 | 镜像 | revision | 烘焙的 sandbox URL |
| --- | --- | --- | --- |
| baseline | `zeus-playground:r20f` | `43b10523fec8` | `http://localhost:8081/sandbox.html` |
| candidate | `zeus-playground:d-compose` | `084c22d54061` | `http://127.0.0.1:8081/sandbox.html` |
| rollback | `zeus-playground:r20f` | `43b10523fec8` | 同上 |

两者是真实的跨版本：`r20f` 依赖 Core `0.2.0-rc.5` / UI `0.1.0-beta.35`，
candidate 依赖 Core `0.2.0-rc.8` / UI `0.2.0-rc.8`。同样的两个 revision 也在
`infra/contracts/published-pair.json` 的提交历史上出现过。

**两者烘焙了不同的 sandbox origin。** `localhost` 与 `127.0.0.1` 对浏览器是
不同 origin。检查分别读取每个镜像烧进 bundle 的 `VITE_ZEUS_SANDBOX_URL` 并通过
`ZEUS_SANDBOX_ORIGIN` 让 `frame-src` 与之对齐，同时把 loopback 在 IPv4/IPv6
上各发布一次 —— 而不是假装一个运行时开关能统一它们。把这一点掩盖过去，正是
"页面能开、能编译、预览被静默拦截"这个既有缺陷的成因。

## 四个阶段

1. **baseline** — 用产品自己的按钮新建文件，用真实键盘输入改写 `src/counter.tsx`，
   在设置面板里选主题与语言，走产品的 `saveNow()` 保存，编译。
2. **candidate** — 同 origin、同 profile：读回项目、编译、在沙箱里执行；
   然后自己编辑、自己新建、自己保存。
3. **rollback** — 回到 baseline 镜像，读 candidate 写下的内容。
4. **isolation（负对照）** — 换一个 origin，同 profile：必须看到内置项目而不是
   用户的；再换一个产品，同 origin：必须看不到另一个产品的文件。

第 4 阶段存在的理由：只有前三个阶段时，"数据被持久化了" 与 "数据本来就不按
origin 隔离" 会产出同一份绿色结果，而后者意味着一个部署能读到另一个部署用户的
项目。

## 关键断言为什么这样写

- **内容是 sha256，不是路径。** 旧版本比较两边的 `paths.join()`：保留所有路径
  但清空每个文件的版本会通过，重命名所有文件但保留内容的版本会失败。逐文件字节
  哈希两种意外都满足不了。
- **编辑落在 `src/counter.tsx`，不是新建的文件。** 新文件不被入口 import，
  不进编译图；编辑它只能证明持久化，证明不了执行。`counter.tsx` 在依赖图里，
  所以 marker 文本会出现在渲染出的沙箱里，"继承的项目还能跑" 就成了对用户自己
  那次编辑的陈述。
- **`savedAt` 必须等于 candidate 写下的那个。** 时间戳由产品写入，回滚侧报出
  candidate 的时间，是"读到的是 candidate 的行，而不是一份内容恰好相等的旧副本"
  的直接证据。
- **读存储是唯一直接读 `indexedDB`/`localStorage` 的地方。** 所有写入都走产品
  自己的 UI 与 `saveWorkspace`；如果读也走产品，断言的只是"产品与自己一致"。

## 本轮修掉的两个测试缺陷

1. `Meta+A` 后紧跟 `Control+A`。macOS 上第二个不是空操作：CodeMirror 把它当成
   另一个命令，切换了行注释，"替换"后的文件变成 `/*  */AAA…`，于是断言在一个人
   已经照做的产品上报错。改为按平台只按一次。
2. `evaluate` 回调里的局部箭头函数被 esbuild 注入 `__name(...)` 包装，页面抛
   `ReferenceError: __name is not defined`，任意断言都没读到。改为在循环内内联
   摘要计算，不产生函数值绑定。

## 负对照：结论不是"全绿"造成的

- **同一镜像跑两次 → 拒绝执行**，退出码 1，并打印 `refusing to rehearse one
  image against itself`。
- **New Headless（`ZEUS_PLAYGROUND_CHANNEL=chromium`）→ `COMPILER_ROLLBACK` FAIL。**
  失败点与 `infra/contracts/browser-compatibility.json` 的 BCI-001 一致：沙箱
  读回空字符串。`IMAGE_ROLLBACK`、`STORAGE_ROLLBACK` 仍为 PASS。这条失败被保留
  原样，没有因为换浏览器模式被改写成 PASS —— 产品门禁走 Headless Shell，安全
  门禁保留 New Headless。

## 复现

```bash
PLAYGROUND_BASELINE_IMAGE=zeus-playground:r20f \
PLAYGROUND_CANDIDATE_IMAGE=zeus-playground:d-compose \
  pnpm --filter @zeus-ecosystem/playground check:upgrade
```

产物：`apps/playground/temp/playground-upgrade/report.json`，schema
`zeus.playground-upgrade-rehearsal/v2`，含每个阶段的 revision、烘焙 sandbox URL、
编译结果、预览文本与前缀、逐条断言与三项 gate。

## 未被这一项覆盖

- 只覆盖 Chromium。Firefox / WebKit 的 Playground 存储升级未跑。
- 只在 macOS + Docker Desktop 上跑过；CI 里的固定端口与 IPv6 loopback 发布未验证。
- 没有覆盖存储 schema 迁移：`persistence.ts`、`model.ts`、`main.tsx` 在两个
  revision 之间逐字节相同，所以本轮证明的是"同一 schema 跨版本存活"，不是
  "旧 schema 被升级"。要覆盖后者需要一个真正改过 schema 的历史镜像。
