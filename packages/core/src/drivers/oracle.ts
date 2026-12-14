import oracledb from 'oracledb'
import type { ColumnInfo, ConnectionConfig, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import { bool, optStr, str, unsupportedKind, type DbSession, type Row, type SessionFactory } from './types'

// Thin mode (pure JavaScript) is the default: no Oracle Instant Client needed.

const PRIVILEGES: Record<string, number> = {
  SYSDBA: oracledb.SYSDBA,
  SYSOPER: oracledb.SYSOPER,
  SYSBACKUP: oracledb.SYSBACKUP,
  SYSDG: oracledb.SYSDG,
  SYSKM: oracledb.SYSKM
}

const OBJECT_TYPES: Partial<Record<ObjectKind, string>> = {
  procedure: 'PROCEDURE',
  function: 'FUNCTION',
  package: 'PACKAGE'
}

/** Builds the connect string for the chosen connection type. Exported for unit tests. */
export function oracleConnectString(config: ConnectionConfig): string {
  const o = config.oracle ?? { connectionType: 'basic' }
  if (o.connectionType === 'tns') {
    if (!o.tnsAlias?.trim()) throw new Error('TNS alias is not set')
    return o.tnsAlias.trim()
  }
  if (o.connectionType === 'custom') {
    if (!o.connectString?.trim()) throw new Error('Connect string is not set')
    return o.connectString.trim()
  }
  const ssl = config.ssl?.mode ?? 'disable'
  const protocol = ssl === 'disable' ? 'TCP' : 'TCPS'
  const target = o.sid?.trim() ? `(SID=${o.sid.trim()})` : `(SERVICE_NAME=${o.serviceName?.trim() || 'FREEPDB1'})`
  const security = ssl === 'verify-full' ? '(SECURITY=(SSL_SERVER_DN_MATCH=ON))' : ''
  return (
    `(DESCRIPTION=(ADDRESS=(PROTOCOL=${protocol})(HOST=${config.host || 'localhost'})(PORT=${config.port || 1521}))` +
    `(CONNECT_DATA=${target})${security})`
  )
}

class OracleSession implements DbSession {
  readonly engine = 'oracle' as const
  constructor(private readonly conn: oracledb.Connection) {}

  private async all(sql: string, params: unknown[] = []): Promise<Row[]> {
    const r = await this.conn.execute<Row>(sql, params as oracledb.BindParameters, {
      outFormat: oracledb.OUT_FORMAT_OBJECT
    })
    return r.rows ?? []
  }

  async serverVersion(): Promise<string> {
    return `Oracle ${this.conn.oracleServerVersionString}`
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const start = performance.now()
    const r = await this.conn.execute<unknown[]>(sql, params as oracledb.BindParameters, {
      outFormat: oracledb.OUT_FORMAT_ARRAY
    })
    return {
      columns: (r.metaData ?? []).map((m) => ({ name: m.name })),
      rows: r.rows ?? [],
      rowsAffected: r.rowsAffected,
      elapsedMs: performance.now() - start
    }
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    const rows = await this.all(`
      SELECT username AS "name",
             CASE WHEN username = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') THEN 1 ELSE 0 END AS "is_default",
             CASE WHEN oracle_maintained = 'Y' THEN 1 ELSE 0 END AS "is_system"
      FROM all_users ORDER BY username`)
    return rows.map((r) => ({ name: str(r['name']), isDefault: bool(r['is_default']), isSystem: bool(r['is_system']) }))
  }

  async listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
    const objectType = OBJECT_TYPES[kind]
    if (objectType) {
      const rows = await this.all(
        `SELECT object_name AS "name", status AS "status" FROM all_objects
         WHERE owner = :1 AND object_type = :2 ORDER BY 1`,
        [schema, objectType]
      )
      return rows.map((r) => ({
        schema,
        kind,
        name: str(r['name']),
        status: str(r['status']) === 'INVALID' ? 'invalid' : 'valid'
      }))
    }
    switch (kind) {
      case 'table': {
        const rows = await this.all(
          `SELECT t.table_name AS "name" FROM all_tables t
           WHERE t.owner = :1 AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO'
             AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name)
           ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']) }))
      }
      case 'view':
      case 'materialized_view':
      case 'sequence': {
        const sql = {
          view: 'SELECT view_name AS "name" FROM all_views WHERE owner = :1 ORDER BY 1',
          materialized_view: 'SELECT mview_name AS "name" FROM all_mviews WHERE owner = :1 ORDER BY 1',
          sequence: 'SELECT sequence_name AS "name" FROM all_sequences WHERE sequence_owner = :1 ORDER BY 1'
        }[kind]
        return (await this.all(sql, [schema])).map((r) => ({ schema, kind, name: str(r['name']) }))
      }
      case 'index': {
        const rows = await this.all(
          `SELECT index_name AS "name", table_name AS "tbl", status AS "status" FROM all_indexes
           WHERE owner = :1 ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({
          schema,
          kind,
          name: str(r['name']),
          table: str(r['tbl']),
          status: str(r['status']) === 'UNUSABLE' ? 'invalid' : 'valid'
        }))
      }
      case 'trigger': {
        const rows = await this.all(
          `SELECT trigger_name AS "name", table_name AS "tbl", status AS "status" FROM all_triggers
           WHERE owner = :1 ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({
          schema,
          kind,
          name: str(r['name']),
          table: optStr(r['tbl']) ?? undefined,
          status: str(r['status']) === 'DISABLED' ? 'disabled' : 'valid'
        }))
      }
      default:
        return unsupportedKind('oracle', kind)
    }
  }

  async listColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const rows = await this.all(
      `SELECT c.column_name AS "name",
              c.data_type ||
                CASE
                  WHEN c.data_type IN ('VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR')
                    THEN '(' || c.char_length || CASE c.char_used WHEN 'C' THEN ' CHAR' ELSE '' END || ')'
                  WHEN c.data_type = 'RAW' THEN '(' || c.data_length || ')'
                  WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL
                    THEN '(' || c.data_precision || ',' || c.data_scale || ')'
                  ELSE ''
                END AS "data_type",
              CASE c.nullable WHEN 'Y' THEN 1 ELSE 0 END AS "nullable",
              c.data_default AS "default_value",
              CASE WHEN EXISTS (
                SELECT 1 FROM all_constraints k
                JOIN all_cons_columns kc ON kc.owner = k.owner AND kc.constraint_name = k.constraint_name
                WHERE k.owner = c.owner AND k.table_name = c.table_name
                  AND k.constraint_type = 'P' AND kc.column_name = c.column_name
              ) THEN 1 ELSE 0 END AS "primary_key",
              c.column_id AS "position"
       FROM all_tab_columns c
       WHERE c.owner = :1 AND c.table_name = :2
       ORDER BY c.column_id`,
      [schema, table]
    )
    return rows.map((r) => ({
      name: str(r['name']),
      dataType: str(r['data_type']),
      nullable: bool(r['nullable']),
      defaultValue: optStr(r['default_value'])?.trim() ?? null,
      primaryKey: bool(r['primary_key']),
      position: Number(r['position'])
    }))
  }

  async close(): Promise<void> {
    await this.conn.close()
  }
}

export const openOracle: SessionFactory = async (config, secrets) => {
  const privilege = config.oracle?.privilege
  const conn = await oracledb.getConnection({
    user: config.user || undefined,
    password: secrets.password,
    connectString: oracleConnectString(config),
    configDir: config.oracle?.connectionType === 'tns' ? config.oracle.configDir || undefined : undefined,
    privilege: privilege && privilege !== 'none' ? PRIVILEGES[privilege] : undefined,
    connectTimeout: 15
  })
  return new OracleSession(conn)
}
