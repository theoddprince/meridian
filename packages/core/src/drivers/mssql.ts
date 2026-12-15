import sql from 'mssql'
import { qualifiedName, quoteIdent, tableDdl } from '../ddl'
import type {
  BindValue,
  ColumnInfo,
  CompileError,
  ConstraintInfo,
  IndexInfo,
  LockInfo,
  ObjectKind,
  ObjectSource,
  QueryColumn,
  QueryResult,
  DatabaseInfo,
  SchemaInfo,
  SchemaObject,
  ServerMetric,
  ServerSession,
  TableDetails,
  TopStatement
} from '../index'
import { mssqlPlan, type ExplainResult } from '../plan'
import {
  bool,
  DbError,
  errorMessage,
  kindOfType,
  optStr,
  str,
  StreamExecution,
  toCell,
  unsupportedKind,
  type DbSession,
  type Execution,
  type Row,
  type SessionFactory,
  withoutTerminator
} from './types'

interface MssqlColumn {
  name: string
  type?: { declaration?: string }
}

/** SQL Server reports the line within the batch. */
function mssqlError(e: unknown): unknown {
  const line = (e as { lineNumber?: number }).lineNumber
  const number = (e as { number?: number }).number
  const msg = errorMessage(e)
  if (typeof line !== 'number' || line < 1) return e
  return new DbError({ message: msg, line, code: number ? String(number) : undefined })
}

const OBJECT_TYPES: Partial<Record<ObjectKind, string[]>> = {
  table: ['U'],
  view: ['V'],
  procedure: ['P', 'PC'],
  function: ['FN', 'IF', 'TF', 'FS', 'FT'],
  sequence: ['SO']
}

const IDENT = String.raw`(?:\[(?:[^\]]|\]\])+\]|"[^"]+"|[\w@#$]+)`
/** The CREATE header of a module, after any leading comments, with its (possibly qualified) name. */
const MODULE_HEADER = new RegExp(
  String.raw`^((?:\s|--[^\n]*\n|/\*[\s\S]*?\*/)*)CREATE\s+(?:OR\s+ALTER\s+)?(PROC(?:EDURE)?|FUNCTION|VIEW|TRIGGER)\s+` +
    `${IDENT}(?:\\s*\\.\\s*${IDENT})?`,
  'i'
)

/** Turns a module's stored text into CREATE OR ALTER on its schema-qualified name. */
export function mssqlCreateOrAlter(definition: string, schema: string, name: string): string {
  return definition.replace(
    MODULE_HEADER,
    (_m, lead: string, kind: string) =>
      `${lead}CREATE OR ALTER ${kind.toUpperCase()} ${qualifiedName('mssql', schema, name)}`
  )
}

class MssqlSession implements DbSession {
  readonly engine = 'mssql' as const
  private exec: StreamExecution | null = null
  private current: sql.Request | null = null
  private finished: Promise<void> = Promise.resolve()
  private messages: string[] = []
  private inTransaction = false
  private autoCommit = true
  private lost = false
  private closing = false

  constructor(private readonly pool: sql.ConnectionPool) {}

  /** The server dropped the connection (KILL, a restart, the network): the pool opens a new one on next use. */
  connectionLost(): void {
    if (!this.closing) this.lost = true
  }

  /**
   * After a lost connection the next statement would run on a new one, which has none of the old one's
   * transaction or settings. Say so once, instead of carrying on as if nothing happened.
   */
  private async ready(): Promise<void> {
    if (!this.lost) return
    this.lost = false
    this.inTransaction = false
    if (!this.autoCommit)
      await this.pool
        .request()
        .batch('SET IMPLICIT_TRANSACTIONS ON')
        .catch(() => undefined)
    throw new DbError({
      message:
        'The server closed the connection (the session may have been ended), so Meridian has opened a new one. ' +
        'Any open transaction was rolled back and session settings were reset. Run the statement again.'
    })
  }

  async execute(text: string, binds: BindValue[]): Promise<Execution> {
    await this.closeOpen()
    await this.ready()
    const req = this.pool.request()
    req.stream = true
    req.arrayRowMode = true
    for (const b of binds) req.input(b.name.slice(1), b.value)
    let resolveFinished: () => void = () => undefined
    this.finished = new Promise((r) => (resolveFinished = r))
    const exec = new StreamExecution({
      pause: () => req.pause(),
      resume: () => req.resume(),
      abort: async () => {
        req.resume()
        req.cancel()
        await this.finished
      }
    })
    this.exec = exec
    this.current = req
    // SQL Server also reports a row count after each SELECT; that count is not an "affected rows" result.
    let afterRowset = false
    req.on('recordset', (cols: MssqlColumn[]) => {
      afterRowset = true
      const columns = cols.map((c): QueryColumn => {
        const type = c.type?.declaration
        return { name: c.name, type, kind: kindOfType(type) }
      })
      exec.push({ type: 'columns', columns })
    })
    req.on('row', (row: unknown[]) => exec.push({ type: 'row', row: row.map(toCell) }))
    req.on('rowsaffected', (n: number) => {
      if (afterRowset) afterRowset = false
      else exec.push({ type: 'count', rowsAffected: n })
    })
    req.on('info', (info: { message: string }) => this.messages.push(info.message))
    req.on('error', (err: unknown) => exec.push({ type: 'error', error: mssqlError(err) }))
    req.on('done', () => {
      exec.push({ type: 'end' })
      resolveFinished()
    })
    void req.query(text).catch((err: unknown) => {
      exec.push({ type: 'error', error: mssqlError(err) })
      resolveFinished()
    })
    return exec
  }

  private async closeOpen(): Promise<void> {
    const exec = this.exec
    this.exec = null
    this.current = null
    if (exec) await exec.close()
    await this.finished
    if (exec) await this.refreshTransaction()
  }

  private async refreshTransaction(): Promise<void> {
    if (this.lost) return
    const r = await this.pool
      .request()
      .query<Row>('SELECT @@TRANCOUNT AS n')
      .catch(() => null)
    if (r) this.inTransaction = Number(r.recordset[0]?.['n']) > 0
  }

  async cancel(): Promise<void> {
    this.current?.cancel()
  }

  async setAutoCommit(on: boolean): Promise<void> {
    await this.closeOpen()
    await this.ready()
    this.autoCommit = on
    // A batch, not a parameterised query: SET inside sp_executesql reverts when that call returns.
    await this.pool.request().batch(`SET IMPLICIT_TRANSACTIONS ${on ? 'OFF' : 'ON'}`)
  }

  async commit(): Promise<void> {
    await this.closeOpen()
    await this.all('IF @@TRANCOUNT > 0 COMMIT TRANSACTION')
    await this.refreshTransaction()
  }

  async rollback(): Promise<void> {
    await this.closeOpen()
    await this.all('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION')
    await this.refreshTransaction()
  }

  /** Answers from the last check while a result is still streaming, since the one connection is busy. */
  async transactionOpen(): Promise<boolean> {
    if (!this.exec || this.exec.finished) await this.refreshTransaction()
    return this.inTransaction
  }

  async takeMessages(): Promise<string[]> {
    const m = this.messages
    this.messages = []
    return m
  }

  /** Runs a statement with positional params bound as @p1, @p2, ... */
  private request(params: unknown[]): sql.Request {
    const req = this.pool.request()
    params.forEach((p, i) => req.input(`p${i + 1}`, p))
    return req
  }

  private async all(text: string, params: unknown[] = []): Promise<Row[]> {
    await this.ready()
    return (await this.request(params).query(text)).recordset as Row[]
  }

  async serverVersion(): Promise<string> {
    const v = str((await this.all('SELECT @@VERSION AS v'))[0]?.['v'])
    return v.split('\n')[0]?.trim() ?? v
  }

  async query(text: string, params: unknown[] = []): Promise<QueryResult> {
    const start = performance.now()
    const r = await this.request(params).query(text)
    const rs = r.recordset
    if (!rs) {
      return {
        columns: [],
        rows: [],
        rowsAffected: r.rowsAffected.reduce((a, b) => a + b, 0),
        elapsedMs: performance.now() - start
      }
    }
    const cols = Object.values(rs.columns).sort((a, b) => a.index - b.index)
    return {
      columns: cols.map((c) => ({ name: c.name })),
      rows: rs.map((row: Row) => cols.map((c) => row[c.name])),
      elapsedMs: performance.now() - start
    }
  }

  async listDatabases(): Promise<DatabaseInfo[]> {
    // Online databases this login may use; master, tempdb, model and msdb count as system databases.
    const rows = await this.all(`
      SELECT name,
             CASE WHEN name = DB_NAME() THEN 1 ELSE 0 END AS is_default,
             CASE WHEN database_id <= 4 THEN 1 ELSE 0 END AS is_system
      FROM sys.databases
      WHERE state = 0 AND HAS_DBACCESS(name) = 1
      ORDER BY name`)
    return rows.map((r) => ({ name: str(r['name']), isDefault: bool(r['is_default']), isSystem: bool(r['is_system']) }))
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    const rows = await this.all(`
      SELECT s.name,
             CASE WHEN s.name = SCHEMA_NAME() THEN 1 ELSE 0 END AS is_default,
             CASE WHEN s.name IN ('sys', 'INFORMATION_SCHEMA', 'guest') OR s.principal_id BETWEEN 16384 AND 16399
                  THEN 1 ELSE 0 END AS is_system
      FROM sys.schemas s ORDER BY s.name`)
    return rows.map((r) => ({ name: str(r['name']), isDefault: bool(r['is_default']), isSystem: bool(r['is_system']) }))
  }

  async listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
    const types = OBJECT_TYPES[kind]
    if (types) {
      const inList = types.map((t) => `'${t}'`).join(', ')
      const rows = await this.all(
        `SELECT o.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE s.name = @p1 AND o.type IN (${inList}) AND o.is_ms_shipped = 0 ORDER BY o.name`,
        [schema]
      )
      return rows.map((r) => ({ schema, kind, name: str(r['name']) }))
    }
    switch (kind) {
      case 'index': {
        const rows = await this.all(
          `SELECT i.name, t.name AS tbl FROM sys.indexes i
           JOIN sys.objects t ON t.object_id = i.object_id
           JOIN sys.schemas s ON s.schema_id = t.schema_id
           WHERE s.name = @p1 AND i.name IS NOT NULL AND t.is_ms_shipped = 0 AND t.type IN ('U', 'V')
           ORDER BY i.name`,
          [schema]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']), table: str(r['tbl']) }))
      }
      case 'trigger': {
        const rows = await this.all(
          `SELECT o.name, p.name AS tbl, CAST(t.is_disabled AS int) AS disabled FROM sys.triggers t
           JOIN sys.objects o ON o.object_id = t.object_id
           JOIN sys.objects p ON p.object_id = t.parent_id
           JOIN sys.schemas s ON s.schema_id = p.schema_id
           WHERE s.name = @p1 ORDER BY o.name`,
          [schema]
        )
        return rows.map((r) => ({
          schema,
          kind,
          name: str(r['name']),
          table: str(r['tbl']),
          status: bool(r['disabled']) ? 'disabled' : 'valid'
        }))
      }
      default:
        return unsupportedKind('mssql', kind)
    }
  }

  async listColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const rows = await this.all(
      `SELECT c.name,
              TYPE_NAME(c.user_type_id) +
                CASE
                  WHEN TYPE_NAME(c.user_type_id) IN ('varchar', 'char', 'varbinary', 'binary')
                    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')'
                  WHEN TYPE_NAME(c.user_type_id) IN ('nvarchar', 'nchar')
                    THEN '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')'
                  WHEN TYPE_NAME(c.user_type_id) IN ('decimal', 'numeric')
                    THEN '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')'
                  WHEN TYPE_NAME(c.user_type_id) IN ('datetime2', 'datetimeoffset', 'time') AND c.scale <> 7
                    THEN '(' + CAST(c.scale AS varchar(10)) + ')'
                  ELSE ''
                END AS data_type,
              c.is_nullable AS nullable,
              COALESCE(cc.definition, OBJECT_DEFINITION(c.default_object_id)) AS default_value,
              CASE WHEN EXISTS (
                SELECT 1 FROM sys.index_columns ic
                JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id
              ) THEN 1 ELSE 0 END AS primary_key,
              c.column_id AS position,
              CAST(c.is_identity AS int) AS is_identity,
              CAST(c.is_computed AS int) AS is_computed,
              CAST(ep.value AS nvarchar(4000)) AS comment
       FROM sys.columns c
       JOIN sys.objects o ON o.object_id = c.object_id
       JOIN sys.schemas s ON s.schema_id = o.schema_id
       LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN sys.extended_properties ep
         ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
       WHERE s.name = @p1 AND o.name = @p2
       ORDER BY c.column_id`,
      [schema, table]
    )
    return rows.map((r) => ({
      name: str(r['name']),
      dataType: str(r['data_type']),
      nullable: bool(r['nullable']),
      defaultValue: optStr(r['default_value']),
      primaryKey: bool(r['primary_key']),
      position: Number(r['position']),
      identity: bool(r['is_identity']),
      // Timestamp (rowversion) columns are filled in by the server too.
      generated: bool(r['is_computed']),
      comment: optStr(r['comment'])
    }))
  }

  async describeTable(schema: string, table: string): Promise<TableDetails> {
    const columns = await this.listColumns(schema, table)
    const params = [schema, table]
    const objectFilter = `o.object_id = OBJECT_ID(QUOTENAME(@p1) + '.' + QUOTENAME(@p2))`
    const keys = await this.all(
      `SELECT k.name, k.type, COL_NAME(ic.object_id, ic.column_id) AS col
       FROM sys.key_constraints k
       JOIN sys.objects o ON o.object_id = k.parent_object_id
       JOIN sys.index_columns ic ON ic.object_id = k.parent_object_id AND ic.index_id = k.unique_index_id
       WHERE ${objectFilter} AND ic.is_included_column = 0
       ORDER BY CASE k.type WHEN 'PK' THEN 0 ELSE 1 END, k.name, ic.key_ordinal`,
      params
    )
    const byName = new Map<string, ConstraintInfo>()
    for (const r of keys) {
      const name = str(r['name'])
      let k = byName.get(name)
      if (!k) {
        k = { name, type: str(r['type']).trim() === 'PK' ? 'primary' : 'unique', columns: [] }
        byName.set(name, k)
      }
      k.columns.push(str(r['col']))
    }
    const fks = await this.all(
      `SELECT f.name, COL_NAME(fc.parent_object_id, fc.parent_column_id) AS col,
              SCHEMA_NAME(rt.schema_id) AS ref_schema, rt.name AS ref_table,
              COL_NAME(fc.referenced_object_id, fc.referenced_column_id) AS ref_col,
              f.delete_referential_action_desc AS on_delete, f.update_referential_action_desc AS on_update
       FROM sys.foreign_keys f
       JOIN sys.objects o ON o.object_id = f.parent_object_id
       JOIN sys.foreign_key_columns fc ON fc.constraint_object_id = f.object_id
       JOIN sys.objects rt ON rt.object_id = f.referenced_object_id
       WHERE ${objectFilter}
       ORDER BY f.name, fc.constraint_column_id`,
      params
    )
    for (const r of fks) {
      const name = str(r['name'])
      let k = byName.get(name)
      if (!k) {
        k = {
          name,
          type: 'foreign',
          columns: [],
          refSchema: str(r['ref_schema']),
          refTable: str(r['ref_table']),
          refColumns: [],
          onDelete: str(r['on_delete']).replaceAll('_', ' '),
          onUpdate: str(r['on_update']).replaceAll('_', ' ')
        }
        byName.set(name, k)
      }
      k.columns.push(str(r['col']))
      k.refColumns?.push(str(r['ref_col']))
    }
    const checks = await this.all(
      `SELECT c.name, c.definition FROM sys.check_constraints c
       JOIN sys.objects o ON o.object_id = c.parent_object_id
       WHERE ${objectFilter} ORDER BY c.name`,
      params
    )
    const constraints = [...byName.values()]
    for (const r of checks) {
      // Stored as "([a]>(0))": drop the outer parentheses.
      const def = str(r['definition']).replace(/^\(([\s\S]*)\)$/, '$1')
      constraints.push({ name: str(r['name']), type: 'check', columns: [], definition: def })
    }

    const ixRows = await this.all(
      `SELECT i.name, i.type_desc, CAST(i.is_unique AS int) AS is_unique, CAST(i.is_primary_key AS int) AS is_pk,
              i.filter_definition, COL_NAME(ic.object_id, ic.column_id) AS col,
              CAST(ic.is_descending_key AS int) AS is_desc, CAST(ic.is_included_column AS int) AS is_included
       FROM sys.indexes i
       JOIN sys.objects o ON o.object_id = i.object_id
       LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       WHERE ${objectFilter} AND i.type > 0
       ORDER BY i.is_primary_key DESC, i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
      params
    )
    const ixMap = new Map<string, IndexInfo & { keys: string[]; include: string[]; filter: string | null }>()
    for (const r of ixRows) {
      const name = str(r['name'])
      let ix = ixMap.get(name)
      if (!ix) {
        const typeDesc = str(r['type_desc'])
        ix = {
          name,
          columns: [],
          unique: bool(r['is_unique']),
          primary: bool(r['is_pk']),
          type: typeDesc === 'NONCLUSTERED' ? undefined : typeDesc.replaceAll('_', ' '),
          keys: [],
          include: [],
          filter: optStr(r['filter_definition'])
        }
        ixMap.set(name, ix)
      }
      const col = optStr(r['col'])
      if (!col) continue
      if (bool(r['is_included'])) ix.include.push(quoteIdent(col, 'mssql'))
      else {
        ix.columns.push(col)
        ix.keys.push(`${quoteIdent(col, 'mssql')}${bool(r['is_desc']) ? ' DESC' : ''}`)
      }
    }
    const tableName = qualifiedName('mssql', schema, table)
    const indexes = [...ixMap.values()].map(({ keys, include, filter, ...ix }): IndexInfo => {
      const kind = ix.type ?? 'NONCLUSTERED'
      const cols = /COLUMNSTORE/.test(kind) && kind.startsWith('CLUSTERED') ? '' : ` (${keys.join(', ')})`
      let def = `CREATE ${ix.unique ? 'UNIQUE ' : ''}${kind} INDEX ${quoteIdent(ix.name, 'mssql')} ON ${tableName}${cols}`
      if (include.length) def += ` INCLUDE (${include.join(', ')})`
      if (filter) def += ` WHERE ${filter}`
      return { ...ix, definition: def }
    })
    const comment = await this.all(
      `SELECT CAST(ep.value AS nvarchar(4000)) AS c FROM sys.extended_properties ep
       JOIN sys.objects o ON o.object_id = ep.major_id
       WHERE ${objectFilter} AND ep.class = 1 AND ep.minor_id = 0 AND ep.name = 'MS_Description'`,
      params
    )
    return { columns, constraints, indexes, comment: optStr(comment[0]?.['c']) }
  }

  private async definition(o: SchemaObject): Promise<string> {
    const r = await this.all(`SELECT OBJECT_DEFINITION(OBJECT_ID(QUOTENAME(@p1) + '.' + QUOTENAME(@p2))) AS d`, [
      o.schema,
      o.name
    ])
    const d = optStr(r[0]?.['d'])
    if (d === null) {
      throw new Error(
        `The definition of ${o.schema}.${o.name} is not available: it may be encrypted, or your login lacks VIEW DEFINITION.`
      )
    }
    return d
  }

  async objectDdl(o: SchemaObject): Promise<string> {
    switch (o.kind) {
      case 'table':
        return tableDdl('mssql', o.schema, o.name, await this.describeTable(o.schema, o.name))
      case 'view':
      case 'procedure':
      case 'function':
      case 'trigger':
        return `${(await this.definition(o)).trim()}\n`
      case 'index': {
        if (!o.table) throw new Error('The index has no table')
        const ix = (await this.describeTable(o.schema, o.table)).indexes.find((i) => i.name === o.name)
        if (!ix) throw new Error(`${o.name} was not found`)
        return `${ix.definition};\n`
      }
      case 'sequence': {
        const r = (
          await this.all(
            `SELECT TYPE_NAME(q.user_type_id) AS type, CAST(q.start_value AS nvarchar(40)) AS start,
                    CAST(q.increment AS nvarchar(40)) AS inc, CAST(q.minimum_value AS nvarchar(40)) AS min,
                    CAST(q.maximum_value AS nvarchar(40)) AS max, CAST(q.is_cycling AS int) AS cycle,
                    CAST(q.cache_size AS nvarchar(40)) AS cache, CAST(q.is_cached AS int) AS cached
             FROM sys.sequences q WHERE q.object_id = OBJECT_ID(QUOTENAME(@p1) + '.' + QUOTENAME(@p2))`,
            [o.schema, o.name]
          )
        )[0]
        if (!r) throw new Error(`${o.name} was not found`)
        const cache = bool(r['cached']) ? (optStr(r['cache']) ? `CACHE ${str(r['cache'])}` : 'CACHE') : 'NO CACHE'
        return (
          `CREATE SEQUENCE ${qualifiedName('mssql', o.schema, o.name)}\n  AS ${str(r['type'])}\n` +
          `  START WITH ${str(r['start'])}\n  INCREMENT BY ${str(r['inc'])}\n  MINVALUE ${str(r['min'])}\n` +
          `  MAXVALUE ${str(r['max'])}\n  ${bool(r['cycle']) ? 'CYCLE' : 'NO CYCLE'}\n  ${cache};\n`
        )
      }
      default:
        return unsupportedKind('mssql', o.kind)
    }
  }

  async objectSource(o: SchemaObject): Promise<ObjectSource> {
    if (!['view', 'procedure', 'function', 'trigger'].includes(o.kind)) {
      throw new Error(`SQL Server has no editable source for ${o.kind}s`)
    }
    const text = mssqlCreateOrAlter((await this.definition(o)).trim(), o.schema, o.name)
    return { parts: [{ label: 'Source', text: `${text}\n` }] }
  }

  async compileErrors(): Promise<CompileError[]> {
    return []
  }

  async explain(text: string, binds: BindValue[], analyze: boolean): Promise<ExplainResult> {
    await this.closeOpen()
    await this.ready()
    const stmt = withoutTerminator(text)
    /** SHOWPLAN applies to batches only: a query sent as an RPC (sp_executesql) returns no plan. */
    const run = async (asBatch = false): Promise<sql.IResult<Row>> => {
      const req = this.pool.request()
      for (const b of binds) req.input(b.name.slice(1), b.value)
      try {
        return await (asBatch ? req.batch(stmt) : req.query(stmt))
      } catch (e) {
        throw mssqlError(e)
      }
    }
    /** Plan XML from every result set that holds one (the showplan column). */
    const plans = (r: sql.IResult<Row>): string[] =>
      (r.recordsets as unknown as Row[][]).flatMap((rs) =>
        rs.flatMap((row) =>
          Object.entries(row)
            .filter(([k]) => /showplan/i.test(k))
            .map(([, v]) => str(v))
        )
      )
    let xml: string[]
    if (analyze) {
      // STATISTICS XML runs the statement; undo its changes, keeping any transaction already open.
      await this.pool
        .request()
        .batch(
          'SET STATISTICS XML ON; IF @@TRANCOUNT > 0 SAVE TRANSACTION meridian_explain ELSE BEGIN TRANSACTION meridian_explain'
        )
      try {
        xml = plans(await run())
      } finally {
        await this.pool
          .request()
          .batch('SET STATISTICS XML OFF; IF XACT_STATE() <> 0 ROLLBACK TRANSACTION meridian_explain')
          .catch(() => undefined)
      }
    } else {
      // SHOWPLAN_XML must be the only statement in its batch.
      await this.pool.request().batch('SET SHOWPLAN_XML ON')
      try {
        xml = plans(await run(true))
      } finally {
        await this.pool
          .request()
          .batch('SET SHOWPLAN_XML OFF')
          .catch(() => undefined)
      }
    }
    if (!xml.length) throw new Error('SQL Server returned no plan for this statement.')
    return {
      plans: xml.flatMap(mssqlPlan),
      raw: xml.join('\n\n'),
      analyzed: analyze,
      note: analyze ? 'The statement ran to measure it; its changes were rolled back.' : undefined
    }
  }

  async listSessions(): Promise<ServerSession[]> {
    const rows = await this.all(`
      SELECT s.session_id, s.login_name, DB_NAME(s.database_id) AS db, s.program_name, s.host_name,
             c.client_net_address, COALESCE(r.status, s.status) AS state,
             r.wait_type, r.blocking_session_id, t.text AS sql_text,
             DATEDIFF_BIG(millisecond, COALESCE(r.start_time, s.last_request_start_time), SYSDATETIME()) AS ms,
             CASE WHEN s.session_id = @@SPID THEN 1 ELSE 0 END AS cur
      FROM sys.dm_exec_sessions s
      LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
      LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
      OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t
      WHERE s.is_user_process = 1
      ORDER BY s.session_id`)
    return rows.map((r) => {
      const blocker = Number(r['blocking_session_id'] ?? 0)
      return {
        id: str(r['session_id']),
        user: optStr(r['login_name']) ?? undefined,
        database: optStr(r['db']) ?? undefined,
        program: optStr(r['program_name']) || undefined,
        client: optStr(r['client_net_address']) ?? optStr(r['host_name']) ?? undefined,
        state: optStr(r['state']) ?? undefined,
        wait: optStr(r['wait_type']) ?? undefined,
        sql: optStr(r['sql_text']) ?? undefined,
        durationMs: r['ms'] === null ? undefined : Number(r['ms']),
        blockedBy: blocker > 0 ? [String(blocker)] : [],
        current: bool(r['cur'])
      }
    })
  }

  async killSession(id: string, what: 'query' | 'session'): Promise<void> {
    if (what === 'query')
      throw new Error('SQL Server cannot cancel another session’s statement; end the session instead.')
    if (!/^\d+$/.test(id)) throw new Error(`Not a SQL Server session id: ${id}`)
    await this.ready()
    await this.pool.request().batch(`KILL ${id}`)
  }

  async listLocks(): Promise<LockInfo[]> {
    const rows = await this.all(`
      SELECT l.request_session_id AS sid, l.resource_type, l.request_mode, l.request_status,
             CASE l.resource_type
               WHEN 'OBJECT' THEN OBJECT_SCHEMA_NAME(l.resource_associated_entity_id, l.resource_database_id) + '.' +
                                  OBJECT_NAME(l.resource_associated_entity_id, l.resource_database_id)
               WHEN 'DATABASE' THEN DB_NAME(l.resource_database_id)
               ELSE DB_NAME(l.resource_database_id) + ': ' + RTRIM(l.resource_description)
             END AS obj
      FROM sys.dm_tran_locks l
      WHERE l.request_session_id <> @@SPID AND NOT (l.resource_type = 'DATABASE' AND l.request_mode = 'S')
      ORDER BY CASE l.request_status WHEN 'GRANT' THEN 1 ELSE 0 END, l.request_session_id`)
    return rows.map((r) => ({
      sessionId: str(r['sid']),
      object: optStr(r['obj']) ?? undefined,
      type: str(r['resource_type']).toLowerCase(),
      mode: str(r['request_mode']),
      granted: str(r['request_status']) === 'GRANT'
    }))
  }

  async topStatements(limit: number): Promise<TopStatement[]> {
    const rows = await this.all(
      `SELECT TOP (@p1)
              SUBSTRING(t.text, qs.statement_start_offset / 2 + 1,
                (CASE qs.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE qs.statement_end_offset END
                  - qs.statement_start_offset) / 2 + 1) AS sql_text,
              qs.execution_count, qs.total_elapsed_time / 1000.0 AS total_ms,
              qs.total_elapsed_time / 1000.0 / NULLIF(qs.execution_count, 0) AS mean_ms, qs.total_rows
       FROM sys.dm_exec_query_stats qs
       CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) t
       ORDER BY qs.total_elapsed_time DESC`,
      [limit]
    )
    return rows.map((r) => ({
      sql: str(r['sql_text']).trim(),
      calls: Number(r['execution_count']),
      totalMs: Number(r['total_ms']),
      meanMs: r['mean_ms'] === null ? null : Number(r['mean_ms']),
      rows: r['total_rows'] === null ? null : Number(r['total_rows'])
    }))
  }

  async serverMetrics(): Promise<ServerMetric[]> {
    const rows = await this.all(`
      SELECT RTRIM(counter_name) AS name, cntr_value FROM sys.dm_os_performance_counters
      WHERE (object_name LIKE '%SQL Statistics%' AND counter_name IN ('Batch Requests/sec', 'SQL Compilations/sec'))
         OR (object_name LIKE '%General Statistics%' AND counter_name = 'User Connections')
         OR (object_name LIKE '%Buffer Manager%' AND counter_name IN ('Page life expectancy', 'Page reads/sec', 'Page lookups/sec'))
         OR (object_name LIKE '%:Databases%' AND counter_name = 'Transactions/sec' AND instance_name = '_Total')
         OR (object_name LIKE '%:Locks%' AND counter_name = 'Lock Waits/sec' AND instance_name = '_Total')
      UNION ALL
      SELECT 'Active requests', COUNT(*) FROM sys.dm_exec_requests r
      JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.is_user_process = 1`)
    const v = new Map(rows.map((r) => [str(r['name']), Number(str(r['cntr_value']))]))
    const m = (name: string, label: string, kind: ServerMetric['kind']): ServerMetric => ({
      key: name,
      label,
      value: v.get(name) ?? 0,
      kind
    })
    // The "/sec" counters are cumulative: the dashboard turns them into rates.
    return [
      m('User Connections', 'Sessions', 'gauge'),
      m('Active requests', 'Active requests', 'gauge'),
      m('Batch Requests/sec', 'Batches', 'counter'),
      m('Transactions/sec', 'Transactions', 'counter'),
      m('SQL Compilations/sec', 'Compilations', 'counter'),
      m('Lock Waits/sec', 'Lock waits', 'counter'),
      m('Page lookups/sec', 'Page lookups', 'counter'),
      m('Page reads/sec', 'Page reads from disk', 'counter'),
      m('Page life expectancy', 'Page life expectancy (s)', 'gauge')
    ]
  }

  async close(): Promise<void> {
    this.closing = true
    await this.closeOpen().catch(() => undefined)
    await this.pool.close()
  }
}

export const openMssql: SessionFactory = async (config, secrets) => {
  const ssl = config.ssl?.mode ?? 'require'
  const instanceName = config.mssql?.instanceName?.trim() || undefined
  let onLost = (): void => undefined
  const pool = new sql.ConnectionPool({
    server: config.host || 'localhost',
    // A named instance is resolved through SQL Browser, so the port must not be fixed.
    port: instanceName ? undefined : config.port || 1433,
    database: config.database || undefined,
    user: config.user || undefined,
    password: secrets.password,
    connectionTimeout: 15_000,
    requestTimeout: 0,
    // One connection per session, kept open: session settings and open transactions live on it.
    pool: { min: 1, max: 1, idleTimeoutMillis: 2_147_483_647 },
    options: {
      appName: 'Meridian SQL',
      instanceName,
      encrypt: ssl !== 'disable',
      trustServerCertificate: ssl === 'require' || Boolean(config.mssql?.trustServerCertificate)
    },
    // tedious reports a connection the server dropped as an 'error' on it (a deliberate close does not).
    beforeConnect: (conn) => conn.on('error', () => onLost())
  })
  pool.on('error', () => undefined)
  await pool.connect()
  const session = new MssqlSession(pool)
  onLost = () => session.connectionLost()
  return session
}
