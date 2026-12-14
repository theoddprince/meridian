import { existsSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type {
  BindValue,
  Cell,
  ColumnInfo,
  CompileError,
  ConstraintInfo,
  IndexInfo,
  ObjectKind,
  ObjectSource,
  QueryResult,
  SchemaInfo,
  SchemaObject,
  TableDetails
} from '../index'
import { sqlitePlan, type ExplainResult } from '../plan'
import {
  bool,
  checkConstraints,
  noMonitor,
  withoutTerminator,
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
    // table_xinfo also lists generated columns (hidden 2 = virtual, 3 = stored).
    const rows = this.all(`PRAGMA ${q(schema)}.table_xinfo(${q(table)})`).filter((r) => Number(r['hidden']) !== 1)
    const pkCount = rows.filter((r) => Number(r['pk']) > 0).length
    return rows.map((r, i) => {
      // A single INTEGER PRIMARY KEY is the rowid: never NULL (though PRAGMA reports notnull = 0) and
      // filled in automatically. Other SQLite primary-key columns really do accept NULL unless declared NOT NULL.
      const rowid = pkCount === 1 && Number(r['pk']) === 1 && str(r['type']).toUpperCase() === 'INTEGER'
      return {
        name: str(r['name']),
        dataType: str(r['type']) || 'ANY',
        nullable: !bool(r['notnull']) && !rowid,
        defaultValue: optStr(r['dflt_value']),
        primaryKey: Number(r['pk']) > 0,
        position: i + 1,
        identity: rowid,
        generated: Number(r['hidden']) >= 2
      }
    })
  }

  private masterSql(schema: string, name: string): string {
    return str(this.all(`SELECT sql FROM ${q(schema)}.sqlite_master WHERE name = ?`, [name])[0]?.['sql'])
  }

  async describeTable(schema: string, table: string): Promise<TableDetails> {
    const columns = await this.listColumns(schema, table)
    const constraints: ConstraintInfo[] = []
    const pk = this.all(`PRAGMA ${q(schema)}.table_info(${q(table)})`)
      .filter((r) => Number(r['pk']) > 0)
      .sort((a, b) => Number(a['pk']) - Number(b['pk']))
      .map((r) => str(r['name']))
    if (pk.length) constraints.push({ name: '', type: 'primary', columns: pk })

    const indexes: IndexInfo[] = []
    for (const ix of this.all(`PRAGMA ${q(schema)}.index_list(${q(table)})`)) {
      const name = str(ix['name'])
      const cols = this.all(`PRAGMA ${q(schema)}.index_xinfo(${q(name)})`)
        .filter((c) => bool(c['key']))
        .map((c) => optStr(c['name']) ?? '(expression)')
      const origin = str(ix['origin'])
      if (origin === 'u') constraints.push({ name, type: 'unique', columns: cols })
      indexes.push({
        name,
        columns: cols,
        unique: bool(ix['unique']),
        primary: origin === 'pk',
        type: bool(ix['partial']) ? 'partial' : undefined
      })
    }

    const fks = new Map<number, ConstraintInfo>()
    for (const r of this.all(`PRAGMA ${q(schema)}.foreign_key_list(${q(table)})`)) {
      const id = Number(r['id'])
      let fk = fks.get(id)
      if (!fk) {
        fk = {
          name: '',
          type: 'foreign',
          columns: [],
          refSchema: schema,
          refTable: str(r['table']),
          refColumns: [],
          onDelete: str(r['on_delete']),
          onUpdate: str(r['on_update'])
        }
        fks.set(id, fk)
      }
      fk.columns.push(str(r['from']))
      // "to" is NULL when the foreign key names only the table: it refers to that table's primary key.
      fk.refColumns?.push(optStr(r['to']) ?? '')
    }
    constraints.push(...fks.values())
    for (const c of checkConstraints(this.masterSql(schema, table))) {
      constraints.push({ name: c.name ?? '', type: 'check', columns: [], definition: c.definition })
    }
    return { columns, constraints, indexes }
  }

  async objectDdl(object: SchemaObject): Promise<string> {
    const own = this.masterSql(object.schema, object.name)
    if (!own) throw new Error(`${object.name} was not found`)
    const parts = [own]
    if (object.kind === 'table') {
      // Indexes and triggers that belong to the table; automatic indexes have no SQL.
      const rows = this.all(
        `SELECT sql FROM ${q(object.schema)}.sqlite_master
         WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name`,
        [object.name]
      )
      parts.push(...rows.map((r) => str(r['sql'])))
    }
    return parts.map((p) => `${p.trim()};`).join('\n\n')
  }

  async objectSource(object: SchemaObject): Promise<ObjectSource> {
    if (object.kind !== 'view' && object.kind !== 'trigger') {
      throw new Error(`SQLite has no editable source for ${object.kind}s`)
    }
    const word = object.kind.toUpperCase()
    let sql = this.masterSql(object.schema, object.name).trim()
    if (object.schema !== 'main') {
      // The stored text names the object without its database; qualify it so it is created in the same one.
      sql = sql.replace(
        /^(\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?!(?:"[^"]*"|\w+)\s*\.)/i,
        `$1${q(object.schema)}.`
      )
    }
    return {
      parts: [{ label: 'Source', text: `DROP ${word} IF EXISTS ${q(object.schema)}.${q(object.name)};\n\n${sql};\n` }],
      note: `SQLite cannot replace a ${object.kind} in place: Meridian drops it and creates it again in one transaction.`
    }
  }

  async compileErrors(): Promise<CompileError[]> {
    return []
  }

  async explain(sql: string, binds: BindValue[], analyze: boolean): Promise<ExplainResult> {
    if (analyze) throw new Error('SQLite can only show the estimated plan.')
    this.closeOpen()
    const rows = this.db
      .prepare(`EXPLAIN QUERY PLAN ${withoutTerminator(sql)}`)
      .all(...(sqliteArgs(binds) as never[])) as { id: number; parent: number; detail: string }[]
    const depth = new Map<number, number>()
    const raw = rows
      .map((r) => {
        const d = (depth.get(r.parent) ?? -1) + 1
        depth.set(r.id, d)
        return `${'  '.repeat(d)}${r.detail}`
      })
      .join('\n')
    return {
      plans: sqlitePlan(rows.map((r) => ({ id: Number(r.id), parent: Number(r.parent), detail: str(r.detail) }))),
      raw,
      analyzed: false
    }
  }

  listSessions = noMonitor
  killSession = noMonitor
  listLocks = noMonitor
  topStatements = noMonitor
  serverMetrics = noMonitor

  async close(): Promise<void> {
    this.closeOpen()
    this.db.close()
  }
}

const BUSY_TIMEOUT_MS = 5000

export const openSqlite: SessionFactory = async (config) => {
  const file = config.filePath?.trim()
  if (!file) throw new Error('SQLite database file is not set')
  if (file !== ':memory:' && !existsSync(file)) throw new Error(`SQLite database file not found: ${file}`)
  // Another program, or another session on the same file, may hold a lock for a moment:
  // wait for it like other SQLite tools do instead of failing with "database is locked".
  return new SqliteSession(new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS }))
}
