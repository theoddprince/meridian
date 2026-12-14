// Writes resources/legal/THIRD_PARTY_NOTICES.txt: the license of every open-source package shipped in the
// app, whether installed in its node_modules (dependencies) or bundled into its JavaScript by Vite.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(app, '../..')
const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))

/** Bundled into the renderer or main code although listed as devDependencies (build-time only for Electron). */
const BUNDLED = ['react', 'react-dom', 'monaco-editor', 'sql-formatter', '@sentry/electron']
/** Build-time tooling of bundled packages: never part of the shipped code. */
const NOT_SHIPPED = new Set(['@sentry/bundler-plugins'])
const roots = new Set([...Object.keys(pkg.dependencies ?? {}), ...BUNDLED])
for (const ws of ['core', 'ipc-contract', 'sql-tools']) {
  const p = JSON.parse(readFileSync(join(root, 'packages', ws, 'package.json'), 'utf8'))
  for (const d of Object.keys(p.dependencies ?? {})) if (!d.startsWith('@meridian/')) roots.add(d)
}

/** Node's resolution: the nearest node_modules up from the dependent package. */
function locate(name, from) {
  let dir = from
  for (;;) {
    const candidate = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(candidate)) return dirname(candidate)
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

const seen = new Map()
function visit(name, from) {
  if (NOT_SHIPPED.has(name)) return
  const dir = locate(name, from)
  if (!dir || seen.has(dir)) return
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  seen.set(dir, p)
  for (const d of Object.keys({ ...p.dependencies, ...p.optionalDependencies })) visit(d, dir)
}
for (const r of roots) visit(r, app)

function licenseText(dir) {
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)(\.|-|$)/i.test(f))
  return files.map((f) => readFileSync(join(dir, f), 'utf8').trim()).join('\n\n')
}

const entries = [...seen.entries()]
  .map(([dir, p]) => ({
    name: p.name,
    version: p.version,
    license: typeof p.license === 'string' ? p.license : (p.license?.type ?? 'see text'),
    homepage: p.homepage ?? (typeof p.repository === 'string' ? p.repository : p.repository?.url) ?? '',
    text: licenseText(dir)
  }))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

// One entry per name@version (the same version can be installed in several places).
const unique = [...new Map(entries.map((e) => [`${e.name}@${e.version}`, e])).values()]
const missing = unique.filter((e) => !e.text)

const out = [
  'THIRD-PARTY NOTICES',
  '',
  'Meridian SQL includes the open-source software listed below. Each component is licensed under its own',
  'terms, reproduced here. Electron and Chromium licenses are in the LICENSE.electron.txt and',
  'LICENSES.chromium.html files installed next to the application.',
  '',
  ...unique.map((e) => `  ${e.name} ${e.version} (${e.license})`),
  '',
  ...unique.flatMap((e) => [
    '='.repeat(100),
    `${e.name} ${e.version}`,
    `License: ${e.license}${e.homepage ? `\nSource: ${e.homepage.replace(/^git\+/, '')}` : ''}`,
    '-'.repeat(100),
    e.text || `Licensed under ${e.license}. The package ships no license file.`,
    ''
  ])
].join('\n')

writeFileSync(join(app, 'resources', 'legal', 'THIRD_PARTY_NOTICES.txt'), out)
console.log(
  `${unique.length} packages, ${missing.length} without a license file: ${missing.map((e) => e.name).join(', ')}`
)
const restricted = unique.filter((e) => /GPL|AGPL|SSPL|BUSL|CC-BY-NC/i.test(e.license) && !/LGPL/i.test(e.license))
if (restricted.length) {
  console.error(`Licenses that need review: ${restricted.map((e) => `${e.name} (${e.license})`).join(', ')}`)
  process.exitCode = 1
}
