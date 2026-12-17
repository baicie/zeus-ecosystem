/**
 * The index page for the static demo site.
 *
 * ## Why it is generated and not checked in
 *
 * The links it carries are the build base plus each product's directory, and
 * the base differs between the Pages site (`/zeus-demos/`) and a local
 * preview. A checked-in index would carry one of those and be wrong for the
 * other.
 *
 * ## Why it reads the build-info instead of naming versions
 *
 * A demo page that claims a version it was not built from is worse than one
 * that names none. Each product writes `build-info.json` beside its bundle,
 * and this reads it — so the page says what is actually deployed. A product
 * whose build wrote no such file is listed without an identity rather than
 * with a guessed one.
 */
import fs from 'node:fs'
import path from 'node:path'

const PRODUCTS = [
  {
    id: 'admin',
    directory: 'admin',
    title: 'Admin',
    detail: 'User administration, roles and an audit log, against a fixture store held in this page.',
  },
  {
    id: 'ai',
    directory: 'ai',
    title: 'AI Workbench',
    detail: 'A recording of a real session, replayed in the browser. Bring your own model key to talk to a real provider.',
  },
  {
    id: 'playground',
    directory: 'playground',
    title: 'Playground',
    detail: 'The Zeus editor and its sandboxed preview, compiled in the browser by the WebAssembly compiler.',
  },
]

function buildInfoOf(site, directory) {
  const file = path.join(site, directory, 'build-info.json')
  if (!fs.existsSync(file)) return undefined
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function escape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function main() {
  const argv = process.argv.slice(2)
  const site = argv[argv.indexOf('--site') + 1]
  const base = argv[argv.indexOf('--base') + 1] ?? '/'
  if (!site) throw new Error('--site is required')

  const cards = PRODUCTS.map(product => {
    const info = buildInfoOf(site, product.directory)
    const identity = info
      ? `${escape(info.version ?? 'unknown')} · ${escape(String(info.coreCommit ?? '').slice(0, 8))}`
      : 'no build identity'
    return `      <li>
        <a href="${escape(base)}${product.directory}/">
          <strong>${escape(product.title)}</strong>
          <span>${escape(product.detail)}</span>
          <code>${identity}</code>
        </a>
      </li>`
  }).join('\n')

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/svg+xml" href="${escape(base)}playground/favicon.svg" />
    <title>Zeus demos</title>
    <style>
      :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
      body { margin: 0; padding: 3rem 1.5rem; max-width: 56rem; margin-inline: auto; }
      h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
      p.lede { margin: 0 0 2rem; opacity: 0.75; }
      ul { list-style: none; padding: 0; display: grid; gap: 1rem; }
      a { display: grid; gap: 0.35rem; padding: 1.25rem; border: 1px solid currentColor;
          border-radius: 0.75rem; text-decoration: none; color: inherit; }
      a:hover { background: color-mix(in oklab, currentColor 8%, transparent); }
      span { opacity: 0.8; font-size: 0.9375rem; }
      code { font-size: 0.8125rem; opacity: 0.6; }
    </style>
  </head>
  <body>
    <h1>Zeus demos</h1>
    <p class="lede">
      Static builds of the three applications. No server: each one keeps its state in this browser.
    </p>
    <ul>
${cards}
    </ul>
  </body>
</html>
`
  fs.writeFileSync(path.join(site, 'index.html'), html)
  console.log(`wrote ${path.join(site, 'index.html')}`)
}

main()
