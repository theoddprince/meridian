import mysql from 'mysql2/promise'
import type { ColumnInfo, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import { tlsOptions } from './tls'
import { optStr, str, unsupportedKind, type DbSession, type Row, type SessionFactory } from './types'

const SYSTEM_SCHEMAS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys'])

class MysqlSession implements DbSession {
  readonly engine = 'mysql' as const
  constructor(private readonly conn: mysql.Connection) {}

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
    await this.conn.end()
  }
}

export const openMysql: SessionFactory = async (config, secrets) => {
  const conn = await mysql.createConnection({
    host: config.host || 'localhost',
    port: config.port || 3306,
    user: config.user || undefined,
    password: secrets.password,
    database: config.database || undefined,
    ssl: tlsOptions(config.ssl),
    connectTimeout: 15_000,
    supportBigNumbers: true,
    dateStrings: true
  })
  conn.on('error', () => undefined)
  return new MysqlSession(conn)
}
