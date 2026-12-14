import mysql from 'mysql2/promise'
import type { BindValue, ColumnInfo, ObjectKind, QueryColumn, QueryResult, SchemaInfo, SchemaObject } from '../index'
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
  type SessionFactory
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
  pause(): void
  resume(): void
  query(options: { sql: string; values?: unknown[]; rowsAsArray: boolean }): CoreQuery
}

interface CoreQuery {
  on(event: 'fields', listener: (fields: FieldPacket[]) => void): CoreQuery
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
    core
      .query({ sql, values, rowsAsArray: true })
      .on('fields', (fields) => exec.push({ type: 'columns', columns: fields.map(columnOf) }))
      .on('result', (row) => {
        if (Array.isArray(row)) exec.push({ type: 'row', row: row.map(toCell) })
        else exec.push({ type: 'count', rowsAffected: Number((row as { affectedRows?: number }).affectedRows ?? 0) })
      })
      .on('error', (err) => {
        exec.push({ type: 'error', error: mysqlError(err) })
        resolveFinished()
      })
      .on('end', () => {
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
              COLUMN_DEFAULT AS default_value, COLUMN_KEY AS col_key, ORDINAL_POSITION AS position
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [schema, table]
    )
    return rows.map((r) => ({
      name: str(r['name']),
      dataType: str(r['data_type']),
      nullable: str(r['nullable']) === 'YES',
      defaultValue: optStr(r['default_value']),
      primaryKey: str(r['col_key']) === 'PRI',
      position: Number(r['position'])
    }))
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
