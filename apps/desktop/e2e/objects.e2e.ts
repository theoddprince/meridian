/**
 * End-to-end: object tabs in the built Electron app (run `npm run build` first) — table details,
 * data editing with review, the table designer, DDL and source editors with compile.
 * SQLite covers most of it; an embedded PostgreSQL server covers typed values and compile errors.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import EmbeddedPostgres from 'embedded-postgres'
import { _electron, type ElectronApplication, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-objects-'))
const userData = join(work, 'userdata')
const sqliteFile = join(work, 'shop.db')
const PG_PORT = 54334
const PG_PASSWORD = 'Objects-e2e-pass'
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

let pgServer: EmbeddedPostgres
let app: ElectronApplication
let page: Page
let appProcess: ChildProcess | undefined

const row = (label: string): Locator => page.locator(`.tree-row[data-label="${label}"]`).first()
const gridRow = (text: string): Locator => page.locator('.grid-row', { hasText: text })
const cell = (text: string, col: number): Locator => gridRow(text).locator('.grid-cell').nth(col)
const toast = (): Locator => page.locator('.toast')
const subtab = (name: string): Locator => page.getByRole('tab', { name, exact: true })
/** The Data sub-tab, and the count of pending changes it shows. */
const dataTab = (): Locator => page.locator('.subtabs button', { hasText: 'Data' })
const pending = async (): Promise<string> => {
  const badge = dataTab().locator('.badge')
  return (await badge.count()) ? ((await badge.textContent()) ?? '') : ''
}

/** Reads the SQLite file directly, as another program would. */
function sqlite<T>(sql: string): T[] {
  const db = new DatabaseSync(sqliteFile)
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

/** Edits a grid cell by double-clicking it and typing. */
async function editCell(target: Locator, text: string): Promise<void> {
  await target.dblclick()
  const input = page.getByLabel('Cell value')
  await input.fill(text)
  await input.press('Enter')
}

/** Saves pending changes or a design: opens the review dialog, checks its SQL, confirms. */
async function review(button: RegExp, expectSql: RegExp | string, confirm: string): Promise<void> {
  await page.getByRole('button', { name: button }).click()
  const dialog = page.getByRole('dialog')
  const sql = await dialog.getByLabel('Generated SQL').inputValue()
  if (typeof expectSql === 'string') expect(sql).toContain(expectSql)
  else expect(sql).toMatch(expectSql)
  await dialog.getByRole('button', { name: confirm, exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
}

/** The visible source text (Monaco renders spaces as non-breaking ones). */
const sourceText = async (): Promise<string> =>
  ((await page.locator('.source-editor .view-lines').textContent()) ?? '').replaceAll('\u00a0', ' ')

/** Replaces the text of the Monaco editor in the active source view. */
async function setSource(text: string): Promise<void> {
  await page.locator('.source-editor .monaco-editor').click()
  await page.keyboard.press(`${MOD}+A`)
  await page.keyboard.press('Delete')
  await page.keyboard.insertText(text)
}

beforeAll(async () => {
  const db = new DatabaseSync(sqliteFile)
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT DEFAULT 'none');
    INSERT INTO customers (name, email) VALUES ('Ada', 'ada@example.com'), ('Brian', NULL), ('Chloe', 'c@example.com');
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES customers (id) ON DELETE CASCADE,
      qty INTEGER CONSTRAINT qty_positive CHECK (qty > 0),
      code TEXT UNIQUE
    );
    CREATE INDEX ix_orders_customer ON orders (customer_id);
    CREATE TABLE notes (body TEXT, added TEXT);
    INSERT INTO notes VALUES ('no key here', '2024-01-01');
    CREATE VIEW v_customers AS SELECT id, name FROM customers;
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
  await client.query(`
    CREATE TABLE public.items (id integer PRIMARY KEY, label text NOT NULL, price numeric(10,2), added date);
    INSERT INTO public.items VALUES (1, 'Pen', 1.50, '2024-01-02'), (2, 'Ink', 7.25, NULL);
    CREATE FUNCTION public.add_one(x integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RETURN x + 1; END $$;
  `)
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
  // Tabs may hold unsaved edits, so a normal close would stop at the prompt.
  await app?.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined)
  if (appProcess && appProcess.exitCode === null) {
    const p = appProcess
    await new Promise<void>((r) => {
      const t = setTimeout(() => (p.kill(), r()), 5000)
      p.once('exit', () => (clearTimeout(t), r()))
    })
  }
  await pgServer?.stop().catch(() => undefined)
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('table details on SQLite', () => {
  it('shows columns, constraints, indexes and DDL', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Shop (SQLite)')
    await page.getByLabel('Database file').fill(sqliteFile)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('main').dblclick()
    await row('Tables').dblclick()
    await row('orders').dblclick()

    const columns = page.getByRole('table', { name: 'Columns' })
    await expect.poll(() => columns.textContent()).toContain('customer_id')
    expect(await columns.textContent()).toContain('identity')

    await subtab('Constraints').click()
    const constraints = page.getByRole('table', { name: 'Constraints' })
    await expect.poll(() => constraints.textContent()).toContain('Foreign key')
    const text = await constraints.textContent()
    expect(text).toContain('customers (id) ON DELETE CASCADE')
    expect(text).toContain('qty_positive')
    expect(text).toContain('qty > 0')
    expect(text).toContain('Unique')

    await subtab('Indexes').click()
    await expect.poll(() => page.getByRole('table', { name: 'Indexes' }).textContent()).toContain('ix_orders_customer')

    await subtab('DDL').click()
    // Highlighted text uses non-breaking spaces.
    const ddl = async (): Promise<string> =>
      ((await page.getByTestId('ddl').textContent()) ?? '').replaceAll('\u00a0', ' ')
    await expect.poll(ddl).toContain('CREATE TABLE orders')
    expect(await ddl()).toContain('CREATE INDEX ix_orders_customer')
    await shot('m3-01-constraints')
  })
})

describe('data editing on SQLite', () => {
  it('opens a table on its data', async () => {
    await menu(row('customers'), 'Edit Data')
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^3 rows/)
    expect(await cell('Ada', 1).textContent()).toBe('Ada')
  })

  it('updates a cell after reviewing the generated UPDATE', async () => {
    await editCell(cell('Brian', 2), 'brian@example.com')
    expect(await gridRow('Brian').getAttribute('class')).toContain('row-changed')
    await expect.poll(pending).toBe('1')
    await review(/^Save/, `UPDATE main.customers SET email = 'brian@example.com' WHERE id = 2`, 'Save')
    await expect.poll(() => toast().textContent()).toContain('Saved 1 change')
    expect(sqlite<{ email: string }>('SELECT email FROM customers WHERE id = 2')[0]?.email).toBe('brian@example.com')
    expect(await gridRow('Brian').getAttribute('class')).not.toContain('row-changed')
  })

  it('inserts a row, leaving unset columns to their defaults', async () => {
    await page.getByRole('button', { name: 'Add row' }).click()
    const added = page.locator('.grid-row.row-inserted')
    await added.waitFor()
    expect(await added.locator('.grid-cell').nth(2).textContent()).toBe('(default)')
    await added.locator('.grid-cell').nth(1).dblclick()
    await page.getByLabel('Cell value').fill('Dora')
    await page.getByLabel('Cell value').press('Enter')
    await review(/^Save/, `INSERT INTO main.customers (name) VALUES ('Dora')`, 'Save')
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^4 rows/)
    expect(sqlite<{ id: number; email: string }>("SELECT id, email FROM customers WHERE name = 'Dora'")[0]).toEqual({
      id: 4,
      email: 'none'
    })
  })

  it('deletes selected rows', async () => {
    await gridRow('Chloe').locator('.grid-rownum').click()
    await page.locator('.grid-scroll').press(`${MOD}+Delete`)
    expect(await gridRow('Chloe').getAttribute('class')).toContain('row-deleted')
    await review(/^Save/, 'DELETE FROM main.customers WHERE id = 3', 'Save')
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^3 rows/)
    expect(sqlite('SELECT 1 FROM customers WHERE id = 3')).toHaveLength(0)
  })

  it('sets NULL from the context menu and reverts changes', async () => {
    await cell('Ada', 2).click()
    await menu(cell('Ada', 2), 'Set to NULL')
    expect(await cell('Ada', 2).textContent()).toBe('(null)')
    await page.getByRole('button', { name: 'Revert' }).click()
    expect(await cell('Ada', 2).textContent()).toBe('ada@example.com')
  })

  it('refuses a row that another session changed meanwhile, and saves nothing', async () => {
    await editCell(cell('Ada', 1), 'Ada L.')
    await editCell(cell('Dora', 1), 'Dora X')
    await page.getByRole('button', { name: 'Add row' }).click()
    await gridRow('Brian').locator('.grid-rownum').click()
    await page.locator('.grid-scroll').press(`${MOD}+Delete`)
    await shot('m3-04-data-edits')
    await page.getByRole('button', { name: 'Revert' }).click()
    await editCell(cell('Ada', 1), 'Ada L.')
    await editCell(cell('Dora', 1), 'Dora X')
    const db = new DatabaseSync(sqliteFile)
    db.exec('DELETE FROM customers WHERE id = 4')
    db.close()
    await page.getByRole('button', { name: /^Save/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => toast().textContent()).toMatch(/not found.*Nothing was changed/)
    // The first update was rolled back with the failed one, and the edits are still pending.
    expect(sqlite<{ name: string }>('SELECT name FROM customers WHERE id = 1')[0]?.name).toBe('Ada')
    expect(await pending()).toBe('2')
    await page.getByRole('button', { name: 'Revert' }).click()
  })

  it('checks typed values against the column type', async () => {
    await page.getByRole('tab', { name: /orders/ }).click()
    await dataTab().click()
    await page.getByRole('button', { name: 'Add row' }).click()
    await page.locator('.grid-row.row-inserted .grid-cell').nth(2).dblclick()
    await page.getByLabel('Cell value').fill('lots')
    await page.getByLabel('Cell value').press('Enter')
    await expect.poll(() => page.locator('.cell-error').textContent()).toContain('not a number')
    await page.getByLabel('Cell value').press('Escape')
    await page.getByRole('button', { name: 'Revert' }).click()
  })

  it('shows tables without a key read-only', async () => {
    await menu(row('notes'), 'Edit Data')
    await expect.poll(() => page.locator('.info-banner').textContent()).toContain('no primary key')
    expect(await page.getByRole('button', { name: 'Add row' }).count()).toBe(0)
  })

  it('asks before closing a tab with unsaved edits', async () => {
    await page.getByRole('tab', { name: /customers/ }).click()
    await editCell(cell('Ada', 1), 'Changed')
    // The close button sits next to the tab element, not inside it.
    await page
      .locator('.tab', { has: page.getByRole('tab', { name: /customers/ }) })
      .locator('.tab-close')
      .click()
    const dialog = page.getByRole('dialog', { name: 'Unsaved changes' })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect(await page.getByRole('tab', { name: /customers/ }).count()).toBe(1)
    await page.getByRole('button', { name: 'Revert' }).click()
  })
})

describe('table designer on SQLite', () => {
  it('creates a table', async () => {
    await menu(row('Tables'), 'New Table…')
    await page.getByLabel('Table name').fill('products')
    await page.getByRole('button', { name: 'Add column' }).click()
    await page.getByLabel('Column 2 name').fill('title')
    await page.getByLabel('Column 2 allows NULL').uncheck()
    await expect
      .poll(() => page.getByTestId('design-sql').textContent())
      .toContain('CREATE TABLE main.products (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  title TEXT NOT NULL\n)')
    await shot('m3-02-designer')
    await review(/Create table/, 'CREATE TABLE main.products', 'Create')
    await expect.poll(() => toast().textContent()).toContain('Created table products')
    // The new table opens in its own tab, and the tree lists it.
    await expect.poll(() => page.getByRole('table', { name: 'Columns' }).textContent()).toContain('title')
    await row('products').waitFor()
    expect(sqlite<{ name: string }>("PRAGMA table_info('products')").map((c) => c.name)).toEqual(['id', 'title'])
  })

  it('adds a column to an existing table', async () => {
    await subtab('Design').click()
    await page.getByRole('button', { name: 'Add column' }).click()
    await page.getByLabel('Column 3 name').fill('price')
    await page.getByLabel('Column 3 type').fill('REAL')
    await page.getByLabel('Column 3 default').fill('0')
    await expect
      .poll(() => page.getByTestId('design-sql').textContent())
      .toBe('ALTER TABLE main.products ADD COLUMN price REAL DEFAULT 0;')
    await review(/Apply changes/, 'ADD COLUMN price', 'Apply')
    await expect.poll(() => toast().textContent()).toContain('Altered table products')
    expect(sqlite<{ name: string }>("PRAGMA table_info('products')").map((c) => c.name)).toEqual([
      'id',
      'title',
      'price'
    ])
  })

  it('explains what SQLite cannot change in place', async () => {
    await page.getByLabel('Column 2 type').fill('VARCHAR(20)')
    await expect.poll(() => page.locator('.problems').textContent()).toContain('SQLite cannot change the type')
    expect(await page.getByRole('button', { name: /Apply changes/ }).isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Revert' }).click()
  })
})

describe('source editing on SQLite', () => {
  it('recompiles a view', async () => {
    await row('Views').dblclick()
    await menu(row('v_customers'), 'Edit Source')
    await expect.poll(sourceText).toContain('CREATE VIEW')
    expect(await page.locator('.info-banner').textContent()).toContain('drops it and creates it again')
    await setSource(
      'DROP VIEW IF EXISTS main.v_customers;\n\nCREATE VIEW v_customers AS SELECT id, name, email FROM customers;\n'
    )
    await expect
      .poll(() =>
        page
          .getByRole('tab', { name: /v_customers/ })
          .locator('.dirty-dot')
          .count()
      )
      .toBe(1)
    await page.getByRole('button', { name: 'Compile' }).click()
    await expect.poll(() => page.locator('.compile-outcome').textContent()).toContain('v_customers compiled')
    expect(sqlite<{ name: string }>("PRAGMA table_info('v_customers')").map((c) => c.name)).toEqual([
      'id',
      'name',
      'email'
    ])
    expect(
      await page
        .getByRole('tab', { name: /v_customers/ })
        .locator('.dirty-dot')
        .count()
    ).toBe(0)
  })
})

describe('PostgreSQL', () => {
  it('edits numeric and date values', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'PostgreSQL' }).click()
    await page.getByLabel('Connection name').fill('Store (PG)')
    await page.getByLabel('Port').fill(String(PG_PORT))
    await page.getByLabel('Password', { exact: true }).fill(PG_PASSWORD)
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await row('public').waitFor({ timeout: 20_000 })
    await row('public').dblclick()
    await page.locator('.tree-row[data-label="Tables"]').last().dblclick()
    await menu(row('items'), 'Edit Data')
    await expect.poll(() => page.getByTestId('row-count').textContent()).toMatch(/^2 rows/)
    await editCell(cell('Ink', 2), '8.5')
    await editCell(cell('Ink', 3), '2024-03-04')
    await review(/^Save/, `UPDATE public.items SET price = 8.5, added = '2024-03-04' WHERE id = 2`, 'Save')
    await expect.poll(() => toast().textContent()).toContain('Saved 1 change')
    await expect.poll(() => cell('Ink', 2).textContent()).toBe('8.50')
    expect(await cell('Ink', 3).textContent()).toBe('2024-03-04')
  })

  it('marks compile errors in a function and compiles the fix', async () => {
    await page.locator('.tree-row[data-label="Functions"]').last().dblclick()
    await menu(row('add_one'), 'Edit Source')
    await expect.poll(sourceText).toContain('add_one')
    const fn = (body: string): string =>
      `CREATE OR REPLACE FUNCTION public.add_one(x integer)\n RETURNS integer\n LANGUAGE plpgsql\nAS $function$ BEGIN ${body} END $function$;\n`
    await setSource(fn('RETURN x +;'))
    await page.getByRole('button', { name: 'Compile' }).click()
    await expect.poll(() => page.locator('.compile-outcome.err').textContent()).toMatch(/syntax error/)
    await expect.poll(() => page.locator('.source-editor .squiggly-error').count()).toBeGreaterThan(0)
    await shot('m3-03-compile-error')

    await setSource(fn('RETURN x + 2;'))
    await page.getByRole('button', { name: 'Compile' }).click()
    await expect.poll(() => page.locator('.compile-outcome.ok').textContent()).toContain('add_one compiled')
    const client = pgServer.getPgClient()
    await client.connect()
    try {
      expect((await client.query('SELECT public.add_one(1) AS v')).rows[0]?.v).toBe(3)
    } finally {
      await client.end()
    }
  })
})
