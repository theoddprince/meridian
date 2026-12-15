/**
 * End-to-end accessibility check: runs axe-core (WCAG 2.1 A and AA rules) on the main screens and dialogs of
 * the built app (run `npm run build` first), in light and dark themes. Fails on any violation.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import AxeBuilder from '@axe-core/playwright'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-a11y-'))
const dbFile = join(work, 'shop.db')

let app: ElectronApplication
let proc: ChildProcess | undefined
let page: Page

interface Finding {
  screen: string
  rule: string
  impact: string
  help: string
  targets: string[]
}
const findings: Finding[] = []

/** Runs axe on the page (or one part of it) and records what it finds. */
async function audit(screen: string, include?: string): Promise<void> {
  // Legacy mode runs in the page itself; the default opens a helper page, which Electron does not allow.
  let builder = new AxeBuilder({ page }).setLegacyMode(true).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
  // Monaco's own DOM (editor internals) is maintained upstream and audited there.
  builder = builder.exclude('.monaco-editor')
  if (include) builder = builder.include(include)
  const r = await builder.analyze()
  for (const v of r.violations) {
    findings.push({
      screen,
      rule: v.id,
      impact: v.impact ?? 'unknown',
      help: v.help,
      targets: v.nodes.slice(0, 4).map((n) => n.target.join(' '))
    })
  }
}

const tree = (label: string) => page.locator(`.tree-row[data-label="${label}"]`)

async function menu(target: ReturnType<typeof tree>, item: string): Promise<void> {
  await target.click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

async function sendMenu(channel: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send(c), channel)
}

async function closeDialog(): Promise<void> {
  await page.keyboard.press('Escape')
  await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
}

async function setTheme(theme: 'light' | 'dark'): Promise<void> {
  await app.evaluate(({ nativeTheme }, t) => (nativeTheme.themeSource = t), theme)
  await page.waitForTimeout(150)
}

beforeAll(async () => {
  const db = new DatabaseSync(dbFile)
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT);
    INSERT INTO customers VALUES (1, 'Ada', 'London'), (2, 'Brian', 'Leeds');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), total REAL);
    INSERT INTO orders VALUES (10, 1, 9.5);
  `)
  db.close()
  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: { ...process.env, MERIDIAN_USER_DATA: join(work, 'userdata') }
  })
  proc = app.process()
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
}, 120_000)

afterAll(async () => {
  await app?.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined)
  if (proc && proc.exitCode === null) {
    const p = proc
    await new Promise<void>((r) => {
      const t = setTimeout(() => (p.kill(), r()), 5000)
      p.once('exit', () => (clearTimeout(t), r()))
    })
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('accessibility (axe, WCAG 2.1 AA)', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`main screens and dialogs pass in the ${theme} theme`, async () => {
      await setTheme(theme)
      await audit(`${theme}: welcome`)

      await page.getByRole('button', { name: 'New Connection' }).first().click()
      await page.getByRole('radio', { name: 'SQLite' }).click()
      await audit(`${theme}: connection dialog`, '[role=dialog]')
      if (theme === 'light') {
        await page.getByLabel('Connection name').fill('Shop')
        await page.getByLabel('Database file').fill(dbFile)
        await page.getByRole('button', { name: 'Save & Connect' }).click()
        await tree('Shop').waitFor()
        await tree('main').first().dblclick()
        await tree('Tables').first().dblclick()
        await tree('customers').first().waitFor()
      } else {
        await closeDialog()
      }

      // SQL editor with a result grid.
      await tree('Shop').click()
      await page.getByRole('button', { name: 'SQL Editor' }).click()
      const editor = page.locator('.sql-editor .monaco-editor').last()
      await editor.waitFor()
      await editor.click()
      await page.keyboard.insertText('SELECT * FROM customers')
      // Run is Ctrl+Enter, or Cmd+Enter on macOS (Monaco's CtrlCmd).
      await page.keyboard.press('ControlOrMeta+Enter')
      await page.getByTestId('row-count').last().waitFor()
      await audit(`${theme}: SQL editor with results`)

      // Object tab: columns and data.
      await tree('customers').first().dblclick()
      await page
        .getByRole('tab', { name: /Columns/ })
        .first()
        .waitFor()
      await audit(`${theme}: table columns`)

      await menu(tree('main').first(), 'ER Diagram')
      await page.locator('.erd-canvas').first().waitFor()
      await audit(`${theme}: ER diagram`)

      await menu(tree('main').first(), 'Query Builder')
      await page.getByRole('button', { name: 'orders', exact: true }).click()
      await audit(`${theme}: query builder`)

      await menu(tree('main').first(), 'Compare Schema…')
      await audit(`${theme}: schema compare`)

      for (const [channel, name] of [
        ['menu:settings', 'Settings'],
        ['menu:license', 'License'],
        ['menu:about', 'About Meridian SQL']
      ] as const) {
        await sendMenu(channel)
        await page.getByRole('dialog', { name }).waitFor()
        await audit(`${theme}: ${name} dialog`, '[role=dialog]')
        await closeDialog()
      }
    }, 120_000)
  }

  it('works from the keyboard: tree menu, tab strip and dialogs', async () => {
    await setTheme('light')
    // The tree's context menu opens with Shift+F10 and is walked with the arrow keys.
    await tree('Shop').click()
    await page.keyboard.press('Shift+F10')
    const items = page.getByRole('menuitem')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('menuitem')
    const first = await items.first().textContent()
    await page.keyboard.press('ArrowDown')
    const second = await items.nth(1).textContent()
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe(second)
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe(first)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('tree')

    // Tabs: arrows switch, Delete closes.
    const selected = page.locator('[role=tab][aria-selected=true]').first()
    await selected.focus()
    const before = await selected.textContent()
    const count = await page.locator('.tabs [role=tab]').count()
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => page.locator('.tabs [role=tab][aria-selected=true]').textContent()).not.toBe(before)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-selected'))).toBe('true')
    // Delete on a tab with nothing unsaved closes it (an unsaved editor would ask first).
    await page.locator('.tabs [role=tab]', { hasText: 'Compare' }).first().focus()
    await page.keyboard.press('Delete')
    await expect.poll(() => page.locator('.tabs [role=tab]').count()).toBe(count - 1)

    // Dialogs keep Tab inside and give focus back when they close.
    const opener = page.getByRole('button', { name: 'New Connection' }).first()
    await opener.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab')
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true)
    }
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('New Connection')
  })

  it('reports no violations', () => {
    const lines = findings.map(
      (f) => `[${f.impact}] ${f.screen} — ${f.rule}: ${f.help}\n    ${f.targets.join('\n    ')}`
    )
    expect(lines.join('\n')).toBe('')
  })
})
