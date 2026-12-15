/**
 * End-to-end: drives the built Electron app like a user would.
 * Run `npm run build` first. Uses an isolated settings folder, a temporary SQLite file
 * and an embedded PostgreSQL server, so it never touches real user data.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type EmbeddedPostgres from 'embedded-postgres'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startPg, stopPg } from './pg'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-'))
const userData = join(work, 'userdata')
const sqliteFile = join(work, 'shop.db')
const PG_PORT = 54331
const PG_PASSWORD = 'S3cret-e2e-pass'

let pgServer: EmbeddedPostgres
let app: ElectronApplication
let page: Page

async function launch(): Promise<void> {
  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: { ...process.env, MERIDIAN_USER_DATA: userData }
  })
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
}

const row = (label: string): ReturnType<Page['locator']> => page.locator(`.tree-row[data-label="${label}"]`)

async function shot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

beforeAll(async () => {
  const db = new DatabaseSync(sqliteFile)
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, email TEXT DEFAULT 'none');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total NUMERIC(10,2));
    CREATE VIEW v_big_orders AS SELECT * FROM orders WHERE total > 100;
    CREATE INDEX ix_orders_customer ON orders(customer_id);
  `)
  db.close()

  pgServer = await startPg(join(work, 'pg'), PG_PORT, PG_PASSWORD)
  const client = pgServer.getPgClient()
  await client.connect()
  await client.query(`CREATE SCHEMA sales;
    CREATE TABLE sales.invoices (id serial PRIMARY KEY, amount numeric(12,2) NOT NULL, note text);
    CREATE FUNCTION sales.total(a numeric, b numeric) RETURNS numeric LANGUAGE sql AS 'SELECT a + b';`)
  // A second database on the same server, which the connection to "postgres" lists and opens.
  await client.query('CREATE DATABASE archive')
  await client.end()
  const archive = pgServer.getPgClient('archive')
  await archive.connect()
  await archive.query('CREATE SCHEMA old; CREATE TABLE old.letters (id int PRIMARY KEY, body text)')
  await archive.end()

  await launch()
}, 180_000)

afterAll(async () => {
  await app?.close().catch(() => undefined)
  await stopPg(pgServer)
  rmSync(work, { recursive: true, force: true })
})

describe('connections and object explorer', () => {
  it('creates, tests and connects a SQLite connection, then browses tables and columns', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Shop (SQLite)')
    await page.getByLabel('Database file').fill(sqliteFile)
    await page.getByRole('button', { name: 'Test Connection' }).click()
    await expect.poll(() => page.locator('.test-result').textContent()).toMatch(/Connected — SQLite 3\./)
    await shot('01-sqlite-dialog')
    await page.getByRole('button', { name: 'Save & Connect' }).click()

    await row('main').waitFor()
    await row('main').dblclick()
    await row('Tables').dblclick()
    await row('customers').waitFor()
    expect(await row('orders').count()).toBe(1)
    await row('Views').dblclick()
    await row('v_big_orders').waitFor()
    await row('Indexes').dblclick()
    await expect.poll(() => row('ix_orders_customer').textContent()).toContain('on orders')

    // Expand a table to see its columns in the tree, then open it in a tab.
    await row('customers').locator('.twisty').click()
    await row('email').waitFor()
    await row('customers').dblclick()
    const grid = page.locator('table.grid')
    await grid.waitFor()
    expect(await grid.locator('tbody tr').count()).toBe(3)
    expect(await grid.textContent()).toContain('VARCHAR(100)')
    await shot('02-sqlite-browse')
  })

  it('filters loaded objects', async () => {
    await page.getByLabel('Filter', { exact: true }).fill('ord')
    await expect.poll(() => row('Tables').locator('.suffix').textContent()).toBe('1/2')
    expect(await row('customers').count()).toBe(0)
    await page.getByLabel('Filter', { exact: true }).fill('')
  })

  it('saves a PostgreSQL password encrypted and uses it after a restart', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    await page.getByLabel('Connection name').fill('Sales (PG)')
    await page.getByLabel('Port').fill(String(PG_PORT))
    await page.getByLabel('Password', { exact: true }).fill(PG_PASSWORD)
    await page.getByLabel('Group').fill('Team')
    await page.getByRole('button', { name: 'Production' }).click()
    await page.getByRole('button', { name: 'Test Connection' }).click()
    await expect
      .poll(() => page.locator('.test-result').textContent(), { timeout: 20_000 })
      .toMatch(/Connected — PostgreSQL 18/)
    await page.getByRole('button', { name: 'Save', exact: true }).click()

    const stored = readFileSync(join(userData, 'connections.json'), 'utf8')
    expect(stored).toContain('Sales (PG)')
    expect(stored).not.toContain(PG_PASSWORD)

    await app.close()
    await launch()

    await row('Team').waitFor()
    await row('Sales (PG)').dblclick()
    await row('sales').waitFor({ timeout: 20_000 })
    await row('sales').dblclick()
    await page.locator(`.tree-row[data-label="Functions"]`).last().dblclick()
    await expect.poll(() => row('total').textContent()).toContain('(a numeric, b numeric)')
    await page.locator(`.tree-row[data-label="Tables"]`).last().dblclick()
    await row('invoices').dblclick()
    await expect.poll(() => page.locator('table.grid').textContent()).toContain('numeric(12,2)')
    // Production connections are flagged in the tree and the title bar.
    expect(await row('Sales (PG)').locator('.prod-tag').count()).toBe(1)
    expect(await page.locator('.shell.prod-active').count()).toBe(1)
    await shot('03-postgres-prod')
  })

  it("lists the server's other databases and browses one on its own session", async () => {
    // The connection's own database comes first and is open; the other one opens on demand.
    await row('postgres').waitFor()
    expect(await row('old').count()).toBe(0)
    await row('archive').dblclick()
    await row('old').waitFor({ timeout: 20_000 })
    await row('old').dblclick()
    await page.locator(`.tree-row[data-label="Tables"]`).last().dblclick()
    await row('letters').waitFor()

    // An editor opened from the database runs there.
    await row('archive').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New SQL Editor' }).click()
    await page.locator('.sql-editor .monaco-editor').last().click()
    await page.keyboard.insertText('SELECT current_database() AS db')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect.poll(() => page.locator('.grid-row').first().textContent(), { timeout: 20_000 }).toContain('archive')
    await shot('04-postgres-databases')
    await page.locator('.tab.active .tab-close').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Close without saving' }).click()
    await expect.poll(() => page.locator('.sql-editor').count()).toBe(0)
  })

  it('reports a wrong password clearly', async () => {
    await row('Sales (PG)').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit Connection…' }).click()
    await page.getByLabel('Password', { exact: true }).fill('wrong-password')
    await page.getByRole('button', { name: 'Test Connection' }).click()
    await expect
      .poll(() => page.locator('.test-result.err').textContent(), { timeout: 20_000 })
      .toMatch(/password authentication failed/)
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  })

  it('deletes a connection after confirmation', async () => {
    await row('Shop (SQLite)').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => row('Shop (SQLite)').count()).toBe(0)
    expect(readFileSync(join(userData, 'connections.json'), 'utf8')).not.toContain('Shop (SQLite)')
  })
})
