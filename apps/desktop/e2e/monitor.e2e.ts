/**
 * End-to-end: execution plans and the server monitor in the built Electron app (run `npm run build` first).
 * An embedded PostgreSQL server provides plans, real sessions and a lock conflict to resolve; SQLite
 * covers its estimated plan.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import EmbeddedPostgres from 'embedded-postgres'
import type pg from 'pg'
import { _electron, type ElectronApplication, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-monitor-'))
const userData = join(work, 'userdata')
const sqliteFile = join(work, 'plan.db')
const PG_PORT = 54335
const PG_PASSWORD = 'Monitor-e2e-pass'
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

let pgServer: EmbeddedPostgres
let app: ElectronApplication
let page: Page
let appProcess: ChildProcess | undefined
const clients: pg.Client[] = []

const row = (label: string): Locator => page.locator(`.tree-row[data-label="${label}"]`).first()
const editor = (): Locator => page.locator('.sql-editor .monaco-editor').first()
const planTable = (): Locator => page.getByRole('table', { name: 'Execution plan' })

async function shot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

async function setSql(sql: string): Promise<void> {
  await editor().click()
  await page.keyboard.press(`${MOD}+A`)
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(sql)
}

async function client(): Promise<pg.Client> {
  const c = pgServer.getPgClient()
  c.on('error', () => undefined)
  await c.connect()
  clients.push(c)
  return c
}

beforeAll(async () => {
  const db = new DatabaseSync(sqliteFile)
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT, qty INTEGER);
    CREATE INDEX ix_items_code ON items (code);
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
  const c = await client()
  await c.query(`
    CREATE TABLE public.big (id integer PRIMARY KEY, name text NOT NULL);
    INSERT INTO public.big SELECT g, 'name ' || g FROM generate_series(1, 5000) g;
    ANALYZE public.big;
  `)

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
  await app?.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined)
  if (appProcess && appProcess.exitCode === null) {
    const p = appProcess
    await new Promise<void>((r) => {
      const t = setTimeout(() => (p.kill(), r()), 5000)
      p.once('exit', () => (clearTimeout(t), r()))
    })
  }
  for (const c of clients) await c.end().catch(() => undefined)
  await pgServer?.stop().catch(() => undefined)
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('execution plans', () => {
  it('shows the estimated plan of the statement at the cursor', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    await page.getByLabel('Connection name').fill('Plans (PG)')
    await page.getByLabel('Port').fill(String(PG_PORT))
    await page.getByLabel('Password', { exact: true }).fill(PG_PASSWORD)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('public').waitFor({ timeout: 20_000 })
    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await editor().waitFor()

    await setSql('SELECT * FROM public.big WHERE id = 42;')
    await page.getByRole('button', { name: 'Explain', exact: true }).click()
    await expect.poll(() => planTable().textContent()).toContain('Index Scan')
    const text = (await planTable().textContent()) ?? ''
    expect(text).toContain('big using big_pkey')
    expect(text).toContain('Index Cond: (id = 42)')
    // Estimated only: no measured columns.
    expect(await planTable().getByRole('columnheader', { name: 'Actual rows' }).count()).toBe(0)

    await page.getByRole('button', { name: 'Raw' }).click()
    await expect.poll(() => page.getByTestId('plan-raw').textContent()).toContain('"Node Type": "Index Scan"')
    await page.getByRole('button', { name: 'Tree' }).click()
  })

  it('measures a statement and rolls back what it changed', async () => {
    await setSql("UPDATE public.big SET name = 'changed' WHERE id < 100;")
    await page.getByRole('button', { name: 'Analyze' }).click()
    const dialog = page.getByRole('dialog', { name: 'Explain Analyze' })
    expect(await dialog.textContent()).toContain('rolls back')
    await dialog.getByRole('button', { name: 'Run and measure' }).click()
    await expect.poll(() => page.locator('.plan-kind').textContent()).toBe('Actual plan')
    expect(await planTable().getByRole('columnheader', { name: 'Actual rows' }).count()).toBe(1)
    expect(await planTable().textContent()).toMatch(/Update\s*big/)
    await shot('m4-01-analyze')
    const c = await client()
    expect((await c.query("SELECT count(*)::int AS n FROM public.big WHERE name = 'changed'")).rows[0]?.n).toBe(0)
    expect(await page.locator('.tx-badge').count()).toBe(0)
  })

  it('marks an error in the editor', async () => {
    await setSql('SELECT * FROM public.missing;')
    await page.keyboard.press(`${MOD}+E`)
    await expect.poll(() => page.locator('.plan-view .error-text').textContent()).toContain('does not exist')
    await expect.poll(() => page.locator('.sql-editor .squiggly-error').count()).toBeGreaterThan(0)
  })

  it('explains on SQLite, which has no Analyze', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Plans (SQLite)')
    await page.getByLabel('Database file').fill(sqliteFile)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('main').waitFor()
    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await expect.poll(() => page.locator('.tab.active').textContent()).toContain('SQL 2')
    await setSql("SELECT * FROM items WHERE code = 'a'")
    await page.getByRole('button', { name: 'Explain Plan' }).click()
    await expect.poll(() => planTable().textContent()).toContain('SEARCH items USING INDEX ix_items_code')
    expect(await page.getByRole('button', { name: 'Analyze' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Monitor' }).isDisabled()).toBe(true)
  })
})

describe('server monitor', () => {
  let holder: pg.Client
  let waiter: pg.Client
  let waiting: Promise<unknown>
  let holderPid: number

  it('charts live statistics', async () => {
    await row('Plans (PG)').click()
    await page.getByRole('button', { name: 'Monitor' }).click()
    await expect.poll(() => page.getByTestId('metric-sessions').textContent()).toMatch(/^\d+$/)
    // Counters become rates once there are two samples.
    await expect.poll(() => page.getByTestId('metric-commits').textContent(), { timeout: 15_000 }).toMatch(/\/s$/)
    const chart = page.getByRole('img', { name: /^Commits over the last 3 minutes/ })
    await chart.hover()
    await expect.poll(() => page.locator('.chart-tip').count()).toBe(1)
    await shot('m4-02-dashboard')
    await page.getByRole('button', { name: 'Table' }).click()
    await expect.poll(() => page.getByRole('table', { name: 'Server statistics' }).textContent()).toContain('Rows read')
    await page.getByRole('button', { name: 'Charts' }).click()
  })

  it('shows a blocked session, its lock, and ends the blocker', async () => {
    holder = await client()
    waiter = await client()
    holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid as number
    await holder.query("BEGIN; UPDATE public.big SET name = 'held' WHERE id = 1")
    waiting = waiter.query("UPDATE public.big SET name = 'waited' WHERE id = 1")

    await page.getByRole('tab', { name: 'Sessions' }).click()
    const sessions = page.getByRole('table', { name: 'Sessions' })
    const blocker = sessions.locator(`tr[data-session="${holderPid}"]`)
    await expect.poll(() => blocker.textContent(), { timeout: 15_000 }).toContain('blocking')
    await expect.poll(() => sessions.locator('tr.blocked').count()).toBe(1)
    expect(await sessions.locator('tr.current').count()).toBe(1)
    await shot('m4-03-sessions')

    await page.getByRole('tab', { name: 'Locks' }).click()
    await expect.poll(() => page.getByRole('table', { name: 'Locks' }).textContent()).toContain('Waiting')

    await page.getByRole('tab', { name: 'Sessions' }).click()
    await blocker.getByRole('button', { name: 'Kill' }).click()
    const dialog = page.getByRole('dialog', { name: 'End session' })
    expect(await dialog.textContent()).toContain('rolled back')
    await dialog.getByRole('button', { name: 'End session' }).click()
    await expect.poll(() => page.locator('.toast').textContent()).toContain(`Ended session ${holderPid}`)
    // The waiting update goes through once the blocker is gone.
    await waiting
    const c = await client()
    expect((await c.query('SELECT name FROM public.big WHERE id = 1')).rows[0]?.name).toBe('waited')
    await expect.poll(() => sessions.locator(`tr[data-session="${holderPid}"]`).count()).toBe(0)
  })

  it('explains when statement statistics are not installed', async () => {
    await page.getByRole('tab', { name: 'Top SQL' }).click()
    await expect.poll(() => page.locator('.object-body [role="alert"]').textContent()).toContain('pg_stat_statements')
  })
})
