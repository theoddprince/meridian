import pg from 'pg'
import type { ColumnInfo, ObjectKind, QueryResult, SchemaInfo, SchemaObject } from '../index'
import { tlsOptions } from './tls'
import { bool, optStr, str, unsupportedKind, type DbSession, type Row, type SessionFactory } from './types'

const RELKINDS: Partial<Record<ObjectKind, string[]>> = {
  table: ['r', 'p', 'f'],
  view: ['v'],
  materialized_view: ['m'],
  sequence: ['S']
}

class PostgresSession implements DbSession {
  readonly engine = 'postgres' as const
  constructor(private readonly client: pg.Client) {}

  private async all(sql: string, params: unknown[] = []): Promise<Row[]> {
    return (await this.client.query(sql, params)).rows as Row[]
  }

  async serverVersion(): Promise<string> {
    return str((await this.all('SELECT version() AS v'))[0]?.['v']).split(' on ')[0] ?? ''
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const start = performance.now()
    const r = await this.client.query({ text: sql, values: params, rowMode: 'array' })
    return {
      columns: (r.fields ?? []).map((f) => ({ name: f.name })),
      rows: r.rows as unknown[][],
      rowsAffected: r.command === 'SELECT' ? undefined : (r.rowCount ?? undefined),
      elapsedMs: performance.now() - start
    }
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    const rows = await this.all(`
      SELECT n.nspname AS name,
             n.nspname = current_schema() AS is_default,
             (n.nspname IN ('pg_catalog', 'information_schema') OR n.nspname LIKE 'pg\\_%') AS is_system
      FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'
      ORDER BY 1`)
    return rows.map((r) => ({ name: str(r['name']), isDefault: bool(r['is_default']), isSystem: bool(r['is_system']) }))
  }

  async listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
    const relkinds = RELKINDS[kind]
    if (relkinds) {
      const rows = await this.all(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind::text = ANY($2::text[]) ORDER BY 1`,
        [schema, relkinds]
      )
      return rows.map((r) => ({ schema, kind, name: str(r['name']) }))
    }
    switch (kind) {
      case 'index': {
        const rows = await this.all(
          `SELECT ic.relname AS name, tc.relname AS tbl
           FROM pg_index i
           JOIN pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_class tc ON tc.oid = i.indrelid
           JOIN pg_namespace n ON n.oid = ic.relnamespace
           WHERE n.nspname = $1 ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']), table: str(r['tbl']) }))
      }
      case 'function':
      case 'procedure': {
        const rows = await this.all(
          `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS sig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = $1 AND p.prokind = $2 ORDER BY 1, 2`,
          [schema, kind === 'procedure' ? 'p' : 'f']
        )
        return rows.map((r) => ({ schema, kind, name: str(r['name']), signature: str(r['sig']) }))
      }
      case 'trigger': {
        const rows = await this.all(
          `SELECT t.tgname AS name, c.relname AS tbl, t.tgenabled AS enabled
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1`,
          [schema]
        )
        return rows.map((r) => ({
          schema,
          kind,
          name: str(r['name']),
          table: str(r['tbl']),
          status: str(r['enabled']) === 'D' ? 'disabled' : 'valid'
        }))
      }
      default:
        return unsupportedKind('postgres', kind)
    }
  }

  async listColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const rows = await this.all(
      `SELECT a.attname AS name,
              format_type(a.atttypid, a.atttypmod) AS data_type,
              NOT a.attnotnull AS nullable,
              pg_get_expr(d.adbin, d.adrelid) AS default_value,
              COALESCE(a.attnum = ANY(pk.indkey), false) AS primary_key,
              a.attnum AS position
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       LEFT JOIN pg_index pk ON pk.indrelid = c.oid AND pk.indisprimary
       WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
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
    await this.client.end()
  }
}

export const openPostgres: SessionFactory = async (config, secrets) => {
  const client = new pg.Client({
    host: config.host || 'localhost',
    port: config.port || 5432,
    database: config.database || undefined,
    user: config.user || undefined,
    password: secrets.password,
    ssl: tlsOptions(config.ssl) ?? false,
    connectionTimeoutMillis: 15_000,
    application_name: 'Meridian SQL'
  })
  // An idle connection dropped by the server emits 'error'; without a listener that would crash the worker.
  client.on('error', () => undefined)
  await client.connect()
  return new PostgresSession(client)
}
