import mysql from 'mysql2/promise'
import { createIndexSql, qualifiedName, quoteIdent } from '../ddl'
import type {
  BindValue,
  ColumnInfo,
  CompileError,
  ConstraintInfo,
  IndexInfo,
  LockInfo,
  ObjectKind,
  ObjectSource,
  PlanNode,
  QueryColumn,
  QueryResult,
  SchemaInfo,
  SchemaObject,
  ServerMetric,
  ServerSession,
  TableDetails,
  TopStatement
} from '../index'
import { mysqlJsonPlan, mysqlTreePlan, type ExplainResult } from '../plan'
import { tlsOptions } from './tls'
import {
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

const SYSTEM_SCHEMAS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys'])
const SERVER_STATUS_IN_TRANS = 1
const BINARY_CHARSET = 63

/** Protocol column type codes to SQL type names. */
const TYPE_NAMES: Record<number, string> = {
  0: 'decimal',
  1: 'tinyint',
  2: 'smallint',
  3: 'int',
  4: 'float',
  5: 'double',
  6: 'null',
  7: 'timestamp',
  8: 'bigint',
  9: 'mediumint',
  10: 'date',
  11: 'time',
  12: 'datetime',
  13: 'year',
  14: 'date',
  15: 'varchar',
  16: 'bit',
  245: 'json',
  246: 'decimal',
  247: 'enum',
  248: 'set',
  249: 'tinyblob',
  250: 'mediumblob',
  251: 'longblob',
  252: 'blob',
  253: 'varchar',
  254: 'char',
  255: 'geometry'
}

interface FieldPacket {
  name: string
  columnType?: number
  type?: number
  characterSet?: number
}

const allNodes = (nodes: PlanNode[]): PlanNode[] => nodes.flatMap((n) => [n, ...allNodes(n.children)])

function columnOf(f: FieldPacket): QueryColumn {
  const code = f.columnType ?? f.type ?? -1
  let type = TYPE_NAMES[code] ?? String(code)
  // BLOB and TEXT share type codes; the binary character set tells them apart.
  if (/blob$/.test(type) && f.characterSet !== BINARY_CHARSET) type = type.replace('blob', 'text')
  if (type === 'varchar' && f.characterSet === BINARY_CHARSET) type = 'varbinary'
  else if (type === 'char' && f.characterSet === BINARY_CHARSET) type = 'binary'
  return { name: f.name, type, kind: kindOfType(type) }
}

/** MySQL reports syntax errors as "... at line N". */
function mysqlError(e: unknown): unknown {
  const msg = errorMessage(e)
  const m = /at line (\d+)\s*$/.exec(msg)
  if (!m) return e
  return new DbError({ message: msg, line: Number(m[1]), code: (e as { code?: string }).code })
}

/** The callback-style connection underneath mysql2/promise, which can stream and pause. */
interface CoreConnection {
  threadId: number
  serverStatus: number
  on(event: 'error', listener: (err: unknown) => void): void
  removeListener(event: 'error', listener: (err: unknown) => void): void
  pause(): void
  resume(): void
  query(options: { sql: string; values?: unknown[]; rowsAsArray: boolean }): CoreQuery
}

interface CoreQuery {
  /** `fields` is undefined for a statement that returns no rows. */
  on(event: 'fields', listener: (fields: FieldPacket[] | undefined) => void): CoreQuery
  on(event: 'result', listener: (row: unknown) => void): CoreQuery
  on(event: 'error', listener: (err: unknown) => void): CoreQuery
  on(event: 'end', listener: () => void): CoreQuery
}

class MysqlSession implements DbSession {
  readonly engine = 'mysql' as const
  private exec: StreamExecution | null = null
  private finished: Promise<void> = Promise.resolve()
  private inTransaction = false

  constructor(
    private readonly conn: mysql.Connection,
    private readonly connect: () => Promise<mysql.Connection>
  ) {}

  private get core(): CoreConnection {
    return (this.conn as unknown as { connection: CoreConnection }).connection
  }

  async execute(sql: string, binds: BindValue[]): Promise<Execution> {
    await this.closeOpen()
    const values = binds.map((b) => b.value)
    const core = this.core
    let resolveFinished: () => void = () => undefined
    this.finished = new Promise((r) => (resolveFinished = r))
    const exec = new StreamExecution({
      pause: () => core.pause(),
      resume: () => core.resume(),
      abort: async () => {
        core.resume()
        await this.killQuery()
        await this.finished
      }
    })
    this.exec = exec
    // A streamed query has no callback, so mysql2 reports a lost or closed connection only on the
    // connection itself: without this the statement would wait forever for rows that never come.
    const onConnectionError = (err: unknown): void => {
      core.removeListener('error', onConnectionError)
      exec.push({ type: 'error', error: err })
      resolveFinished()
    }
    core.on('error', onConnectionError)
    core
      .query({ sql, values, rowsAsArray: true })
      // mysql2 also emits 'fields' (with none) for a statement that returns no rows. A throw here would
      // happen inside its packet handling, which treats it as fatal and closes the connection.
      .on('fields', (fields) => {
        if (fields) exec.push({ type: 'columns', columns: fields.map(columnOf) })
      })
      .on('result', (row) => {
        if (Array.isArray(row)) exec.push({ type: 'row', row: row.map(toCell) })
        else exec.push({ type: 'count', rowsAffected: Number((row as { affectedRows?: number }).affectedRows ?? 0) })
      })
      .on('error', (err) => {
        core.removeListener('error', onConnectionError)
        exec.push({ type: 'error', error: mysqlError(err) })
        resolveFinished()
      })
      .on('end', () => {
        core.removeListener('error', onConnectionError)
        this.inTransaction = Boolean(core.serverStatus & SERVER_STATUS_IN_TRANS)
        exec.push({ type: 'end' })
        resolveFinished()
      })
    return exec
  }

  private async closeOpen(): Promise<void> {
    const exec = this.exec
    this.exec = null
    if (exec) await exec.close()
    await this.finished
  }

  /** Stops the running statement from a second connection, as MySQL requires. */
  private async killQuery(): Promise<void> {
    const side = await this.connect()
    try {
      await side.query(`KILL QUERY ${Number(this.conn.threadId)}`)
    } finally {
      await side.end().catch(() => undefined)
    }
  }

  async cancel(): Promise<void> {
    if (this.exec && !this.exec.finished) await this.killQuery()
  }

  async setAutoCommit(on: boolean): Promise<void> {
    await this.closeOpen()
    await this.conn.query(`SET autocommit = ${on ? 1 : 0}`)
    this.inTransaction = Boolean(this.core.serverStatus & SERVER_STATUS_IN_TRANS)
  }

  async commit(): Promise<void> {
    await this.closeOpen()
    await this.conn.commit()
    this.inTransaction = false
  }

  async rollback(): Promise<void> {
    await this.closeOpen()
    await this.conn.rollback()
    this.inTransaction = false
  }

  async transactionOpen(): Promise<boolean> {
    return this.inTransaction
  }

  async takeMessages(): Promise<string[]> {
    return []
  }

  private async all(sql: string, params: unknown[] = []): Promise<Row[]> {
    const [rows] = await this.conn.query(sql, params)
    return rows as Row[]
  }

  async serverVersion(): Promise<string> {
    const v = str((await this.all('SELECT VERSION() AS v'))[0]?.['v'])
    return v.toLowerCase().includes('mariadb') ? `MariaDB ${v}` : `MySQL ${v}`
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const start = performance.now()
    const [result, fields] = await this.conn.query({ sql, rowsAsArray: true }, params)
    if (!Array.isArray(result)) {
      return { columns: [], rows: [], rowsAffected: result.affectedRows, elapsedMs: performance.now() - start }
    }
    return {
      columns: (fields ?? []).map((f) => ({ name: f.name })),
      rows: result as unknown[][],
      elapsedMs: performance.now() - start
    }
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    const current = str((await this.all('SELECT DATABASE() AS db'))[0]?.['db'])
    const rows = await this.all('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY 1')
    return rows.map((r) => {
      const name = str(r['name'])
      return { name, isDefault: name === current, isSystem: SYSTEM_SCHEMAS.has(name.toLowerCase()) }
    })
  }

  async listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
    switch (kind) {
      case 'table':
      case 'view': {
        const types = kind === 'view' ? ['VIEW'] : ['BASE TABLE', 'SYSTEM VERSIONED']
        const rows = await this.all(
          'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN (?) ORDER BY 1',
          [schema, types]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']) }))
      }
      case 'index': {
        const rows = await this.all(
          `SELECT DISTINCT INDEX_NAME AS name, TABLE_NAME AS tbl FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA = ? ORDER BY 2, 1`,
          [schema]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']), table: str(r['tbl']) }))
      }
      case 'procedure':
      case 'function': {
        const rows = await this.all(
          `SELECT ROUTINE_NAME AS name FROM information_schema.ROUTINES
           WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = ? ORDER BY 1`,
          [schema, kind.toUpperCase()]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']) }))
      }
      case 'trigger': {
        const rows = await this.all(
          `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl FROM information_schema.TRIGGERS
           WHERE TRIGGER_SCHEMA = ? ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']), table: str(r['tbl']) }))
      }
      default:
        return unsupportedKind('mysql', kind)
    }
  }

  async listColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const rows = await this.all(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS data_type, IS_NULLABLE AS nullable,
              COLUMN_DEFAULT AS default_value, COLUMN_KEY AS col_key, ORDINAL_POSITION AS position,
              EXTRA AS extra, GENERATION_EXPRESSION AS gen, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [schema, table]
    )
    return rows.map((r) => {
      const extra = str(r['extra']).toLowerCase()
      const generated = extra.includes('generated') && Boolean(str(r['gen']))
      return {
        name: str(r['name']),
        dataType: str(r['data_type']),
        nullable: str(r['nullable']) === 'YES',
        // A generated column's expression travels in the default, as the DDL builder expects.
        defaultValue: generated ? str(r['gen']) : optStr(r['default_value']),
        primaryKey: str(r['col_key']) === 'PRI',
        position: Number(r['position']),
        identity: extra.includes('auto_increment'),
        generated,
        comment: str(r['comment']) || null
      }
    })
  }

  async describeTable(schema: string, table: string): Promise<TableDetails> {
    const columns = await this.listColumns(schema, table)
    const keyRows = await this.all(
      `SELECT tc.CONSTRAINT_NAME AS name, tc.CONSTRAINT_TYPE AS type, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_SCHEMA AS ref_schema, k.REFERENCED_TABLE_NAME AS ref_table,
              k.REFERENCED_COLUMN_NAME AS ref_col, rc.UPDATE_RULE AS on_update, rc.DELETE_RULE AS on_delete
       FROM information_schema.TABLE_CONSTRAINTS tc
       JOIN information_schema.KEY_COLUMN_USAGE k
         ON k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
        AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME
       LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
         ON rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
        AND rc.TABLE_NAME = tc.TABLE_NAME
       WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ?
         AND tc.CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
       ORDER BY FIELD(tc.CONSTRAINT_TYPE, 'PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY'), tc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [schema, table]
    )
    const TYPE: Record<string, ConstraintInfo['type']> = {
      'PRIMARY KEY': 'primary',
      UNIQUE: 'unique',
      'FOREIGN KEY': 'foreign'
    }
    const byName = new Map<string, ConstraintInfo>()
    for (const r of keyRows) {
      const name = str(r['name'])
      let k = byName.get(name)
      if (!k) {
        const type = TYPE[str(r['type'])] ?? 'unique'
        k = { name, type, columns: [] }
        if (type === 'foreign') {
          k.refSchema = str(r['ref_schema'])
          k.refTable = str(r['ref_table'])
          k.refColumns = []
          k.onDelete = str(r['on_delete']) || undefined
          k.onUpdate = str(r['on_update']) || undefined
        }
        byName.set(name, k)
      }
      k.columns.push(str(r['col']))
      if (k.type === 'foreign') k.refColumns?.push(str(r['ref_col']))
    }
    const constraints = [...byName.values()]
    // CHECK constraints: MySQL 8.0.16+ and MariaDB 10.2+. Older servers have no such table.
    try {
      const checks = await this.all(
        `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS def
         FROM information_schema.TABLE_CONSTRAINTS tc
         JOIN information_schema.CHECK_CONSTRAINTS cc
           ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'
         ORDER BY 1`,
        [schema, table]
      )
      for (const r of checks) {
        constraints.push({ name: str(r['name']), type: 'check', columns: [], definition: str(r['def']) })
      }
    } catch {
      // no CHECK_CONSTRAINTS on this server
    }

    const stats = await this.all(
      `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col, INDEX_TYPE AS type,
              SUB_PART AS sub_part
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
      [schema, table]
    )
    const indexes = new Map<string, IndexInfo>()
    for (const r of stats) {
      const name = str(r['name'])
      let ix = indexes.get(name)
      if (!ix) {
        const type = str(r['type'])
        ix = {
          name,
          columns: [],
          unique: Number(r['non_unique']) === 0,
          primary: name === 'PRIMARY',
          type: type && type !== 'BTREE' ? type : undefined
        }
        indexes.set(name, ix)
      }
      const col = optStr(r['col'])
      const sub = optStr(r['sub_part'])
      ix.columns.push(col ? (sub ? `${quoteIdent(col, 'mysql')}(${sub})` : col) : '(expression)')
    }
    const comment = await this.all(
      'SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [schema, table]
    )
    return { columns, constraints, indexes: [...indexes.values()], comment: str(comment[0]?.['c']) || null }
  }

  /** SHOW CREATE … for an object; the statement is in the column the server names after the kind. */
  private async showCreate(word: string, o: SchemaObject): Promise<string> {
    const [rows] = await this.conn.query(`SHOW CREATE ${word} ${qualifiedName('mysql', o.schema, o.name)}`)
    const row = (rows as Row[])[0] ?? {}
    const key = Object.keys(row).find((k) => /^create /i.test(k) || k === 'SQL Original Statement')
    const text = key ? optStr(row[key]) : null
    if (!text) {
      throw new Error(
        `The server did not return the definition of ${o.name}. Your account may lack the privilege to read it.`
      )
    }
    return text
  }

  async objectDdl(o: SchemaObject): Promise<string> {
    switch (o.kind) {
      case 'table':
      case 'view':
      case 'procedure':
      case 'function':
      case 'trigger':
        return `${(await this.showCreate(o.kind.toUpperCase(), o)).trimEnd()};\n`
      case 'index': {
        if (!o.table) throw new Error('The index has no table')
        const ix = (await this.describeTable(o.schema, o.table)).indexes.find((i) => i.name === o.name)
        if (!ix) throw new Error(`${o.name} was not found`)
        if (ix.primary) {
          return `ALTER TABLE ${qualifiedName('mysql', o.schema, o.table)} ADD PRIMARY KEY (${ix.columns
            .map((c) => (c.includes('(') ? c : quoteIdent(c, 'mysql')))
            .join(', ')});\n`
        }
        return `${createIndexSql('mysql', o.schema, o.table, ix)};\n`
      }
      default:
        return unsupportedKind('mysql', o.kind)
    }
  }

  async objectSource(o: SchemaObject): Promise<ObjectSource> {
    // Unqualified names in the stored text resolve against the object's own database.
    const setup = [`USE ${quoteIdent(o.schema, 'mysql')}`]
    const name = qualifiedName('mysql', o.schema, o.name)
    switch (o.kind) {
      case 'view': {
        const text = (await this.showCreate('VIEW', o)).replace(
          /^\s*CREATE\s+(OR\s+REPLACE\s+)?/i,
          'CREATE OR REPLACE '
        )
        return { setup, parts: [{ label: 'Source', text: `${text.trimEnd()};\n` }] }
      }
      case 'procedure':
      case 'function':
      case 'trigger': {
        const word = o.kind.toUpperCase()
        const text = await this.showCreate(word, o)
        return {
          setup,
          parts: [{ label: 'Source', text: `DROP ${word} IF EXISTS ${name};\n\n${text.trimEnd()};\n` }],
          note:
            `MySQL cannot replace a ${o.kind} in place, and it commits each DDL statement at once: Meridian drops the ` +
            `${o.kind} and creates it again. If the new version fails, the ${o.kind} is gone until you fix the error and compile again.`
        }
      }
      default:
        throw new Error(`MySQL has no editable source for ${o.kind}s`)
    }
  }

  async compileErrors(): Promise<CompileError[]> {
    return []
  }

  async explain(sql: string, binds: BindValue[], analyze: boolean): Promise<ExplainResult> {
    await this.closeOpen()
    const values: unknown[] = []
    for (const b of binds) values[Number(b.name.slice(1)) - 1] = b.value ?? null
    const stmt = withoutTerminator(sql)
    const first = async (text: string): Promise<string> => {
      try {
        const [rows] = await this.conn.query({ sql: text, rowsAsArray: true }, values)
        return str((rows as unknown[][])[0]?.[0])
      } catch (e) {
        throw mysqlError(e)
      }
    }
    if (analyze) {
      // EXPLAIN ANALYZE runs the statement; undo its changes, keeping any transaction already open.
      const inTx = this.inTransaction || (this.core.serverStatus & SERVER_STATUS_IN_TRANS) !== 0
      await this.conn.query(inTx ? 'SAVEPOINT meridian_explain' : 'START TRANSACTION')
      let text: string
      try {
        text = await first(`EXPLAIN ANALYZE ${stmt}`)
      } catch (e) {
        if (
          (e as { code?: string }).code === 'ER_PARSE_ERROR' &&
          /^EXPLAIN ANALYZE/i.test(String((e as Error).message ?? ''))
        ) {
          throw new Error('EXPLAIN ANALYZE needs MySQL 8.0.18 or later.', { cause: e })
        }
        throw e
      } finally {
        await this.conn.query(inTx ? 'ROLLBACK TO SAVEPOINT meridian_explain' : 'ROLLBACK').catch(() => undefined)
      }
      return {
        plans: mysqlTreePlan(text),
        raw: text,
        analyzed: true,
        note: 'The statement ran to measure it; its changes were rolled back.'
      }
    }
    const jsonPlan = async (): Promise<ExplainResult> => {
      const json = JSON.parse(await first(`EXPLAIN FORMAT=JSON ${stmt}`)) as unknown
      return { plans: mysqlJsonPlan(json), raw: JSON.stringify(json, null, 2), analyzed: false }
    }
    let tree: ExplainResult
    try {
      const text = await first(`EXPLAIN FORMAT=TREE ${stmt}`)
      tree = { plans: mysqlTreePlan(text), raw: text, analyzed: false }
    } catch (e) {
      // MariaDB and MySQL before 8.0.16 have no TREE format; JSON works on both.
      return jsonPlan().catch((e2: unknown) => {
        throw (e as { code?: string }).code === 'ER_PARSE_ERROR' ? e2 : e
      })
    }
    // A lookup the optimizer answers while planning (a "const" table, such as a primary-key match)
    // shows in TREE only as "Rows fetched before execution", without its table; JSON names it.
    if (!allNodes(tree.plans).some((n) => n.object)) return jsonPlan().catch(() => tree)
    return tree
  }

  async listSessions(): Promise<ServerSession[]> {
    const rows = await this.all(
      `SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state,
              INFO AS info, ID = CONNECTION_ID() AS cur
       FROM information_schema.PROCESSLIST ORDER BY ID`
    )
    // Row-lock waits (MySQL 8 sys schema); older servers simply show no blockers.
    const waits = await this.all('SELECT waiting_pid, blocking_pid FROM sys.innodb_lock_waits').catch(() => [] as Row[])
    return rows
      .filter((r) => str(r['command']) !== 'Daemon')
      .map((r) => {
        const id = str(r['id'])
        return {
          id,
          user: optStr(r['user']) ?? undefined,
          database: optStr(r['db']) ?? undefined,
          client: optStr(r['host']) ?? undefined,
          state: str(r['command']) === 'Sleep' ? 'idle' : str(r['command']).toLowerCase(),
          wait: optStr(r['state']) || undefined,
          sql: optStr(r['info']) ?? undefined,
          durationMs: Number(r['time'] ?? 0) * 1000,
          blockedBy: waits.filter((w) => str(w['waiting_pid']) === id).map((w) => str(w['blocking_pid'])),
          current: Number(r['cur']) === 1
        }
      })
  }

  async killSession(id: string, what: 'query' | 'session'): Promise<void> {
    if (!/^\d+$/.test(id)) throw new Error(`Not a MySQL connection id: ${id}`)
    await this.conn.query(`${what === 'query' ? 'KILL QUERY' : 'KILL'} ${id}`)
  }

  async listLocks(): Promise<LockInfo[]> {
    let rows: Row[]
    try {
      rows = await this.all(
        `SELECT t.PROCESSLIST_ID AS pid, l.OBJECT_SCHEMA AS sch, l.OBJECT_NAME AS obj, l.INDEX_NAME AS ix,
                l.LOCK_TYPE AS type, l.LOCK_MODE AS mode, l.LOCK_STATUS AS status
         FROM performance_schema.data_locks l
         JOIN performance_schema.threads t ON t.THREAD_ID = l.THREAD_ID
         WHERE t.PROCESSLIST_ID IS NOT NULL AND t.PROCESSLIST_ID <> CONNECTION_ID()
         ORDER BY l.LOCK_STATUS = 'GRANTED', t.PROCESSLIST_ID`
      )
    } catch (e) {
      throw new Error(`Lock information needs MySQL 8 with performance_schema (${errorMessage(e)}).`, { cause: e })
    }
    return rows.map((r) => ({
      sessionId: str(r['pid']),
      object: optStr(r['obj'])
        ? `${str(r['sch'])}.${str(r['obj'])}${optStr(r['ix']) ? ` (${str(r['ix'])})` : ''}`
        : undefined,
      type: str(r['type']).toLowerCase(),
      mode: str(r['mode']),
      granted: str(r['status']) === 'GRANTED'
    }))
  }

  async topStatements(limit: number): Promise<TopStatement[]> {
    let rows: Row[]
    try {
      // Timers are in picoseconds.
      rows = await this.all(
        `SELECT DIGEST_TEXT AS sql_text, COUNT_STAR AS calls, SUM_TIMER_WAIT / 1e9 AS total_ms,
                AVG_TIMER_WAIT / 1e9 AS mean_ms, SUM_ROWS_SENT + SUM_ROWS_AFFECTED AS row_count
         FROM performance_schema.events_statements_summary_by_digest
         WHERE DIGEST_TEXT IS NOT NULL ORDER BY SUM_TIMER_WAIT DESC LIMIT ?`,
        [limit]
      )
    } catch (e) {
      throw new Error(`Statement statistics need performance_schema (${errorMessage(e)}).`, { cause: e })
    }
    return rows.map((r) => ({
      sql: str(r['sql_text']),
      calls: Number(r['calls']),
      totalMs: Number(r['total_ms']),
      meanMs: Number(r['mean_ms']),
      rows: Number(r['row_count'])
    }))
  }

  async serverMetrics(): Promise<ServerMetric[]> {
    const rows = await this.all('SHOW GLOBAL STATUS')
    const v = new Map(rows.map((r) => [str(r['Variable_name']).toLowerCase(), Number(str(r['Value']))]))
    const m = (key: string, label: string, kind: ServerMetric['kind'], unit?: ServerMetric['unit']): ServerMetric => ({
      key,
      label,
      value: v.get(key) ?? 0,
      kind,
      unit
    })
    return [
      m('threads_connected', 'Sessions', 'gauge'),
      m('threads_running', 'Active sessions', 'gauge'),
      m('questions', 'Statements', 'counter'),
      m('com_commit', 'Commits', 'counter'),
      m('com_rollback', 'Rollbacks', 'counter'),
      m('innodb_rows_read', 'Rows read', 'counter'),
      {
        key: 'rows_written',
        label: 'Rows written',
        kind: 'counter',
        value:
          (v.get('innodb_rows_inserted') ?? 0) +
          (v.get('innodb_rows_updated') ?? 0) +
          (v.get('innodb_rows_deleted') ?? 0)
      },
      m('innodb_buffer_pool_read_requests', 'Reads from buffer pool', 'counter'),
      m('innodb_buffer_pool_reads', 'Reads from disk', 'counter'),
      m('bytes_received', 'Bytes received', 'counter', 'bytes'),
      m('bytes_sent', 'Bytes sent', 'counter', 'bytes'),
      m('slow_queries', 'Slow queries', 'counter')
    ]
  }

  async close(): Promise<void> {
    await this.closeOpen().catch(() => undefined)
    await this.conn.end()
  }
}

export const openMysql: SessionFactory = async (config, secrets) => {
  const connect = async (): Promise<mysql.Connection> => {
    const c = await mysql.createConnection(options)
    c.on('error', () => undefined)
    return c
  }
  const options: mysql.ConnectionOptions = {
    host: config.host || 'localhost',
    port: config.port || 3306,
    user: config.user || undefined,
    password: secrets.password,
    database: config.database || undefined,
    ssl: tlsOptions(config.ssl),
    connectTimeout: 15_000,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    dateStrings: true
  }
  return new MysqlSession(await connect(), connect)
}
