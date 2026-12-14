import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { openSession, testConnection } from '../index'
import { driverSuite } from './driver-suite'

const dir = mkdtempSync(join(tmpdir(), 'meridian-sqlite-'))
const file = join(dir, 'test.db')
new DatabaseSync(file).close()

afterAll(() => rmSync(dir, { recursive: true, force: true }))

driverSuite('SQLite', () => ({
  config: { id: 't', name: 't', engine: 'sqlite', environment: 'dev', savePassword: false, filePath: file },
  secrets: {},
  schema: 'main',
  setup: [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, email TEXT DEFAULT 'none')",
    'CREATE VIEW v_customers AS SELECT id, name FROM customers',
    'CREATE INDEX ix_customers_name ON customers(name)',
    "CREATE TRIGGER trg_customers AFTER INSERT ON customers BEGIN UPDATE customers SET email = 'none' WHERE email IS NULL; END"
  ],
  table: 'customers',
  columns: { pk: 'id', notNull: 'name', withDefault: 'email', notNullType: /varchar\(100\)/i },
  objects: { table: 'customers', view: 'v_customers', index: 'ix_customers_name', trigger: 'trg_customers' },
  indexName: 'ix_customers_name',
  selectOne: 'SELECT 1 AS one',
  exec: {
    series: (n) =>
      `WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < ${n}) SELECT CAST(n AS INTEGER) AS n FROM s`,
    bind: { sql: 'SELECT :v AS v', name: ':v' },
    table: 'customers',
    badSql: 'SELECT * FROM missing_table'
  }
}))

describe('SQLite connection errors', () => {
  it('refuses a missing file instead of silently creating one', async () => {
    const r = await testConnection(
      { id: 'x', name: 'x', engine: 'sqlite', environment: 'dev', savePassword: false, filePath: join(dir, 'nope.db') },
      {}
    )
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not found/)
  })
})

describe('SQLite nullability', () => {
  it('treats a lone INTEGER PRIMARY KEY (rowid alias) as NOT NULL but not other PK columns', async () => {
    const f = join(dir, 'pk.db')
    const db = new DatabaseSync(f)
    db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY, x TEXT); CREATE TABLE b (code TEXT PRIMARY KEY, y TEXT)')
    db.close()
    const s = await openSession(
      { id: 'p', name: 'p', engine: 'sqlite', environment: 'dev', savePassword: false, filePath: f },
      {}
    )
    expect((await s.listColumns('main', 'a')).find((c) => c.name === 'id')?.nullable).toBe(false)
    expect((await s.listColumns('main', 'b')).find((c) => c.name === 'code')?.nullable).toBe(true)
    await s.close()
  })
})
