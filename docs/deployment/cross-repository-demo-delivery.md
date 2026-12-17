# Zeus 跨仓库 Demo 全自动交付设计

2026-12-04 · 跨仓库 Demo 自动交付已上线。Playground、Admin 和 AI Workbench 均已通过公网版本回读。 [真实联调与收尾记录](../acceptance/cross-repository-demo-live-rehearsal.md) · [Demo 运行手册](demo-continuous-delivery.md)

## 双端自动部署（2026-12-16）

三仓的 `main` 变化由 [Demo deploy](../../.github/workflows/demo-deploy.yml) 统一接收。
Core 和 UI 的 `demo-notify.yml` 只负责通知。GitHub Actions 中停用 Core 的
`playground-image.yml`、`playground-pages.yml` 和 UI 的 `ai-workbench-image.yml`，
避免旧工作流改写正在服务的应用。文档站和常规 CI 独立运行。

保持 `ZEUS_DEMO_DEPLOY_ENABLED=true`、`ZEUS_DEMO_SOURCE=candidate`。每次运行解析三仓
最新提交，共用同一批候选包。每个临时 pnpm 工作区只解析对应应用，AI 额外包含
录制需要的 Host。保留严格 peer 校验。仓库中的正式依赖和锁文件保持原样。

- 服务器沿用影响分析，只切换受影响的容器。运行镜像与成功记录不符时阻断该单元，
  核对当前镜像的来源、摘要和回滚目标后再接管。部署时再次发现冲突会使任务失败。
- [Pages 子工作流](../../.github/workflows/demos-pages.yml) 读取三个公开的
  `build-info.json`。任一过期或缺失时，重新生成整站，核对三仓分支后用
  `DEMOS_PAGES_TOKEN` 向 `baicie/zeus-demos` 的 `main` 正常推送一次。
  Pages 需从该分支根目录发布。工作流等待公网版本、入口 HTML 和演示资源摘要通过。
- [静态站](https://baicie.github.io/zeus-demos/) 提供 Playground 同源沙盒、AI 录制回放
  和 Admin 只读数据。服务器提供独立沙盒、AI 自带密钥模式和 Admin API。
  Playground 不消费 UI，其 `uiCommit` 为 `null`。
- 自动通知、定时检查和手动 `units=auto` 均会核对两端。单独补发 Pages 无需重启容器。
  `published` 只用于服务器回退，期间暂停候选版 Pages 发布。

## 实施状态

| 顺序 | 实现 | 当前状态 |
| --- | --- | --- |
| 1 | Core/UI 候选器、候选清单、临时 overrides/lockfile、依赖来源验证 | 已实现；Admin/AI 联合 UI 闭包 31 包构建成功，三单元本地 `linux/amd64` 镜像均健康启动，Playground WASM 契约 PASS |
| 2 | 三仓快照、主机基线、累计范围、候选镜像身份、host expected/lastSuccessful、post-build recheck | 已实现；Node 单测、`actionlint` 与隔离回滚演练通过 |
| 3 | Core/UI 通知与三仓交付 | 两个上游各有成功的通知运行。漏通知演练中的 Core 提交由手动补跑交付，三单元选取符合预期。 |
| 4 | 重复事件、漏通知、docs-only、过期候选和回滚 | 重复事件、手动补跑、旧候选跳过和 Playground 自动回滚均已验证。定时事件与真实失败后的 Admin/AI 数据对比列入补充记录。 |

实现落点：

- Core：`scripts/check/prepare-demo-candidates.ts`、`.github/workflows/demo-notify.yml`
- UI：`scripts/commands/prepare-demo-candidates.ts`、`.github/workflows/demo-notify.yml`
- ecosystem：`.github/workflows/demo-deploy.yml`、`scripts/deployment/demo-{snapshot,baseline,source-scope,install,candidate}.mjs`、`scripts/release/demo-candidate-build.mjs`

候选模式已启用，TCR 镜像、主机部署和公开版本均有真实运行记录。 [实现验收数据](../acceptance/cross-repository-demo-implementation.json) · [三单元部署](https://github.com/baicie/zeus-ecosystem/actions/runs/47180634254)

## 1. 开发者流程

开发者在 Core、UI 或 ecosystem 的 `main` 提交或合并代码后，共享 Demo 自动获取三仓最新源码，执行受影响应用的检查、镜像构建、TCR 发布、部署和版本回读。日常操作到合并代码为止，候选包和临时 lockfile 由 CI 生成。PR 继续运行现有检查。正式 npm 包、配对记录、历史 fixture 和生产镜像继续使用各自现行发布入口。

## 2. 改造前的发布包链路

~~~mermaid
flowchart LR
    C[Core main] --> CC[Core CI]
    U[UI main] --> UC[UI CI]
    C --> CT[Core 发布 tag]
    CT --> CP[Core npm 包]
    U --> UP[UI 配对发布]
    CP --> UP
    UP --> P[人工更新 ecosystem 精确依赖和 lockfile]
    P --> E[ecosystem main]
    E --> D[现有 Demo 工作流]
~~~

| 核查项 | 仓库现状 |
| --- | --- |
| Core | `ci.yml` 检查 `main` 和 PR。候选任务打包 Core 固定组及 Vite 插件，上传候选报告。正式 `release.yml` 由版本 tag 触发。Canary 下游通知用于 UI 兼容检查。 |
| UI | `ci.yml` 用已发布 Core 精确版本执行检查。Core CI 的 UI 候选任务只构建 `button` 样板。正式发布工作流校验 Core/UI 配对并上传 npm。 |
| ecosystem | 应用和 fixture 固定 npm 版本，版本采用由 manifest、lockfile 和配对记录一起更新。已发布的 `rc` 和 `latest` 指针变化本身不会更新安装结果。 |
| Demo | `main` push 触发现有工作流，按本次 push 的差异选单元，构建 Linux AMD64 镜像并推送 TCR，按 digest 在主机部署。GitHub 替换等待中的 run 时，后续 docs-only push 可能漏掉此前尚未部署的应用变更。 |

[Core CI](https://github.com/baicie/zeus/blob/836171b8cd1e11d6c418353d25fbe1ba1a3761ed/.github/workflows/ci.yml) · [Core 发布](https://github.com/baicie/zeus/blob/836171b8cd1e11d6c418353d25fbe1ba1a3761ed/.github/workflows/release.yml) · [UI CI](https://github.com/baicie/zeus-ui/blob/b84eca3eadf53f7272b13004988e7307256a9e02/.github/workflows/ci.yml) · [UI 发布](https://github.com/baicie/zeus-ui/blob/b84eca3eadf53f7272b13004988e7307256a9e02/.github/workflows/publish.yml) · [ecosystem rc.8 采用提交](https://github.com/baicie/zeus-ecosystem/commit/4823494554af7e62ee54f1ade5918c6b41735a87) · [Demo 工作流](../../.github/workflows/demo-deploy.yml)

2026-12-03 的只读核查以 Core `836171b8`、UI `b84eca3`、ecosystem `1874c4a` 为源码基线。三个 Demo 版本端点均返回 HTTP 200，并报告 Core `0.2.0-rc.8 / c508b035`、UI `0.2.0-rc.8 / 56ae1649` 和同一份已提交 lockfile 摘要。该结果记录了切换候选模式前的发布包基线。 [Playground](https://playground.moonbyte.top:8443/build-info.json) · [Admin](https://admin.moonbyte.top:8443/build-info.json) · [AI Workbench](https://ai.moonbyte.top:8443/build-info.json) · [当前配对记录](../../infra/contracts/published-pair.json)

## 3. 自动触发与编排

~~~mermaid
flowchart LR
    C[Core main push] --> N[轻量通知]
    U[UI main push] --> N
    N --> R[ecosystem 解析三仓 main SHA]
    E[ecosystem main push] --> R
    F[定时补跑或手动触发] --> R
    R --> S[按单元最后成功版本选范围]
    S --> A[构建 Core 候选包]
    A --> B[用同批 Core 构建 UI 候选包]
    A --> V[锁定候选依赖并检查应用]
    B --> V
    V --> T[构建镜像并推送 TCR]
    T --> D[核对目标后按 digest 部署]
    D --> H[健康检查与公开版本回读]
~~~

1. 在 `baicie/zeus` 和 `baicie/zeus-ui` 各新增一个只监听 `main` push 的轻量通知工作流。它调用 `baicie/zeus-ecosystem` 的 `demo-deploy.yml`，固定 `ref=main` 和 `units=auto`。可选 `source_repo`、`source_sha` 用于摘要和排查，接收端只接受固定仓库名和完整 SHA，构建输入始终由接收端重新解析。通知 job 无需 checkout。暂时性请求失败做有限重试。 [GitHub workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
2. ecosystem 继续接受本仓 `main` push，所有候选入口共用现有 Demo 工作流、同一并发组和自动部署开关。在发布包模式下，自动的上游通知和候选补跑直接结束，ecosystem 继续走当前部署入口。补跑采用非整点的 15 分钟周期，例如 `7,22,37,52 * * * *`，仅检查是否存在未交付变更。维护者可在 `main` 手动运行 `units=auto` 或指定单元。首次启用可用 `units=all` 完成状态迁移。GitHub 定时事件可延迟，长时间无活动的公开仓库可能暂停定时任务。 [GitHub 定时事件](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
3. Scope 作业启动后解析三个固定仓库的 `refs/heads/main`，输出完整 SHA。后续源码 checkout、候选构建、镜像元数据和主机脚本上传使用 scope 输出的固定快照。所有入口都先核对目标仓库及 `main`，拒绝外部分支、PR 或任意仓库输入。若目标 ecosystem 快照的部署工作流文件与本次运行加载的版本不同，将本次运行标记为过期，由新版本工作流接续。上游仓库各自照常运行 CI。Demo 在固定快照上执行聚焦检查，同一次运行验证 Core、UI 与应用的实际组合，避免把通知投递或上游单仓 CI 成功当作组合通过。 [当前触发与 checkout](../../.github/workflows/demo-deploy.yml)

维护者补跑命令与通知使用同一入口。

~~~bash
gh workflow run demo-deploy.yml --repo baicie/zeus-ecosystem --ref main -f units=auto
~~~

### 一次性配置

| 位置 | 配置 | 用途 |
| --- | --- | --- |
| GitHub App | 只安装在 `baicie/zeus-ecosystem`，仓库权限 `Actions: write` | 为两个上游签发短期 installation token，调用固定 Demo workflow。该权限按仓库授予，固定入口由发送端代码与接收端检查约束。 |
| Core、UI | Variable `ZEUS_DEMO_DISPATCH_APP_ID`、Secret `ZEUS_DEMO_DISPATCH_APP_PRIVATE_KEY` | 仅在 `main` 的通知 job 中签发和使用令牌。 |
| ecosystem | Variable `ZEUS_DEMO_SOURCE` | 默认 `published`，隔离验证通过后设为 `candidate`。自动入口以此为准。 |
| ecosystem | 现有 `ZEUS_DEMO_DEPLOY_ENABLED`、`ZEUS_DEMO_HOST`、`TCR_USERNAME`、`TCR_PASSWORD`、`ZEUS_DEMO_SSH_KEY`、`ZEUS_DEMO_KNOWN_HOSTS` | 沿用 R27 授权。验证现有 TCR 凭据能写入 Demo 三个镜像仓库，主机能按 digest 拉取。 |

读取三个公开仓库使用只读访问。候选准备、测试及 Docker 构建均在无写入凭据的步骤执行。镜像构建和本地检查通过后再登录 TCR，发布步骤只使用 TCR 凭据。读取主机基线、[同步官方基础层](demo-continuous-delivery.md#10-性能目标)及部署的独立 job 使用现有 SSH 凭据。GitHub App 及自动部署开关在启用时配置一次。 [GitHub App 安装令牌](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [现有 Demo 凭据](demo-continuous-delivery.md#4-凭据)

## 4. 单元选择与候选构建

### 4.1 影响范围

每个单元从主机保存的最后成功快照比较到本次目标。Scope 优先读取公开的版本与部署信息，用当前 digest、候选身份和健康状态确认该单元的基线。首次接入旧镜像可从旧端点验证健康和 digest 后初始化各单元基线。读回失败时先重试，再由单独的 SSH 步骤执行固定的只读状态查询，拿到候选 ID 和 digest 后交给 Scope。已有服务状态仍无法核实时，该单元报告失败并保留当前容器。首次初始化选中相应单元，以现有镜像的成功 digest 校验主机基线。 [现有范围脚本](../../scripts/deployment/demo-scope.mjs) · [现有主机状态脚本](../../scripts/deployment/demo-deploy.mjs)

| 来源 | 选择规则 |
| --- | --- |
| ecosystem | 复用 `demo-scope.mjs`。单应用目录或该单元 compose 选中本单元，根锁文件和共享构建输入选中其消费者。 |
| Core | 首版把可能改变 Core 运行时、编译器、打包产物或共同构建输入的改动传播到三个应用。纯文档等确定与构建无关的路径跳过。新增或未知构建输入按共享输入处理。 |
| UI | 从 Admin、AI 的依赖声明解析 `@zeus-web/*` 闭包。比较旧、新两侧图，对包源码、manifest 新增、删除或移动取两侧消费者并集。根 lockfile、共用构建脚本等触发所有 UI 消费者。当前 Playground 没有 UI 包依赖。 |
| 多次 push | 对每个单元始终使用其最后成功的 SHA 做累计比较。相同输入跳过构建和主机更新。独立示例、旧 AI Host 和历史 fixture 继续由现有范围分类器判定。 |

记录被选中的原因和比较起点。上游 SHA 在未受影响应用的端点中保持构建时的值，例如完成候选模式接入后，Playground 的 `ui` 为 `null`，单纯的 UI 更新跳过其构建和部署。 [Playground 依赖](../../apps/playground/package.json) · [Admin 依赖](../../apps/admin/package.json) · [AI 依赖](../../apps/ai-workbench/package.json)

### 4.2 Core 与 UI 候选包

| 准备阶段 | 实现方式与实际消费检查 |
| --- | --- |
| Core | 使用仓库声明的 Node、pnpm 与 Rust 工具链，复用现有构建、类型及打包校验函数，生成 Demo 消费的固定组 tarball 和独立版本线 tarball。候选范围覆盖 Vite 插件、Playground 的 WASM 与 Admin 检查所需的 DevTools Consumer。Native 只要求 Demo 使用的 `x86_64-unknown-linux-gnu` 制品。在 Bookworm 兼容环境构建，并在应用 Docker 构建基镜像里加载 `.node` 执行编译。WASM 使用现有 prepack 构建，检查 tarball 内实际有 `zeus-compiler.wasm`。 |
| UI | 从干净 checkout 构建实际选中应用消费的包及工作区传递闭包。复用 `scripts/commands/build.ts` 的拓扑构建和 `pnpm pack`。UI 构建用与 ecosystem 相同的 Core tarball。临时 manifest 将受管依赖对齐到对应候选的版本，按 UI 当前 peer 规则重算基线 peer，对其余 peer 约束，在写入 overrides 前核对候选版本是否满足原始范围，避免覆盖掩盖冲突。应用兼容性由实际构建和测试验证。 |
| 打包输出 | 按包名记录源码仓库、完整 SHA、包版本、tarball 路径和 SHA-256。包版本沿用候选源码 manifest，制品身份由 SHA 和内容摘要决定。打包和安装都校验实际产物，覆盖 Vite 插件下的传递 Native、UI 生成代码的 Core runtime，以及同一应用的运行时单实例。 |

当前 UI 根依赖和 `button` peer 锁定 Core `rc.8`，审查时 Core 源码已是 `rc.9`。候选对齐只作用于临时目录。UI 的正式基线和 overrides 检查继续在原始 checkout 执行。 [Core 候选打包](https://github.com/baicie/zeus/blob/836171b8cd1e11d6c418353d25fbe1ba1a3761ed/scripts/check/prepare-create-zeus-candidate.ts) · [UI 构建](https://github.com/baicie/zeus-ui/blob/b84eca3eadf53f7272b13004988e7307256a9e02/scripts/commands/build.ts) · [UI peer 基线检查](https://github.com/baicie/zeus-ui/blob/b84eca3eadf53f7272b13004988e7307256a9e02/scripts/checks/contract/check-zeus-baseline.ts) · [Vite 插件当前锁定](../../pnpm-lock.yaml)

### 4.3 临时安装与缓存

- 每次运行生成只读候选清单和临时构建目录。UI 及各被选单元的 pnpm 安装根合并已有 overrides，把实际消费的受管包和传递依赖指向工作区相对 `file:./.demo-candidates/…` tarball。pnpm 固定 `10.33.4`。在根 `pnpm-workspace.yaml` 写入候选覆盖项，保留已有条目。以实际 lockfile 与安装树检查依赖来源。受管依赖解析回 registry、缺包或摘要不符时停止对应单元。第三方依赖继续使用现有锁文件与 registry。 [UI overrides](https://github.com/baicie/zeus-ui/blob/b84eca3eadf53f7272b13004988e7307256a9e02/pnpm-workspace.yaml) · [pnpm 10 配置](https://pnpm.io/10.x/settings#overrides)
- 以提交的 lockfile 增量生成临时 lockfile。聚焦检查与 Docker 消费同一份安装输入、清单和 tarball。现有 `.dockerignore` 会排除 `temp`，所以制品放入临时上下文根的 `.demo-candidates/`，并由 Demo 专用构建入口在冻结安装前显式复制。构建阶段保留应用需要的 workspace importer，运行镜像只装入构建输出和运行依赖。原有发布包镜像继续使用原始安装入口。 [现有 Docker 上下文](../../.dockerignore) · [现有安装层](../../apps/playground/Dockerfile)
- Core 制品缓存按 Core SHA、打包范围、工具链和目标架构命中。UI 制品键还包含 UI SHA、Core 制品清单摘要与 UI 闭包。只精确匹配时复用已打包产物，复用前核对内容摘要。pnpm store、Cargo 中间产物和 Docker 层可缓存。构建键和安装层输入均涵盖 lockfile 与 tarball 字节，即使包版本字符串相同，内容变化也会刷新实际安装。临时 lockfile 和打包清单随本次 run 传给后续 job。ecosystem 单应用更新优先复用相同上游输入的候选包。

候选目录中的安装命令如下。聚焦检查复用现有 Demo workflow 中每个应用的命令。Core 的 `pnpm check` 与 `pnpm check:structure` 在 Core checkout 分别执行，候选组合另外验证 Native 与 WASM 实际加载。 [现有应用检查](../../.github/workflows/demo-deploy.yml) · [Core 仓库约束](https://github.com/baicie/zeus/blob/836171b8cd1e11d6c418353d25fbe1ba1a3761ed/AGENTS.md)

~~~bash
pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts --strict-peer-dependencies
pnpm install --frozen-lockfile --force --strict-peer-dependencies
~~~

冻结安装前的 `--force` 只作用于一次性的候选 work：pnpm 在已有 lockfile 的
optional `file:` native 依赖上可能留下直接指向 tarball 的错误链接，
`--force` 会按临时 lockfile 重建正确布局。UI work 同时剔除 docs/lint/release
专用 root devDependencies，并把冻结安装过滤到构建工具链与所选闭包，避免未构建
项目的 peer 约束阻断候选。

`@zeus-js/compiler-native-*` 平台包仍以 tarball 记录和校验摘要；安装前解包到
`.demo-candidates/**/extracted/`，override 指向目录。pnpm 对 optional native
边的文件 tarball override 会生成坏链接，目录形式不触发该问题，内容仍由原 tarball
SHA-256 固定。

本次在临时目录用 pnpm `10.33.4` 完成后端安装、27 包 UI 构建与打包，并将同批
Core/UI tarball 安装为 Admin 的 46 个实际消费受管包。根配置保留已有 override，
传递依赖从旧精确 pin 解析到候选包，UI peer 与直接引用共用同一个运行时。
随后，CI 使用固定的 Core/UI main 快照构建并部署了三个候选镜像。 [三单元候选运行](https://github.com/baicie/zeus-ecosystem/actions/runs/47180634254)

## 5. 镜像身份、部署并发与失败恢复

1. **镜像身份。** 对单元名、构建所用的完整 ecosystem/Core SHA、该单元消费的 UI SHA、候选清单与 lockfile 摘要、构建配置与基镜像 digest 做规范化 SHA-256，得到 `candidateId`。三仓解析结果、实际制品和工具版本保存在 run。用 `demo-<candidateId 的 64 位十六进制值>` 作为 TCR tag，OCI revision 保留 ecosystem commit，并附加候选身份标签。已有 tag 时只复用经回读验证的匹配 digest，冲突时失败。镜像使用现有 TCR 仓库，现存 digest 与候选及构建清单绑定。部署请求只使用 `repo@sha256:…`。 [现有镜像构建和回读](../../scripts/release/demo-build.mjs)
2. **并发。** 复用 Demo workflow 并发组和 `cancel-in-progress: false`。每次 run 计算各单元累计差异。发布后、每个单元调用主机前，重新读取三仓 main 并用相同范围规则判断目标是否过期。相关输入已改变时跳过旧候选，由最新触发或补跑接续。仅文档或其他单元发生变化时可以继续。使用 `git merge-base --is-ancestor` 比较单元实际输入的来源提交。每个已有来源均要求相等或为已成功部署提交的后继。切换候选或已发布来源按第 7 节启用与恢复流程执行。 [GitHub Actions 并发](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
3. **主机提交。** 请求携带 scope 读到的最后成功候选 ID 和 digest 作为期望值。主机在现有 `flock` 内比对当前记录及实际容器。相同候选已运行时幂等返回，期望值变化时标记过期，由下一轮重新计算范围。主机保留 run ID 用于日志和现有序列防护。分支可在 runner 复核后继续推进，因此交付保证为新构建最终收敛、旧候选无法覆盖已部署的新候选。 [当前主机锁与状态](../../scripts/deployment/demo-deploy.mjs)
4. **健康与回滚。** 单元独立检查、构建和发布，成功的单元可部署，失败单元保留现有服务。共享候选失败只阻断依赖它的单元。主机记录 `lastSuccessful`、上一成功 digest 及最后尝试结果。沿用单服务 compose、容器健康、首页和应用 API 检查，将固定公开 URL 的候选身份及 digest 回读纳入成功条件。在 `flock` 内完成该回读，再原子更新成功记录。公网探针超时先复测。部署验证失败时捕获容器日志，按现有兼容性规则恢复上一成功 digest，并验证恢复结果。涉及不可逆数据迁移时在更新容器前停止自动路径。成功、失败回滚和回滚失败分别记录，计划内回滚不推进成功快照。 [健康与回滚](demo-continuous-delivery.md#6-健康检查与回滚)
5. **重复与故障。** 已部署的相同输入直接结束，已构建并验证的候选可复用镜像。定时补跑可以重试暂时性错误。已因健康失败回滚的同一候选 ID 暂停自动重试，等待相关源码输入变化，或由维护者明确重试。工作流摘要明确标记无变化、候选过期、部署成功及失败。应用检查、发布或回滚失败时工作流返回失败。主机继续保留持久化挂载和既有配置。 [Demo 数据保护](demo-continuous-delivery.md#8-数据保护)

## 6. 浏览器验证与耗时

沿用现有版本端点和字段。候选模式用实际安装清单填写 `/build-info.json` 的 Core/UI 版本、来源 SHA、临时 lockfile 摘要和 `candidateId`。 `/deploy/deployment-info.json` 补充同一候选 ID，记录应用版本、构建和部署时间、digest、健康状态及 workflow 链接。已发布包模式仍从 `published-pair.json` 读取配对。 [当前构建身份脚本](../../scripts/release/build-info.mjs) · [版本可见性](demo-continuous-delivery.md#5-版本可见性)

验收先用普通浏览器导航确认可见变化，再用带唯一查询串及 `Cache-Control: no-cache` 的请求核对两个端点。Playground 额外运行一次浏览器 WASM 编译，并确认真实独立 Origin 上的 sandbox 预览。当前三个应用未发现 Service Worker 注册，复测 HTML、版本端点和缓存过的静态资源。若重现旧内容，按资源类型设置 HTML 与版本端点重验证，并保留带内容哈希的静态资源缓存。 [当前 Playground 构建与 sandbox](../../apps/playground/Dockerfile)

每次首次成功交付记录触发仓库及 SHA、三仓快照、入选单元、workflow run、TCR digest 和公开 URL。耗时从 push 到公网可见，分别测量排队、候选准备、应用检查、镜像构建和健康回读。冷缓存和暖缓存单列。以 10 分钟内交付为优化目标，暖缓存争取 3–5 分钟。本次三单元联合运行从创建到结束为 12 分 21 秒，Playground 单应用修复运行为 5 分 40 秒。两者均含排队，缓存冷热及从 push 到浏览器可见的时间尚未单独计量。 [联合运行](https://github.com/baicie/zeus-ecosystem/actions/runs/47180634254) · [单应用修复](https://github.com/baicie/zeus-ecosystem/actions/runs/47190186437) · [R27 本仓部署实测](../acceptance/r27-demo-cd.json)

## 7. 实施与验收顺序

| 顺序 | 改动 | 通过条件 |
| --- | --- | --- |
| 1. 打通候选安装 | 复用 Core 打包、UI 拓扑构建。ecosystem 增加临时上下文和候选安装检查。 | Linux AMD64 的 Native 在 Bookworm 内实际执行，Playground WASM 能编译。UI 构建与应用都加载同批 Core。现有 npm pin 与工作区 lockfile 的 Git diff 为空。 |
| 2. 接入现有 Demo 工作流 | 改造 scope、按单元验证及构建、镜像与版本身份、最后成功状态及主机防倒退。先用临时上下文和隔离运行验证。 | 覆盖同一 ecosystem SHA 的两个上游候选、连续提交、重复提交和新旧状态迁移。隔离验证启动失败、回滚健康、数据保留和单元隔离。 |
| 3. 启用自动触发 | 接收端先合并。配置 GitHub App 和变量，接入 Core/UI 通知与 ecosystem 定时补跑。首次运行核对三单元基线。 | 三仓各用一次真实 `main` 更新触发自动交付。Core 选用被页面实际消费的运行时或编译器改动，UI 选用 Admin 或 AI 消费的包改动，ecosystem 选用单应用可见改动。公共依赖按范围传播，三站实际行为和版本均可验证。 |
| 4. 验证漏通知与故障恢复 | 在隔离环境演练故障，在自动入口验证重复事件、漏通知后补跑、docs-only 覆盖等待事件与旧 run 重试。 | 旧候选不覆盖新镜像，失败单元恢复到上一成功 digest，其他应用的容器启动时间保持。Admin 数据库和 AI 浏览器数据按现有验证方式比对。记录真实耗时与运行链接。 |

候选链路出现系统性故障时，维护者把 `ZEUS_DEMO_SOURCE` 切回 `published`，并复用现有固定 npm 版本的 Demo 部署。来源切换等待正在更新容器的运行结束。再触发同一并发组的最新运行，替换排队中的旧请求。该操作使用同一并发组、主机锁和基线校验，以 Demo 来源切换单独记录。恢复候选模式时重新解析三个 `main`，并重新校验三单元。普通候选失败走单元回滚。
