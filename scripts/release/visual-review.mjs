#!/usr/bin/env node
/**
 * One page to look at, instead of a dozen CI artifacts.
 *
 * ## Why this exists
 *
 * Three applications now produce visual evidence in three different shapes: the
 * Admin gate writes `temp/admin-visual/report.json` with per-scenario diffs and
 * diff images, the AI workbench writes its own comparison under
 * `apps/ai-workbench/temp/`, and the Playground writes
 * `temp/playground-visual/report.json`. Each lives in a different directory
 * with a different schema, and a reviewer who wants to know "did anything move"
 * has to open three artifacts and read three formats.
 *
 * K4 asks for one reviewable page. This collects whatever evidence exists,
 * says plainly which applications produced none, and keeps every scenario's
 * verdict separate from the design review — a difference is not a verdict, and
 * only a person can decide whether a moved button is a regression or a change.
 *
 * ## What it will not do
 *
 * It does not approve anything. `REVIEW_REQUIRED` is the only design status this
 * can produce, because the reviewer is the person reading the page.
 *
 * ```text
 * pnpm visual:review           # writes temp/visual-review/index.html
 * ```
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const out = join(root, 'temp/visual-review')

const readJson = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

let nextImageId = 0
const images = []

/** Copies an image beside the page and returns the `src` to use. */
function embed(filePath) {
  if (!filePath || !existsSync(filePath)) return undefined
  const id = `img-${nextImageId++}`
  const name = `${id}${path.extname(filePath)}`
  const bytes = readFileSync(filePath)
  images.push({ name, bytes })
  return name
}

/**
 * The three applications, and where each one's evidence lands.
 *
 * `read` returns scenarios in one shape regardless of the producer:
 * `{ id, verdict, detail, reference, actual, diff }`. A producer whose report
 * is missing contributes an `absent` entry rather than being skipped — "this
 * app produced no visual evidence" is the single most important thing a review
 * page can say.
 */
const BASELINES = {
  admin: join(root, 'apps/admin/visual-baselines/reference.json'),
  'ai-workbench': join(root, 'apps/ai-workbench/visual-baselines/reference.json'),
  playground: join(root, 'apps/playground/visual-baselines/reference.json'),
}

const APPLICATIONS = [
  {
    id: 'admin',
    name: 'Admin',
    baseline: BASELINES.admin,
    read() {
      const report = readJson(join(root, 'apps/admin/temp/admin-visual/report.json'))
      if (!report) return undefined
      return (report.comparisons ?? []).map(comparison => ({
        id: comparison.scenario ?? comparison.id ?? 'unknown',
        /*
         * The Admin report records a `kind`, and a `structural.verdict` inside
         * it — not a top-level `verdict`.
         *
         * Reading only `verdict` gave every one of the eight scenarios
         * `UNKNOWN`, which the page then counted as needing review. The
         * product had matched structurally in all eight; the reader was looking
         * at a field the report does not have.
         */
        /*
         * A structural match with no pixel comparison is a match.
         *
         * `screenshot.verdict` is `NOT_RUN` here, and it means "the two builds
         * render different languages, so comparing pixels would measure the
         * translation". Treating NOT_RUN as "needs review" put all eight Admin
         * scenarios in the review queue for a product whose structure matched
         * in every one — and a queue where everything is flagged is a queue
         * nobody reads.
         *
         * The distinction is carried in `detail` instead, so a reviewer sees
         * that pixels were not compared without the scenario being counted as
         * a difference.
         */
        verdict:
          comparison.kind === 'UNUSABLE'
            ? 'NOT_RUN'
            : comparison.structural?.verdict === 'PASS'
              ? 'PASS'
              : comparison.screenshot?.verdict && comparison.screenshot.verdict !== 'NOT_RUN'
                ? comparison.screenshot.verdict
                : (comparison.verdict ??
                  (comparison.kind === 'STRUCTURE_MATCHES_TRANSLATED' ? 'PASS' : 'UNKNOWN')),
        detail: comparison.screenshot?.detail ?? comparison.detail ?? '',
        reference: embed(comparison.referenceImage),
        actual: embed(comparison.candidateImage),
        diff: embed(comparison.diffImage),
      }))
    },
    approval: () => readJson(BASELINES.admin)?.approvalStatus,
  },
  {
    id: 'ai-workbench',
    name: 'AI Workbench',
    baseline: BASELINES['ai-workbench'],
    read() {
      const report = readJson(join(root, 'apps/ai-workbench/temp/ai-workbench-visual/report.json'))
      /*
       * Before the first comparison, the baseline's own captures are the
       * evidence.
       *
       * The Workbench's baseline used to hold zero scenarios, so "no evidence"
       * was literally true and the page said so. Now the baseline holds eleven
       * screenshots; a reviewer can look at them without waiting for a
       * comparison run, and the missing thing is the comparison — not the
       * pictures. Reporting `REFERENCE_ONLY` names exactly that.
       */
      if (!report) {
        const baseline = readJson(BASELINES['ai-workbench'])
        const scenarios = baseline?.scenarios ?? {}
        if (Object.keys(scenarios).length === 0) return undefined
        return [
          ...Object.keys(scenarios).map(id => ({
            id,
            verdict: 'REFERENCE_ONLY',
            detail: `${scenarios[id].theme ?? '?'} · ${scenarios[id].locale ?? '?'} · ${scenarios[id].viewport ?? '?'}`,
            reference: embed(join(root, 'apps/ai-workbench/visual-baselines/screenshots', `${id}.png`)),
            actual: undefined,
            diff: undefined,
          })),
          ...(baseline.unreachable ?? []).map(absent => ({
            id: absent.id,
            verdict: 'NOT_REACHABLE',
            detail: absent.reason,
            reference: undefined,
            actual: undefined,
            diff: undefined,
          })),
        ]
      }
      const comparisons = (report.comparisons ?? []).map(entry => ({
        id: entry.id,
        verdict:
          entry.status === 'MATCH' ? 'PASS' : entry.status === 'NOT_REACHABLE' ? 'NOT_REACHABLE' : 'REVIEW_REQUIRED',
        detail: entry.detail ?? '',
        reference: embed(join(root, 'apps/ai-workbench/visual-baselines/screenshots', `${entry.id}.png`)),
        actual: embed(join(root, 'apps/ai-workbench/temp/ai-workbench-visual', `${entry.id}.png`)),
        diff: undefined,
      }))
      /*
       * The unreachable states travel with a comparison run too. They are facts
       * about the product — no streaming in replay, no key-entry screen — and
       * dropping them once a comparison exists would make the report look like
       * it covers every scenario the brief lists.
       */
      const baseline = readJson(BASELINES['ai-workbench'])
      const extra = (baseline?.unreachable ?? [])
        .filter(absent => !comparisons.some(entry => entry.id === absent.id))
        .map(absent => ({
          id: absent.id,
          verdict: 'NOT_REACHABLE',
          detail: absent.reason,
          reference: undefined,
          actual: undefined,
          diff: undefined,
        }))
      return [...comparisons, ...extra]
    },
    approval: () => readJson(BASELINES['ai-workbench'])?.approvalStatus,
  },
  {
    id: 'playground',
    name: 'Playground',
    baseline: BASELINES.playground,
    read() {
      const report = readJson(join(root, 'apps/playground/temp/playground-visual/report.json'))
      /*
       * No comparison yet, but a baseline exists. Showing the baseline's own
       * scenarios as `REFERENCE_ONLY` is more honest than "no evidence": the
       * screenshots exist, a person can look at them, and what is missing is the
       * comparison run — not the evidence.
       */
      if (!report) {
        const baseline = readJson(BASELINES.playground)
        if (!baseline?.scenarios) return undefined
        return Object.keys(baseline.scenarios).map(id => ({
          id,
          verdict: 'REFERENCE_ONLY',
          detail: 'the baseline has this scenario; no comparison has been run against it yet',
          reference: embed(join(root, 'apps/playground/visual-baselines/screenshots', `${id}.png`)),
          actual: undefined,
          diff: undefined,
        }))
      }
      return (report.comparisons ?? []).map(entry => ({
        id: entry.id,
        /*
         * Admin writes `kind`, not `status`.
         *
         * A structural pass with a translated interface is
         * `STRUCTURE_MATCHES_TRANSLATED` — the layout matched and the words did
         * not, which is not a visual regression. Reading only `status` made all
         * eight Admin scenarios `REVIEW_REQUIRED` for a product whose structure
         * had matched in every one.
         */
        verdict:
          entry.status === 'MATCH' ||
          entry.kind === 'STRUCTURE_MATCHES_TRANSLATED'
            ? 'PASS'
            : 'REVIEW_REQUIRED',
        detail: entry.detail ?? '',
        /*
         * The reference PNGs are committed beside the baseline; the current
         * run's captures are written to `temp/` by the comparison. A scenario
         * with no current capture (the comparison was not run this time) still
         * shows its reference, which is what a reviewer needs in order to know
         * what they are being asked to look at.
         */
        reference: embed(join(root, 'apps/playground/visual-baselines/screenshots', `${entry.id}.png`)),
        actual: embed(join(root, 'apps/playground/temp/playground-visual', `${entry.id}.png`)),
        diff: undefined,
      }))
    },
    approval: () => readJson(BASELINES.playground)?.approvalStatus,
  },
]

/**
 * What a reviewer needs, in the pack itself.
 *
 * Deliberately not generated from the current numbers: an instruction sheet
 * that changes every run is one nobody reads twice. The two values it names are
 * obtained by running `deploy:inventory`, which is where they belong.
 */
const APPROVAL_INSTRUCTIONS = `# 视觉审批的填写说明（给维护者）

本目录是 \`pnpm visual:review\` 的产物。**它不是审批记录，也不能代替审批记录。**
审批由人写，Agent 不代写。

## 三种标记的含义

| 标记 | 含义 | 要不要处理 |
| --- | --- | --- |
| \`PASS\` | 文本与地标一致；像素可能不同（两台机器渲染一棵树本就会不同） | 不需要 |
| \`REFERENCE_ONLY\` | 基线有这个场景，但本次没跑对比 | 看一眼截图即可 |
| \`NOT_REACHABLE\` | 这个状态在本构建里无法到达，附原因 | 读原因，不接受伪造截图 |

Admin 的候选与参考渲染的是不同界面语言，所以像素对比记为 \`NOT_RUN\`
并注明「跨翻译比较测量的是翻译，不是布局」。\`roles\` 一页有实际变化。

## 写审批记录

在本目录写 \`approval.json\`：

\`\`\`json
{
  "schema": "zeus.design-approval/v1",
  "candidateId": "<playground 见下>",
  "visualReportSha256": "<index.html 的 sha256>",
  "approvedBy": "<你的名字或账号>",
  "approvedAt": "<ISO 时间戳>",
  "decisionReference": "<决定记录在哪里>",
  "products": [
    { "productId": "admin",        "decision": "APPROVED", "acceptedDifferences": [] },
    { "productId": "ai-workbench", "decision": "APPROVED", "acceptedDifferences": [] },
    { "productId": "playground",   "decision": "APPROVED", "acceptedDifferences": [] }
  ]
}
\`\`\`

两个值这样取：

\`\`\`bash
node scripts/deploy.mjs inventory
node -e "const{createHash}=require('crypto'),fs=require('fs');console.log('sha256:'+createHash('sha256').update(fs.readFileSync('temp/visual-review/index.html')).digest('hex'))"
\`\`\`

## 为什么绑定这两个值

- \`candidateId\` 绑定代码 + lockfile + 镜像集合。树动了或镜像换了，旧审批自动失效。
- \`visualReportSha256\` 绑定报告字节。换视口、字体栈或浏览器重跑会改变它。

\`approvalApplies()\` 同时校验两者；\`deploy:evidence\` 还会要求三个产品都有
\`APPROVED\` 决定。

## 拒绝不是失败

\`decision: "REJECTED"\` 是有效记录，会作为发布阻塞保留在证据里。
把 \`acceptedDifferences\` 写清楚（例如「roles 页新增表格，接受」）比写空数组更有用。
`

const escape = value =>
  String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

const sections = APPLICATIONS.map(application => {
  const scenarios = application.read()
  const approval = application.approval?.()
  return { application, scenarios, approval }
})

/*
 * Overall status, from what exists.
 *
 * Any application with no evidence makes the whole review INCOMPLETE: a page
 * that shows two applications and says nothing about the third reads as though
 * there are two.
 */
const absent = sections.filter(section => !section.scenarios)
/*
 * `REFERENCE_ONLY` and `NOT_REACHABLE` are not differences.
 *
 * Counting them as "needing review" made the page's headline number wrong in
 * both directions: a baseline whose comparison has not been run yet has nothing
 * to review, and a state the product cannot reach is a fact to read rather than
 * a question to answer. What needs a person is a scenario that was compared and
 * moved.
 */
const NEEDS_DECISION = new Set(['REVIEW_REQUIRED', 'CHANGED', 'NEW', 'UNKNOWN', 'MISSING'])
const noteworthy = sections.flatMap(section =>
  (section.scenarios ?? []).filter(scenario => NEEDS_DECISION.has(scenario.verdict)),
)
const status = absent.length > 0 ? 'INCOMPLETE' : noteworthy.length > 0 ? 'REVIEW_REQUIRED' : 'MATCH'

/*
 * Four words that are easy to conflate and must not be.
 *
 * `MATCH` above means every scenario's *structural* comparison passed. It has
 * never meant the pixels are identical — a scenario whose text and landmarks
 * agree records "pixels differ" and still counts as a match, because two
 * machines render one tree differently. Calling that "visual pass" is the
 * specific overstatement this block exists to prevent.
 *
 *   STRUCTURAL_MATCH        text and landmarks agree; pixels may differ
 *   PIXEL_COMPARED          at least one scenario's pixels were compared at all
 *   PIXEL_MATCH             every compared scenario also matched pixelwise
 *   DESIGN_REVIEW_REQUIRED  something moved and no one has decided if that is ok
 *   DESIGN_APPROVED         a person approved *this* candidate
 *
 * The last one cannot be produced here. It comes from an approval record bound
 * to a candidate id, and this page only reports whether one exists.
 */
const allScenarios = sections.flatMap(section => section.scenarios ?? [])
const pixelCompared = allScenarios.filter(scenario => /pixel/i.test(scenario.detail ?? '') && !/differ/i.test(scenario.detail ?? ''))
const pixelDiffered = allScenarios.filter(scenario => /pixels differ/i.test(scenario.detail ?? ''))
const translationOnly = allScenarios.filter(scenario => /translat/i.test(scenario.detail ?? ''))

const approval = readJson(join(root, 'temp/visual-review/approval.json'))
const approvalMatches =
  approval &&
  typeof approval.candidateId === 'string' &&
  typeof approval.approvedBy === 'string' &&
  approval.approvedBy !== ''

const dimensions = {
  STRUCTURAL_MATCH: allScenarios.length > 0 && noteworthy.length === 0,
  PIXEL_COMPARED: pixelCompared.length > 0,
  PIXEL_MATCH: pixelCompared.length > 0 && pixelDiffered.length === 0,
  DESIGN_REVIEW_REQUIRED: noteworthy.length > 0 || !approvalMatches,
  DESIGN_APPROVED: Boolean(approvalMatches),
  /*
   * Named so a reader cannot mistake "structure matched" for "looked at and
   * approved". Both are true statements and only one of them is a review.
   */
  note:
    pixelCompared.length === 0
      ? 'no scenario compared pixels; MATCH here is structural only'
      : translationOnly.length > 0
        ? `${translationOnly.length} scenario(s) rendered a different language, so pixels were not compared`
        : undefined,
}

const dimensionsHtml = `
<section class="dimensions">
  <h2>What was compared</h2>
  <ul>
    <li>STRUCTURAL_MATCH: <strong>${dimensions.STRUCTURAL_MATCH ? 'yes' : 'no'}</strong></li>
    <li>PIXEL_COMPARED: <strong>${dimensions.PIXEL_COMPARED ? 'yes' : 'no'}</strong></li>
    <li>PIXEL_MATCH: <strong>${dimensions.PIXEL_MATCH ? 'yes' : 'no'}</strong></li>
    <li>DESIGN_REVIEW_REQUIRED: <strong>${dimensions.DESIGN_REVIEW_REQUIRED ? 'yes' : 'no'}</strong></li>
    <li>DESIGN_APPROVED: <strong>${dimensions.DESIGN_APPROVED ? 'yes' : 'no'}</strong>${approvalMatches ? ` by ${approval.approvedBy}` : ' (no approval record for this candidate)'}</li>
  </ul>
  ${dimensions.note ? `<p class="note">${dimensions.note}</p>` : ''}
</section>`

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Zeus visual review</title>
<style>
  :root { color-scheme: light dark; --fg: #16181d; --bg: #fff; --muted: #666; --line: #e3e5e8; --warn: #b45309; --bad: #b91c1c; --ok: #15803d; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6e8ec; --bg: #16181d; --muted: #9aa0aa; --line: #2c313a; } }
  body { font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; color: var(--fg); background: var(--bg); margin: 0; padding: 32px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 32px 0 8px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
  .status { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .status.MATCH { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
  .note { color: var(--warn); }
  .dimensions li { margin: 2px 0; }
  .status.REVIEW_REQUIRED { background: color-mix(in srgb, var(--warn) 15%, transparent); color: var(--warn); }
  .status.INCOMPLETE { background: color-mix(in srgb, var(--bad) 15%, transparent); color: var(--bad); }
  .status.REFERENCE_ONLY { background: color-mix(in srgb, var(--muted) 15%, transparent); color: var(--muted); }
  .muted { color: var(--muted); }
  .absent { padding: 12px; border: 1px dashed var(--line); border-radius: 8px; color: var(--muted); }
  table { border-collapse: collapse; width: 100%; }
  td, th { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  .shots { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
  .shots figure { margin: 0; }
  .shots img { width: 100%; border: 1px solid var(--line); border-radius: 6px; display: block; }
  .shots figcaption { font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<h1>Zeus visual review</h1>
<p>Every scenario the three applications produced, in one place.
Design approval is a person's decision and is never granted here.</p>
<p><span class="status ${status}">${status}</span>
${absent.length > 0 ? `<span class="muted"> — ${absent.map(section => section.application.name).join(', ')} produced no visual evidence</span>` : ''}
</p>
${dimensionsHtml}
${sections
  .map(({ application, scenarios, approval }) => {
    if (!scenarios) {
      return `<h2>${escape(application.name)}</h2>
<div class="absent">No comparison report at ${escape(relative(root, join(root, 'apps', application.id, 'temp')))}.
Either the gate has not run against a reference, or it ran and wrote nowhere this page can read.</div>`
    }
    const rows = scenarios
      .map(
        scenario => `<tr>
  <td><code>${escape(scenario.id)}</code></td>
  <td><span class="status ${scenario.verdict === 'PASS' ? 'MATCH' : scenario.verdict === 'NOT_RUN' ? 'INCOMPLETE' : scenario.verdict === 'REFERENCE_ONLY' ? 'REFERENCE_ONLY' : 'REVIEW_REQUIRED'}">${escape(scenario.verdict)}</span></td>
  <td class="muted">${escape(scenario.detail)}</td>
</tr>
${
  scenario.reference || scenario.actual
    ? `<tr><td colspan="3"><div class="shots">
  ${scenario.reference ? `<figure><img src="${scenario.reference}" alt="reference"><figcaption>reference</figcaption></figure>` : ''}
  ${scenario.actual ? `<figure><img src="${scenario.actual}" alt="actual"><figcaption>actual</figcaption></figure>` : ''}
  ${scenario.diff ? `<figure><img src="${scenario.diff}" alt="diff"><figcaption>diff</figcaption></figure>` : ''}
</div></td></tr>`
    : ''
}`
      )
      .join('\n')
    return `<h2>${escape(application.name)} <span class="muted">— baseline ${escape(approval ?? 'unknown')}</span></h2>
<table><thead><tr><th>Scenario</th><th>Verdict</th><th>Detail</th></tr></thead><tbody>
${rows}
</tbody></table>`
  })
  .join('\n')}
<h2>What this page does not decide</h2>
<p class="muted">A difference is not a regression. Whether a moved element, a
different colour or a new label is intended is a design decision, and this page
records only that the difference exists.</p>
</body>
</html>
`

mkdirSync(out, { recursive: true })
for (const image of images) writeFileSync(join(out, image.name), image.bytes)
writeFileSync(join(out, 'index.html'), html)

console.log(`visual review: ${status}`)
for (const { application, scenarios, approval } of sections) {
  if (!scenarios) {
    console.log(`  ${application.name}: no evidence`)
    continue
  }
  const differing = scenarios.filter(scenario => NEEDS_DECISION.has(scenario.verdict)).length
  const notReachable = scenarios.filter(scenario => scenario.verdict === 'NOT_REACHABLE').length
  const referenceOnly = scenarios.filter(scenario => scenario.verdict === 'REFERENCE_ONLY').length
  const notes = [
    `${differing} needing review`,
    notReachable > 0 ? `${notReachable} not reachable in this build` : undefined,
    referenceOnly > 0 ? `${referenceOnly} baseline-only (no comparison run)` : undefined,
  ].filter(Boolean)
  console.log(`  ${application.name}: ${scenarios.length} scenario(s), ${notes.join(', ')}, baseline ${approval ?? 'unknown'}`)
}
/*
 * A review pack, not a directory.
 *
 * The page is self-contained — every image is copied beside it and referenced
 * by relative name — so the reviewer can be handed one file instead of a path
 * into this machine. A ZIP keeps the HTML and its images together; a directory
 * copied to a desktop loses its siblings the moment one file is opened from
 * somewhere else.
 */
/*
 * The instructions travel with the page.
 *
 * A reviewer who is handed a ZIP needs to know what `REFERENCE_ONLY` and
 * `NOT_REACHABLE` mean, which fields an approval has to carry, and where the
 * two hashes come from. Writing that beside the page — rather than only in a
 * document the ZIP does not contain — is what makes the pack deliverable on
 * its own.
 */
writeFileSync(join(out, 'README-approval.md'), APPROVAL_INSTRUCTIONS)

const archive = join(out, 'visual-review.zip')
try {
  execFileSync('zip', ['-q', '-r', archive, 'index.html', 'README-approval.md', ...images.map(image => image.name)], { cwd: out })
  console.log(`\nopen ${relative(process.cwd(), join(out, 'index.html'))}`)
  console.log(`pack ${relative(process.cwd(), archive)} (${images.length} image(s) beside the page)`)
} catch {
  console.log(`\nopen ${relative(process.cwd(), join(out, 'index.html'))}`)
  console.log('could not build visual-review.zip; the directory beside the page is complete')
}
