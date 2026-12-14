/**
 * End-to-end: the SQL editor in the built Electron app (run `npm run build` first).
 * SQLite covers editing, paging, sorting, binds, errors, transactions and history; an embedded
 * PostgreSQL server covers server messages, cancel and closing with an open transaction.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import EmbeddedPostgres from 'embedded-postgres'
import type { ChildProcess } from 'node:child_process'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-editor-'))
const userData = join(work, 'userdata')
const sqliteFile = join(work, 'big.db')
const PG_PORT = 54333
const PG_PASSWORD = 'Editor-e2e-pass'
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

let pgServer: EmbeddedPostgres
let app: ElectronApplication
let page: Page
/** Kept so cleanup can always stop the app, even if Playwright has lost it. */
let appProcess: ChildProcess | undefined

const row = (label: string): ReturnType<Page['locator']> => page.locator(`.tree-row[data-label="${label}"]`)
const editor = (): ReturnType<Page['locator']> => page.locator('.sql-editor .monaco-editor').first()
const rowCount = (): Promise<string | null> => page.getByTestId('row-count').textContent()
const messages = (): Promise<string | null> => page.locator('.messages-scroll').textContent()

async function shot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

/** Replaces the editor text (no auto-closing or auto-indent, as with a paste). */
async function setSql(sql: string): Promise<void> {
  await editor().click()
  await page.keyboard.press(`${MOD}+A`)
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

async function runStatement(): Promise<void> {
  await editor().click()
  await page.keyboard.press(`${MOD}+Enter`)
}

async function showMessages(): Promise<void> {
  await page.getByRole('tab', { name: /Messages/ }).click()
}

async function clipboard(): Promise<string> {
  return app.evaluate(({ clipboard: cb }) => cb.readText())
}

beforeAll(async () => {
  const db = new DatabaseSync(sqliteFile)
  db.exec(`
    CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount REAL, note TEXT);
    WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 2000)
    INSERT INTO big SELECT n, 'name ' || n, n * 1.5, CASE WHEN n % 10 = 0 THEN NULL ELSE 'note' END FROM s;
  `)
  db.close()

  pgServer = new EmbeddedPostgres({
    databaseDir: join(work, 'pg'),
    user: 'postgres',
    password: PG_PASSWORD,
    port: PG_PORT,
    persistent: false,
    onLog: () => undefined
  })
  await pgServer.initialise()
  await pgServer.start()
  const client = pgServer.getPgClient()
  await client.connect()
  await client.query('CREATE TABLE public.events (id serial PRIMARY KEY, label text NOT NULL)')
  await client.end()

  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: { ...process.env, MERIDIAN_USER_DATA: userData }
  })
  appProcess = app.process()
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
}, 180_000)

afterAll(async () => {
  // Editors hold unsaved text, so a normal close would stop at the "unsaved changes" prompt.
  await app?.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined)
  if (appProcess && appProcess.exitCode === null) {
    const p = appProcess
    await new Promise<void>((r) => {
      const t = setTimeout(() => (p.kill(), r()), 5000)
      p.once('exit', () => (clearTimeout(t), r()))
    })
  }
  await pgServer?.stop().catch(() => undefined)
  // Windows releases the app's files a moment after it exits.
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('SQL editor', () => {
  it('opens an editor on a connection', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Big (SQLite)')
    await page.getByLabel('Database file').fill(sqliteFile)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('main').waitFor()

    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await editor().waitFor()
    await expect.poll(() => page.locator('.tab.active').textContent()).toContain('SQL 1')
  })

  it('runs a query and pages through the result as the grid scrolls', async () => {
    await setSql('SELECT * FROM big ORDER BY id;')
    await runStatement()
    await expect.poll(rowCount).toMatch(/^500 rows fetched, more available/)
    expect(await page.locator('.grid-hcell').allTextContents()).toEqual(['id', 'name', 'amount', 'note'])
    await shot('10-editor-result')

    // Scrolling to the end fetches the next page.
    await page.locator('.grid-scroll').evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
    await expect.poll(rowCount).toMatch(/^1,000 rows fetched/)
    await page.getByRole('button', { name: 'Fetch all' }).click()
    await expect.poll(rowCount).toBe('2,000 rows')
  })

  it('sorts, filters and copies rows', async () => {
    await page.locator('.grid-hcell', { hasText: 'amount' }).click()
    await page.locator('.grid-hcell', { hasText: 'amount' }).click()
    await expect.poll(() => page.locator('.grid-row').first().locator('.grid-cell').first().textContent()).toBe('2000')

    await page.getByLabel('Filter rows').fill('name 1999')
    await expect.poll(rowCount).toMatch(/^1 of 2,000 rows/)
    await page.locator('.grid-row').first().locator('.grid-cell').nth(1).click()
    await page.keyboard.press(`${MOD}+C`)
    await expect.poll(clipboard).toBe('name 1999')

    await page.getByRole('button', { name: 'Copy as' }).click()
    await page.getByRole('menuitem', { name: 'Copy all as INSERT' }).click()
    await expect
      .poll(clipboard)
      .toBe(`INSERT INTO big (id, name, amount, note) VALUES (1999, 'name 1999', 2998.5, 'note');`)
    await page.getByLabel('Filter rows').fill('')
  })

  it('asks for bind variables and remembers them', async () => {
    await setSql('SELECT id, name FROM big WHERE id = :id')
    await runStatement()
    const dialog = page.getByRole('dialog', { name: 'Bind variables' })
    await dialog.getByLabel('Type of :id').selectOption('number')
    await dialog.getByLabel('Value of :id').fill('42')
    await shot('11-binds')
    await dialog.getByRole('button', { name: 'Run' }).click()
    await expect.poll(rowCount).toBe('1 row')
    expect(await page.locator('.grid-row').first().textContent()).toContain('name 42')

    await runStatement()
    await expect
      .poll(() => page.getByRole('dialog', { name: 'Bind variables' }).getByLabel('Value of :id').inputValue())
      .toBe('42')
    await page.getByRole('dialog', { name: 'Bind variables' }).getByRole('button', { name: 'Cancel' }).click()
  })

  it('runs a script, stops at an error and marks it in the editor', async () => {
    await setSql('SELECT 1 AS a;\nSELECT 2 AS b;\nSELECT * FROM missing_table;\nSELECT 3 AS c;')
    await page.getByRole('button', { name: 'Run Script' }).click()
    await expect
      .poll(() => page.locator('.result-tab').allTextContents())
      .toEqual(['Result 11', 'Result 21', expect.stringMatching(/Messages\s*1/)])
    await showMessages()
    await expect.poll(messages).toContain('no such table: missing_table')
    expect(await messages()).not.toContain('SELECT 3')
    await page.locator('.squiggly-error').first().waitFor()
    await shot('12-script-error')
  })

  it('completes table and column names', async () => {
    await setSql('SELECT  FROM big b')
    // Cursor after "SELECT ", then type the alias and a dot.
    await page.keyboard.press('Home')
    for (let i = 0; i < 'SELECT '.length; i++) await page.keyboard.press('ArrowRight')
    await page.keyboard.type('b.')
    const suggest = page.locator('.suggest-widget')
    await expect.poll(() => suggest.textContent()).toContain('amount')
    await shot('13-completion')
    await page.keyboard.press('Escape')
  })

  it('keeps changes uncommitted with auto-commit off until rollback', async () => {
    await page.getByLabel('Auto-commit').uncheck()
    await setSql(`UPDATE big SET name = 'changed' WHERE id = 1;`)
    await runStatement()
    await page.getByRole('status').filter({ hasText: 'Transaction open' }).waitFor()
    await showMessages()
    await expect.poll(messages).toContain('1 row affected')
    await shot('14-transaction')
    await page.getByRole('button', { name: 'Rollback' }).click()
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Transaction open' }).count()).toBe(0)
    await page.getByLabel('Auto-commit').check()

    await setSql('SELECT name FROM big WHERE id = 1')
    await runStatement()
    await expect.poll(() => page.locator('.grid-row').first().textContent()).toContain('name 1')
  })

  it('formats SQL', async () => {
    await setSql('select id,name from big where id=1')
    await page.getByRole('button', { name: 'Format SQL' }).click()
    await expect.poll(() => editor().locator('.view-lines').textContent()).toContain('SELECT')
  })

  it('records statements in the history', async () => {
    await page.getByRole('button', { name: 'Query history' }).click()
    const panel = page.getByRole('complementary', { name: 'Query history' })
    await expect.poll(() => panel.locator('.history-item').count()).toBeGreaterThan(5)
    await expect.poll(() => panel.locator('.history-item.failed').count()).toBeGreaterThan(0)
    await shot('15-history')
    await page.getByRole('button', { name: 'Query history' }).click()
  })
})

describe('SQL editor on PostgreSQL', () => {
  it('shows server notices', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    await page.getByLabel('Connection name').fill('Events (PG)')
    await page.getByLabel('Port').fill(String(PG_PORT))
    await page.getByLabel('Password', { exact: true }).fill(PG_PASSWORD)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('public').waitFor({ timeout: 20_000 })
    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await expect.poll(() => page.locator('.tab.active').textContent()).toContain('SQL 2')

    await setSql(`DO $$ BEGIN RAISE NOTICE 'hello from postgres'; END $$;`)
    await runStatement()
    await showMessages()
    await expect.poll(messages, { timeout: 15_000 }).toContain('NOTICE: hello from postgres')
  })

  it('cancels a long-running statement', async () => {
    await setSql('SELECT pg_sleep(60)')
    await runStatement()
    await page.getByText('Running…').waitFor()
    const started = Date.now()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(messages, { timeout: 15_000 }).toContain('canceling statement due to user request')
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('asks before closing an editor with an uncommitted transaction', async () => {
    await page.getByLabel('Auto-commit').uncheck()
    await setSql(`INSERT INTO events (label) VALUES ('pending')`)
    await runStatement()
    await page.getByRole('status').filter({ hasText: 'Transaction open' }).waitFor()
    await page.locator('.tab.active .tab-close').click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.textContent()).toContain('Uncommitted transaction')
    await shot('16-close-guard')
    await dialog.getByRole('button', { name: 'Rollback and close' }).click()
    await expect.poll(() => page.locator('.tab', { hasText: 'SQL 2' }).count()).toBe(0)

    // The insert was rolled back.
    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await setSql('SELECT count(*) AS n FROM events')
    await runStatement()
    await expect.poll(() => page.locator('.grid-row').first().textContent()).toContain('0')
  })
})
