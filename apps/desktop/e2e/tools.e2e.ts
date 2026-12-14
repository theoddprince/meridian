/**
 * End-to-end: productivity tools in the built Electron app (run `npm run build` first) — export, import,
 * schema and data compare with sync scripts, the ER diagram and the query builder. Two SQLite files play
 * the "dev" and "prod" databases.
 */
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import { _electron, type ElectronApplication, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readXlsx } from '../src/worker/xlsx'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-tools-'))
const userData = join(work, 'userdata')
const devFile = join(work, 'dev.db')
const prodFile = join(work, 'prod.db')
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

let app: ElectronApplication
let page: Page
let appProcess: ChildProcess | undefined

const tree = (label: string): Locator => page.locator(`.tree-row[data-label="${label}"]`)
const toast = (): Locator => page.locator('.toast')

function query<T>(file: string, sql: string): T[] {
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

async function shot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

async function menu(target: Locator, item: string): Promise<void> {
  await target.click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

async function connect(name: string, file: string): Promise<void> {
  await page.getByRole('button', { name: 'New Connection' }).first().click()
  await page.getByRole('radio', { name: 'SQLite' }).click()
  await page.getByLabel('Connection name').fill(name)
  await page.getByLabel('Database file').fill(file)
  await page.getByRole('button', { name: 'Save & Connect' }).click()
  await tree(name).waitFor()
}

/** Runs the whole script in the active SQL editor and waits for it to finish. */
async function runScript(): Promise<void> {
  await page.getByRole('button', { name: 'Run Script' }).click()
  await expect.poll(() => page.locator('.running-label').count()).toBe(0)
  await page.getByRole('tab', { name: /Messages/ }).click()
  expect(await page.locator('.messages-scroll').textContent()).not.toMatch(/error/i)
}

beforeAll(async () => {
  const dev = new DatabaseSync(devFile)
  dev.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT);
    INSERT INTO customers VALUES (1, 'Ada', 'London'), (2, 'Brian', 'Leeds'), (3, 'Chloé', 'Paris');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), total REAL, status TEXT);
    INSERT INTO orders VALUES (10, 1, 9.5, 'paid'), (11, 1, 20, 'open'), (12, 3, 7.25, 'paid');
    CREATE VIEW v_paid AS SELECT * FROM orders WHERE status = 'paid';
  `)
  dev.close()
  const prod = new DatabaseSync(prodFile)
  prod.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT);
    INSERT INTO customers VALUES (1, 'Ada', 'Londn'), (2, 'Brian', 'Leeds'), (4, 'Dora', 'Oslo');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id), total REAL);
    CREATE TABLE audit (at TEXT);
  `)
  prod.close()
  writeFileSync(
    join(work, 'people.csv'),
    'Full name;Age;Joined\n"Smith; Jo";41;2020-01-02\nLee;29;2021-06-30\nNg;;2022-12-01\n'
  )

  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: { ...process.env, MERIDIAN_USER_DATA: userData }
  })
  appProcess = app.process()
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
  await connect('Dev', devFile)
  await connect('Prod', prodFile)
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
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('export and import', () => {
  it('exports a table to Excel', async () => {
    await tree('main').first().dblclick()
    await tree('Tables').first().dblclick()
    await menu(tree('customers').first(), 'Export Data…')
    const dialog = page.getByRole('dialog', { name: 'Export customers' })
    await dialog.getByLabel('Excel').check()
    const path = join(work, 'customers.xlsx')
    await dialog.getByLabel('File path').fill(path)
    await dialog.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(() => toast().textContent()).toContain('Exported 3 rows')
    expect(await readXlsx(path)).toEqual([
      ['id', 'name', 'city'],
      ['1', 'Ada', 'London'],
      ['2', 'Brian', 'Leeds'],
      ['3', 'Chloé', 'Paris']
    ])
  })

  it('exports every row of a query result to CSV', async () => {
    await page.getByRole('button', { name: 'SQL Editor' }).click()
    await page.locator('.sql-editor .monaco-editor').click()
    await page.keyboard.insertText('SELECT id, total FROM orders ORDER BY id')
    await page.keyboard.press(`${MOD}+Enter`)
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^3 rows/)
    await page.getByRole('button', { name: 'Export…' }).click()
    const dialog = page.getByRole('dialog')
    const path = join(work, 'orders.csv')
    await dialog.getByLabel('File path').fill(path)
    await dialog.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(() => existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('﻿id,total\r\n10,9.5\r\n11,20\r\n12,7.25\r\n')
  })

  it('imports a CSV file into a new table', async () => {
    await menu(tree('Tables').first(), 'Import Data…')
    const dialog = page.getByRole('dialog', { name: 'Import data into main' })
    await dialog.getByLabel('File path').fill(join(work, 'people.csv'))
    await dialog.getByLabel('File path').press('Enter')
    await expect.poll(() => dialog.getByRole('table', { name: 'File preview' }).textContent()).toContain('Smith; Jo')
    expect(await dialog.textContent()).toContain('3 rows')
    await dialog.getByRole('button', { name: 'Next' }).click()
    expect(await dialog.getByLabel('Table name').inputValue()).toBe('people')
    expect(await dialog.getByLabel('Name of column 1').inputValue()).toBe('Full_name')
    expect(await dialog.getByLabel('Type of column 2').inputValue()).toBe('INTEGER')
    await shot('m5-01-import')
    await dialog.getByRole('button', { name: /^Import 3 rows/ }).click()
    await expect.poll(() => dialog.getByRole('status').last().textContent()).toContain('Imported 3 rows into people')
    await dialog.getByRole('button', { name: 'Done' }).click()
    expect(query(devFile, 'SELECT Full_name, Age, Joined FROM people ORDER BY rowid')).toEqual([
      { Full_name: 'Smith; Jo', Age: 41, Joined: '2020-01-02' },
      { Full_name: 'Lee', Age: 29, Joined: '2021-06-30' },
      { Full_name: 'Ng', Age: null, Joined: '2022-12-01' }
    ])
  })
})

describe('schema and data compare', () => {
  it('compares Dev with Prod and brings Prod in line with a sync script', async () => {
    await menu(tree('main').first(), 'Compare Schema…')
    await page.getByLabel('Source database').selectOption('main')
    await page.getByLabel('Target connection').selectOption({ label: 'Prod' })
    await page.getByLabel('Target database').selectOption('main')
    await page.getByRole('button', { name: 'Compare', exact: true }).click()
    const grid = page.getByRole('table', { name: 'Differences' })
    await expect
      .poll(() => grid.locator('tr[data-object="orders"]').textContent(), { timeout: 20_000 })
      .toContain('Different')
    expect(await grid.locator('tr[data-object="audit"]').textContent()).toContain('Only in target')
    expect(await grid.locator('tr[data-object="people"]').textContent()).toContain('Missing in target')
    expect(await grid.locator('tr[data-object="v_paid"]').textContent()).toContain('Missing in target')
    await grid.locator('tr[data-object="orders"]').click()
    await expect.poll(() => page.locator('.change-list').textContent()).toContain('column status is missing')
    expect(await page.getByTestId('ddl-diff').textContent()).toContain('+   status TEXT')
    await shot('m5-02-compare')

    await page.getByRole('button', { name: /Generate sync script/ }).click()
    await expect.poll(() => page.locator('.tab.active').textContent()).toContain('Sync main')
    await runScript()
    const cols = query<{ name: string }>(prodFile, "PRAGMA table_info('orders')").map((c) => c.name)
    expect(cols).toEqual(['id', 'customer_id', 'total', 'status'])
    expect(
      query(prodFile, "SELECT name FROM sqlite_master WHERE name IN ('people', 'v_paid', 'audit') ORDER BY name")
    ).toEqual([{ name: 'audit' }, { name: 'people' }, { name: 'v_paid' }])
  })

  it('compares the rows of a table and syncs them', async () => {
    await page.getByRole('tab', { name: /Compare/ }).click()
    await page.getByRole('button', { name: 'Compare', exact: true }).click()
    const grid = page.getByRole('table', { name: 'Differences' })
    await page.getByLabel(/Same \(/).check()
    await grid.locator('tr[data-object="customers"]').click()
    await page.getByRole('button', { name: 'Compare data' }).click()
    await expect
      .poll(() => page.getByTestId('data-summary').textContent())
      .toBe('1 identical, 1 missing in the target, 1 only in the target, 1 different.')
    expect(await page.getByRole('table', { name: 'Row differences' }).textContent()).toContain('Londn → London')
    await page.getByRole('button', { name: 'Generate data sync script' }).click()
    await expect.poll(() => page.locator('.tab.active').textContent()).toContain('Sync rows of customers')
    await runScript()
    expect(query(prodFile, 'SELECT id, name, city FROM customers ORDER BY id')).toEqual(
      query(devFile, 'SELECT id, name, city FROM customers ORDER BY id')
    )
  })
})

describe('diagram and query builder', () => {
  it('draws the schema with its relationships', async () => {
    await menu(tree('main').first(), 'ER Diagram')
    await expect.poll(() => page.locator('.erd-box').count()).toBe(3)
    expect(await page.locator('.erd-toolbar').textContent()).toContain('3 tables, 1 relationships')
    expect(await page.locator('.erd-box[data-table="orders"]').textContent()).toContain('customer_id')
    await shot('m5-03-erd')
  })

  it('builds a joined, filtered query and runs it', async () => {
    await menu(tree('main').first(), 'Query Builder')
    await page.getByRole('button', { name: 'orders', exact: true }).click()
    await page.getByRole('button', { name: 'customers', exact: true }).click()
    await page.getByLabel('customers.name').check()
    await page.getByLabel('orders.total').check()
    await page.getByLabel('Aggregate of total').selectOption('SUM')
    await page.getByLabel('Alias of total').fill('spent')
    await page.getByRole('button', { name: 'Add filter' }).click()
    await page.getByLabel('Filter column').selectOption({ label: 'o.status' })
    await page.getByLabel('Filter value').fill('paid')
    await expect
      .poll(() => page.getByTestId('builder-sql').textContent())
      .toBe(
        [
          'SELECT c.name,',
          '       SUM(o.total) AS spent',
          'FROM main.orders o',
          'INNER JOIN main.customers c ON o.customer_id = c.id',
          "WHERE o.status = 'paid'",
          'GROUP BY c.name',
          'LIMIT 100'
        ].join('\n')
      )
    await shot('m5-04-builder')
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^2 rows/)
  })
})
