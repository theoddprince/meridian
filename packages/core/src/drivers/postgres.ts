import pg from 'pg'
import Cursor from 'pg-cursor'
import type {
  BindValue,
  ColumnInfo,
  ConnectionConfig,
  ConnectionSecrets,
  ObjectKind,
  QueryColumn,
  QueryResult,
  SchemaInfo,
  SchemaObject
} from '../index'
import { tlsOptions } from './tls'
import {
  bool,
  DbError,
  errorMessage,
  kindOfType,
  optStr,
  str,
  toCells,
  unsupportedKind,
  type DbSession,
  type Execution,
  type RawResult,
  type Row,
  type SessionFactory
} from './types'

const RELKINDS: Partial<Record<ObjectKind, string[]>> = {
  table: ['r', 'p', 'f'],
  view: ['v'],
  materialized_view: ['m'],
  sequence: ['S']
}

/**
 * Types returned as the server's own text instead of being parsed: dates and times (so no
 * time-zone shifting), intervals and JSON (kept as written). Array variants included.
 */
const RAW_TYPES = new Set([
  1082, 1083, 1114, 1184, 1266, 1186, 114, 3802, 1182, 1183, 1115, 1185, 1270, 1187, 199, 3807
])
const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    RAW_TYPES.has(oid) ? (v: string) => v : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser
}

/** Type names for the common built-in OIDs; others show as their OID. */
const TYPE_NAMES: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  700: 'float4',
  701: 'float8',
  790: 'money',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1266: 'timetz',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb'
}

/** Statements that manage transactions themselves or cannot run inside one. */
const NO_IMPLICIT_BEGIN =
  /^\s*(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION|VACUUM|CREATE\s+DATABASE|DROP\s+DATABASE|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|DROP\s+TABLESPACE|REINDEX\s+(SYSTEM|DATABASE)|(CREATE|DROP)\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY)\b/i

/** PostgreSQL reports the error position as a 1-based character index. */
function pgError(e: unknown): unknown {
  const pos = Number((e as { position?: string }).position)
  if (!Number.isFinite(pos) || pos < 1) return e
  return new DbError({ message: errorMessage(e), offset: pos - 1, code: (e as { code?: string }).code })
}

function readCursor(cursor: Cursor, n: number): Promise<{ rows: unknown[][]; result: pg.QueryResult }> {
  return new Promise((resolve, reject) => {
    cursor.read(n, (err, rows, result) =>
      err ? reject(pgError(err)) : resolve({ rows: rows as unknown[][], result: result as pg.QueryResult })
    )
  })
}

class PostgresSession implements DbSession {
  readonly engine = 'postgres' as const
  private autoCommit = true
  private open: Cursor | null = null
  private messages: string[] = []

  constructor(
    private readonly client: pg.Client,
    private readonly connect: () => Promise<pg.Client>
  ) {
    client.on('notice', (n) => this.messages.push(`${n.severity ?? 'NOTICE'}: ${n.message ?? ''}`))
  }

  async execute(sql: string, binds: BindValue[]): Promise<Execution> {
    await this.closeOpen()
    if (!this.autoCommit && this.client.getTransactionStatus() === 'I' && !NO_IMPLICIT_BEGIN.test(sql)) {
      await this.client.query('BEGIN')
    }
    const values: unknown[] = []
    for (const b of binds) values[Number(b.name.slice(1)) - 1] = b.value
    const cursor = this.client.query(
      new Cursor(
        sql,
        values.map((v) => v ?? null),
        { rowMode: 'array', types }
      )
    )
    this.open = cursor
    // The first read returns the column descriptions (or the command's row count).
    let first: Awaited<ReturnType<typeof readCursor>>
    try {
      first = await readCursor(cursor, 100)
    } catch (e) {
      // A failed cursor is finished; closing it would wait for a reply that never comes.
      if (this.open === cursor) this.open = null
      throw e
    }
    const fields = first.result.fields ?? []
    let given = false
    const result: RawResult = fields.length
      ? {
          columns: fields.map((f): QueryColumn => {
            const type = TYPE_NAMES[f.dataTypeID] ?? String(f.dataTypeID)
            return { name: f.name, type, kind: kindOfType(type) }
          }),
          fetch: (() => {
            let buffered = first.rows
            let done = buffered.length < 100
            return async (n: number) => {
              while (!done && buffered.length < n) {
                const want = Math.max(n - buffered.length, 100)
                const more = await readCursor(cursor, want)
                if (more.rows.length < want) done = true
                buffered = buffered.concat(more.rows)
              }
              const out = buffered.slice(0, n)
              buffered = buffered.slice(n)
              if (done && !buffered.length && this.open === cursor) await this.closeOpen()
              return toCells(out)
            }
          })()
        }
      : { rowsAffected: first.result.rowCount ?? undefined }
    if (!fields.length) await this.closeOpen()
    return {
      next: async () => {
        if (given) return null
        given = true
        return result
      },
      close: () => this.closeOpen()
    }
  }

  private async closeOpen(): Promise<void> {
    const c = this.open
    this.open = null
    // A cursor that failed or finished has nothing to close; close() would wait forever.
    const state = (c as unknown as { state?: string } | null)?.state
    if (c && state !== 'error' && state !== 'done') await new Promise<void>((resolve) => c.close(() => resolve()))
  }

  /** Cancels through a second connection, as the protocol requires. */
  async cancel(): Promise<void> {
    const pid = (this.client as unknown as { processID?: number }).processID
    if (!pid) return
    const side = await this.connect()
    try {
      await side.query('SELECT pg_cancel_backend($1)', [pid])
    } finally {
      await side.end().catch(() => undefined)
    }
  }

  async setAutoCommit(on: boolean): Promise<void> {
    this.autoCommit = on
  }

  async commit(): Promise<void> {
    await this.closeOpen()
    if (this.client.getTransactionStatus() !== 'I') await this.client.query('COMMIT')
  }

  async rollback(): Promise<void> {
    await this.closeOpen()
    if (this.client.getTransactionStatus() !== 'I') await this.client.query('ROLLBACK')
  }

  async transactionOpen(): Promise<boolean> {
    const s = this.client.getTransactionStatus()
    return s === 'T' || s === 'E'
  }

  async takeMessages(): Promise<string[]> {
    const m = this.messages
    this.messages = []
    return m
  }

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
    await this.closeOpen().catch(() => undefined)
    await this.client.end()
  }
}

async function connectClient(config: ConnectionConfig, secrets: ConnectionSecrets): Promise<pg.Client> {
  const client = new pg.Client({
    host: config.host || 'localhost',
    port: config.port || 5432,
    database: config.database || undefined,
    user: config.user || undefined,
    password: secrets.password,
    ssl: tlsOptions(config.ssl) ?? false,
    connectionTimeoutMillis: 15_000,
    application_name: 'Meridian SQL',
    types
  })
  // An idle connection dropped by the server emits 'error'; without a listener that would crash the worker.
  client.on('error', () => undefined)
  await client.connect()
  return client
}

export const openPostgres: SessionFactory = async (config, secrets) => {
  const client = await connectClient(config, secrets)
  return new PostgresSession(client, () => connectClient(config, secrets))
}
