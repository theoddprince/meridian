import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ColumnInfo, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import { bool, optStr, str, unsupportedKind, type DbSession, type Row, type SessionFactory } from './types'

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
  constructor(private readonly db: DatabaseSync) {}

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
    this.db.close()
  }
}

export const openSqlite: SessionFactory = async (config) => {
  const file = config.filePath?.trim()
  if (!file) throw new Error('SQLite database file is not set')
  if (file !== ':memory:' && !existsSync(file)) throw new Error(`SQLite database file not found: ${file}`)
  return new SqliteSession(new DatabaseSync(file))
}
