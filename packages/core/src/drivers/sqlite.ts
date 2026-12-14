import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { BindValue, Cell, ColumnInfo, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import {
  bool,
  kindOfType,
  optStr,
  str,
  toCell,
  unsupportedKind,
  type DbSession,
  type Execution,
  type RawResult,
  type Row,
  type SessionFactory
} from './types'

/** Statements that manage transactions themselves or cannot run inside one. */
const NO_IMPLICIT_BEGIN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|PRAGMA|ATTACH|DETACH)\b/i

/** Named placeholders bind by bare name; "?" and "?NNN" bind by position. */
function sqliteArgs(binds: BindValue[]): unknown[] {
  const named: Record<string, unknown> = {}
  const positional: unknown[] = []
  let hasNamed = false
  for (const b of binds) {
    if (b.name.startsWith('?')) positional[Number(b.name.slice(1)) - 1] = b.value
    else {
      named[b.name.slice(1)] = b.value
      hasNamed = true
    }
  }
  for (let i = 0; i < positional.length; i++) if (positional[i] === undefined) positional[i] = null
  return hasNamed ? [named, ...positional] : positional
}

/** Quotes an identifier for SQLite. */
const q = (id: string): string => `"${id.replaceAll('"', '""')}"`

const SQLITE_TYPES: Partial<Record<ObjectKind, string>> = {
  table: 'table',
  view: 'view',
  index: 'index',
  trigger: 'trigger'
}

class SqliteSession implements DbSession {
  readonly engine = 'sqlite' as const
  private autoCommit = true
  private open: Iterator<unknown> | null = null

  constructor(private readonly db: DatabaseSync) {}

  async execute(sql: string, binds: BindValue[]): Promise<Execution> {
    this.closeOpen()
    if (!this.autoCommit && !this.db.isTransaction && !NO_IMPLICIT_BEGIN.test(sql)) this.db.exec('BEGIN')
    const stmt: StatementSync = this.db.prepare(sql)
    const args = sqliteArgs(binds) as never[]
    const cols = stmt.columns()
    let result: RawResult
    if (cols.length === 0) {
      const r = stmt.run(...args)
      result = { rowsAffected: Number(r.changes) }
    } else {
      stmt.setReturnArrays(true)
      const it = stmt.iterate(...args) as Iterator<unknown[]>
      this.open = it
      let done = false
      let first = true
      const columns = cols.map((c) => ({
        name: c.name,
        type: c.type ?? undefined,
        kind: kindOfType(c.type ?? undefined)
      }))
      result = {
        columns,
        fetch: async (n) => {
          const rows: Cell[][] = []
          while (!done && rows.length < n) {
            const r = it.next()
            if (r.done) {
              done = true
              if (this.open === it) this.open = null
            } else rows.push(r.value.map(toCell))
          }
          // Expressions have no declared type; judge them by the first page of values.
          if (first) {
            first = false
            columns.forEach((c, i) => {
              if (c.kind !== 'other') return
              const values = rows.map((r) => r[i]).filter((v) => v !== null)
              if (values.length && values.every((v) => typeof v === 'number')) c.kind = 'number'
              else if (values.length && values.every((v) => typeof v === 'string' && v.startsWith('0x')))
                c.kind = 'binary'
            })
          }
          return rows
        }
      }
    }
    let given = false
    return {
      next: async () => {
        if (given) return null
        given = true
        return result
      },
      close: async () => this.closeOpen()
    }
  }

  private closeOpen(): void {
    this.open?.return?.()
    this.open = null
  }

  /** SQLite runs in-process and synchronously; a running statement cannot be interrupted. */
  async cancel(): Promise<void> {}

  async setAutoCommit(on: boolean): Promise<void> {
    this.autoCommit = on
  }

  async commit(): Promise<void> {
    this.closeOpen()
    if (this.db.isTransaction) this.db.exec('COMMIT')
  }

  async rollback(): Promise<void> {
    this.closeOpen()
    if (this.db.isTransaction) this.db.exec('ROLLBACK')
  }

  async transactionOpen(): Promise<boolean> {
    return this.db.isTransaction
  }

  async takeMessages(): Promise<string[]> {
    return []
  }

  private all(sql: string, params: unknown[] = []): Row[] {
    return this.db.prepare(sql).all(...(params as never[])) as Row[]
  }

  async serverVersion(): Promise<string> {
    return `SQLite ${str(this.all('SELECT sqlite_version() AS v')[0]?.['v'])}`
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const start = performance.now()
    const stmt = this.db.prepare(sql)
    const cols = stmt.columns()
    if (cols.length === 0) {
      const r = stmt.run(...(params as never[]))
      return { columns: [], rows: [], rowsAffected: Number(r.changes), elapsedMs: performance.now() - start }
    }
    stmt.setReturnArrays(true)
    const rows = stmt.all(...(params as never[])) as unknown as unknown[][]
    return { columns: cols.map((c) => ({ name: c.name })), rows, elapsedMs: performance.now() - start }
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    return this.all('PRAGMA database_list')
      .filter((r) => str(r['name']) !== 'temp')
      .map((r) => ({ name: str(r['name']), isDefault: str(r['name']) === 'main', isSystem: false }))
  }

  async listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
    const type = SQLITE_TYPES[kind] ?? unsupportedKind('sqlite', kind)
    return this.all(
      `SELECT name, tbl_name FROM ${q(schema)}.sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`,
      [type]
    ).map((r) => ({
      schema,
      kind,
      name: str(r['name']),
      table: kind === 'index' || kind === 'trigger' ? str(r['tbl_name']) : undefined
    }))
  }

  async listColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const rows = this.all(`PRAGMA ${q(schema)}.table_info(${q(table)})`)
    const pkCount = rows.filter((r) => Number(r['pk']) > 0).length
    return rows.map((r) => ({
      name: str(r['name']),
      dataType: str(r['type']) || 'ANY',
      // A single INTEGER PRIMARY KEY is the rowid and can never be NULL, though PRAGMA reports notnull = 0.
      // Other SQLite primary-key columns really do accept NULL unless declared NOT NULL.
      nullable:
        !bool(r['notnull']) && !(pkCount === 1 && Number(r['pk']) === 1 && str(r['type']).toUpperCase() === 'INTEGER'),
      defaultValue: optStr(r['dflt_value']),
      primaryKey: Number(r['pk']) > 0,
      position: Number(r['cid']) + 1
    }))
  }

  async close(): Promise<void> {
    this.closeOpen()
    this.db.close()
  }
}

export const openSqlite: SessionFactory = async (config) => {
  const file = config.filePath?.trim()
  if (!file) throw new Error('SQLite database file is not set')
  if (file !== ':memory:' && !existsSync(file)) throw new Error(`SQLite database file not found: ${file}`)
  return new SqliteSession(new DatabaseSync(file))
}
