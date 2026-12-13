import sql from 'mssql'
import type { ColumnInfo, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import { bool, optStr, str, unsupportedKind, type DbSession, type Row, type SessionFactory } from './types'

const OBJECT_TYPES: Partial<Record<ObjectKind, string[]>> = {
  table: ['U'],
  view: ['V'],
  procedure: ['P', 'PC'],
  function: ['FN', 'IF', 'TF', 'FS', 'FT'],
  sequence: ['SO']
}

class MssqlSession implements DbSession {
  readonly engine = 'mssql' as const
  constructor(private readonly pool: sql.ConnectionPool) {}

  /** Runs a statement with positional params bound as @p1, @p2, ... */
  private request(params: unknown[]): sql.Request {
    const req = this.pool.request()
    params.forEach((p, i) => req.input(`p${i + 1}`, p))
    return req
  }

  private async all(text: string, params: unknown[] = []): Promise<Row[]> {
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
                  ELSE ''
                END AS data_type,
              c.is_nullable AS nullable,
              OBJECT_DEFINITION(c.default_object_id) AS default_value,
              CASE WHEN EXISTS (
                SELECT 1 FROM sys.index_columns ic
                JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id
              ) THEN 1 ELSE 0 END AS primary_key,
              c.column_id AS position
       FROM sys.columns c
       JOIN sys.objects o ON o.object_id = c.object_id
       JOIN sys.schemas s ON s.schema_id = o.schema_id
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
      position: Number(r['position'])
    }))
  }

  async close(): Promise<void> {
    await this.pool.close()
  }
}

export const openMssql: SessionFactory = async (config, secrets) => {
  const ssl = config.ssl?.mode ?? 'require'
  const instanceName = config.mssql?.instanceName?.trim() || undefined
  const pool = new sql.ConnectionPool({
    server: config.host || 'localhost',
    // A named instance is resolved through SQL Browser, so the port must not be fixed.
    port: instanceName ? undefined : config.port || 1433,
    database: config.database || undefined,
    user: config.user || undefined,
    password: secrets.password,
    connectionTimeout: 15_000,
    requestTimeout: 0,
    pool: { min: 0, max: 4 },
    options: {
      appName: 'Meridian SQL',
      instanceName,
      encrypt: ssl !== 'disable',
      trustServerCertificate: ssl === 'require' || Boolean(config.mssql?.trustServerCertificate)
    }
  })
  pool.on('error', () => undefined)
  await pool.connect()
  return new MssqlSession(pool)
}
