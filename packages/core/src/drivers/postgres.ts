import pg from 'pg'
import Cursor from 'pg-cursor'
import { qualifiedName, quoteIdent, tableDdl } from '../ddl'
import type {
  BindValue,
  ColumnInfo,
  CompileError,
  ConnectionConfig,
  ConstraintInfo,
  IndexInfo,
  LockInfo,
  ConnectionSecrets,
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
import { postgresPlan, type ExplainResult } from '../plan'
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
  type SessionFactory,
  withoutTerminator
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

  async listDatabases(): Promise<DatabaseInfo[]> {
    // Templates and databases that refuse connections cannot be browsed.
    const rows = await this.all(`
      SELECT datname AS name, datname = current_database() AS is_default
      FROM pg_database
      WHERE NOT datistemplate AND datallowconn
      ORDER BY 1`)
    return rows.map((r) => ({ name: str(r['name']), isDefault: bool(r['is_default']), isSystem: false }))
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
              a.attnum AS position,
              a.attidentity <> '' AS is_identity,
              a.attgenerated <> '' AS is_generated,
              col_description(c.oid, a.attnum) AS comment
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
      position: Number(r['position']),
      identity: bool(r['is_identity']),
      generated: bool(r['is_generated']),
      comment: optStr(r['comment'])
    }))
  }

  async describeTable(schema: string, table: string): Promise<TableDetails> {
    const columns = await this.listColumns(schema, table)
    const cons = await this.all(
      `SELECT con.conname AS name, con.contype AS type,
              ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o)::text[] AS cols,
              rn.nspname AS ref_schema, rc.relname AS ref_table,
              ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.o)::text[] AS ref_cols,
              con.confdeltype AS on_delete, con.confupdtype AS on_update,
              pg_get_constraintdef(con.oid, true) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_class rc ON rc.oid = con.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'u', 'f', 'c')
       ORDER BY position(con.contype::text in 'pufc'), con.conname`,
      [schema, table]
    )
    const RULE: Record<string, string> = {
      a: 'NO ACTION',
      r: 'RESTRICT',
      c: 'CASCADE',
      n: 'SET NULL',
      d: 'SET DEFAULT'
    }
    const TYPE: Record<string, ConstraintInfo['type']> = { p: 'primary', u: 'unique', f: 'foreign', c: 'check' }
    const constraints = cons.map((r): ConstraintInfo => {
      const type = TYPE[str(r['type'])] ?? 'check'
      const k: ConstraintInfo = { name: str(r['name']), type, columns: (r['cols'] as string[] | null) ?? [] }
      if (type === 'foreign') {
        k.refSchema = str(r['ref_schema'])
        k.refTable = str(r['ref_table'])
        k.refColumns = (r['ref_cols'] as string[] | null) ?? []
        k.onDelete = RULE[str(r['on_delete'])]
        k.onUpdate = RULE[str(r['on_update'])]
      }
      if (type === 'check') k.definition = str(r['def']).replace(/^CHECK\s*\(([\s\S]*)\)(\s+NOT VALID)?$/i, '$1')
      return k
    })
    const ix = await this.all(
      `SELECT ic.relname AS name, i.indisunique AS uniq, i.indisprimary AS prim, am.amname AS method,
              ARRAY(SELECT pg_get_indexdef(i.indexrelid, k.n, true)
                    FROM generate_series(1, i.indnkeyatts) k(n) ORDER BY k.n)::text[] AS cols,
              i.indpred IS NOT NULL AS partial,
              pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_am am ON am.oid = ic.relam
       WHERE n.nspname = $1 AND c.relname = $2
       ORDER BY NOT i.indisprimary, ic.relname`,
      [schema, table]
    )
    const indexes = ix.map((r): IndexInfo => {
      const method = str(r['method'])
      const type = [method !== 'btree' ? method : '', bool(r['partial']) ? 'partial' : ''].filter(Boolean).join(', ')
      return {
        name: str(r['name']),
        columns: (r['cols'] as string[] | null) ?? [],
        unique: bool(r['uniq']),
        primary: bool(r['prim']),
        type: type || undefined,
        definition: str(r['def'])
      }
    })
    const comment = await this.all(
      `SELECT obj_description(c.oid, 'pg_class') AS comment FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table]
    )
    return { columns, constraints, indexes, comment: optStr(comment[0]?.['comment']) }
  }

  /** The oid of a relation, routine or trigger the tree listed. */
  private async oidOf(o: SchemaObject): Promise<number> {
    let rows: Row[]
    if (o.kind === 'function' || o.kind === 'procedure') {
      rows = await this.all(
        `SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3`,
        [o.schema, o.name, o.signature ?? '']
      )
    } else if (o.kind === 'trigger') {
      rows = await this.all(
        `SELECT t.oid FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND t.tgname = $2 AND ($3::text IS NULL OR c.relname = $3)`,
        [o.schema, o.name, o.table ?? null]
      )
    } else {
      rows = await this.all(
        `SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        [o.schema, o.name]
      )
    }
    const oid = rows[0]?.['oid']
    if (oid === undefined) throw new Error(`${o.schema}.${o.name} was not found. Refresh the tree and try again.`)
    return Number(oid)
  }

  private async one(sql: string, params: unknown[]): Promise<string> {
    return str(Object.values((await this.all(sql, params))[0] ?? {})[0])
  }

  async objectDdl(o: SchemaObject): Promise<string> {
    const name = qualifiedName('postgres', o.schema, o.name)
    switch (o.kind) {
      case 'table':
        return tableDdl('postgres', o.schema, o.name, await this.describeTable(o.schema, o.name))
      case 'view':
      case 'materialized_view':
      case 'function':
      case 'procedure':
        return (await this.objectSource(o)).parts.map((p) => p.text).join('\n')
      case 'index':
        return `${await this.one('SELECT pg_get_indexdef($1::oid) AS d', [await this.oidOf(o)])};\n`
      case 'trigger':
        return `${await this.one('SELECT pg_get_triggerdef($1::oid, true) AS d', [await this.oidOf(o)])};\n`
      case 'sequence': {
        const r = (
          await this.all(
            `SELECT format_type(s.seqtypid, NULL) AS type, s.seqstart AS start, s.seqincrement AS inc,
                    s.seqmin AS min, s.seqmax AS max, s.seqcache AS cache, s.seqcycle AS cycle
             FROM pg_sequence s WHERE s.seqrelid = $1::oid`,
            [await this.oidOf(o)]
          )
        )[0]
        if (!r) throw new Error(`${o.name} was not found`)
        return (
          `CREATE SEQUENCE ${name}\n  AS ${str(r['type'])}\n  INCREMENT BY ${str(r['inc'])}\n` +
          `  MINVALUE ${str(r['min'])}\n  MAXVALUE ${str(r['max'])}\n  START WITH ${str(r['start'])}\n` +
          `  CACHE ${str(r['cache'])}\n  ${bool(r['cycle']) ? 'CYCLE' : 'NO CYCLE'};\n`
        )
      }
      default:
        return unsupportedKind('postgres', o.kind)
    }
  }

  async objectSource(o: SchemaObject): Promise<ObjectSource> {
    const name = qualifiedName('postgres', o.schema, o.name)
    switch (o.kind) {
      case 'view': {
        const def = await this.one('SELECT pg_get_viewdef($1::oid, true) AS d', [await this.oidOf(o)])
        return { parts: [{ label: 'Source', text: `CREATE OR REPLACE VIEW ${name} AS\n${def.trimEnd()}\n` }] }
      }
      case 'materialized_view': {
        const def = await this.one('SELECT pg_get_viewdef($1::oid, true) AS d', [await this.oidOf(o)])
        return {
          parts: [
            {
              label: 'Source',
              text: `DROP MATERIALIZED VIEW ${name};\n\nCREATE MATERIALIZED VIEW ${name} AS\n${def.trimEnd()}\n`
            }
          ],
          note: 'A materialized view cannot be replaced in place: Meridian drops it and creates it again, in one transaction.'
        }
      }
      case 'function':
      case 'procedure': {
        const def = await this.one('SELECT pg_get_functiondef($1::oid) AS d', [await this.oidOf(o)])
        return {
          parts: [{ label: 'Source', text: `${def.trimEnd()};\n` }],
          note: 'Changing the argument list creates a new overload; drop the old one yourself if it is no longer needed.'
        }
      }
      case 'trigger': {
        const def = await this.one('SELECT pg_get_triggerdef($1::oid, true) AS d', [await this.oidOf(o)])
        const on = o.table ? ` ON ${qualifiedName('postgres', o.schema, o.table)}` : ''
        return {
          parts: [
            {
              label: 'Source',
              text: `DROP TRIGGER IF EXISTS ${quoteIdent(o.name, 'postgres')}${on};\n\n${def.trimEnd()};\n`
            }
          ],
          note: 'The trigger is dropped and created again in one transaction. Its function is a separate object under Functions.'
        }
      }
      default:
        throw new Error(`PostgreSQL has no editable source for ${o.kind.replace('_', ' ')}s`)
    }
  }

  async compileErrors(): Promise<CompileError[]> {
    return []
  }

  async explain(sql: string, binds: BindValue[], analyze: boolean): Promise<ExplainResult> {
    await this.closeOpen()
    const values: unknown[] = []
    for (const b of binds) values[Number(b.name.slice(1)) - 1] = b.value ?? null
    const text = `EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}FORMAT JSON) ${withoutTerminator(sql)}`
    const run = async (): Promise<unknown> => {
      try {
        return (await this.client.query({ text, values, rowMode: 'array' })).rows[0]?.[0]
      } catch (e) {
        throw pgError(e)
      }
    }
    let out: unknown
    if (analyze) {
      // ANALYZE runs the statement: undo whatever it changed, keeping any transaction already open.
      const inTx = this.client.getTransactionStatus() !== 'I'
      await this.client.query(inTx ? 'SAVEPOINT meridian_explain' : 'BEGIN')
      try {
        out = await run()
      } finally {
        await this.client.query(inTx ? 'ROLLBACK TO SAVEPOINT meridian_explain' : 'ROLLBACK').catch(() => undefined)
        if (inTx) await this.client.query('RELEASE SAVEPOINT meridian_explain').catch(() => undefined)
      }
    } else out = await run()
    const json = typeof out === 'string' ? JSON.parse(out) : out
    return {
      plans: postgresPlan(json),
      raw: JSON.stringify(json, null, 2),
      analyzed: analyze,
      note: analyze ? 'The statement ran to measure it; its changes were rolled back.' : undefined
    }
  }

  async listSessions(): Promise<ServerSession[]> {
    const rows = await this.all(`
      SELECT a.pid, a.usename, a.datname, a.application_name, host(a.client_addr) AS client, a.state,
             CASE WHEN a.wait_event IS NOT NULL THEN a.wait_event_type || ': ' || a.wait_event END AS wait,
             a.query,
             EXTRACT(EPOCH FROM now() - CASE WHEN a.state = 'active' THEN a.query_start ELSE a.state_change END) * 1000 AS ms,
             pg_blocking_pids(a.pid)::text[] AS blocked_by,
             a.pid = pg_backend_pid() AS current
      FROM pg_stat_activity a
      WHERE a.backend_type = 'client backend'
      ORDER BY a.pid`)
    return rows.map((r) => ({
      id: str(r['pid']),
      user: optStr(r['usename']) ?? undefined,
      database: optStr(r['datname']) ?? undefined,
      program: optStr(r['application_name']) || undefined,
      client: optStr(r['client']) ?? undefined,
      state: optStr(r['state']) ?? undefined,
      wait: optStr(r['wait']) ?? undefined,
      sql: optStr(r['query']) || undefined,
      durationMs: r['ms'] === null ? undefined : Number(r['ms']),
      blockedBy: (r['blocked_by'] as string[] | null) ?? [],
      current: bool(r['current'])
    }))
  }

  async killSession(id: string, what: 'query' | 'session'): Promise<void> {
    const fn = what === 'query' ? 'pg_cancel_backend' : 'pg_terminate_backend'
    const r = await this.all(`SELECT ${fn}($1::int) AS ok`, [id])
    if (!bool(r[0]?.['ok'])) throw new Error(`Session ${id} was not found, or you may not signal it.`)
  }

  async listLocks(): Promise<LockInfo[]> {
    const rows = await this.all(`
      SELECT l.pid, l.locktype, l.mode, l.granted,
             COALESCE(n.nspname || '.' || c.relname, l.transactionid::text, l.virtualxid) AS obj
      FROM pg_locks l
      LEFT JOIN pg_class c ON c.oid = l.relation
      LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid IS NOT NULL AND l.pid <> pg_backend_pid() AND l.locktype <> 'virtualxid'
      ORDER BY l.granted, l.pid`)
    return rows.map((r) => ({
      sessionId: str(r['pid']),
      object: optStr(r['obj']) ?? undefined,
      type: str(r['locktype']),
      mode: str(r['mode']),
      granted: bool(r['granted'])
    }))
  }

  async topStatements(limit: number): Promise<TopStatement[]> {
    // PostgreSQL 13 renamed total_time to total_exec_time.
    const query = (total: string, mean: string): Promise<Row[]> =>
      this.all(
        `SELECT query, calls, ${total} AS total_ms, ${mean} AS mean_ms, rows
         FROM pg_stat_statements ORDER BY ${total} DESC LIMIT $1`,
        [limit]
      )
    let rows: Row[]
    try {
      rows = await query('total_exec_time', 'mean_exec_time').catch((e: unknown) => {
        if ((e as { code?: string }).code === '42703') return query('total_time', 'mean_time')
        throw e
      })
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === '42P01' || code === '55000') {
        throw new Error(
          'pg_stat_statements is not available. Add it to shared_preload_libraries, restart the server and run CREATE EXTENSION pg_stat_statements.',
          { cause: e }
        )
      }
      throw e
    }
    return rows.map((r) => ({
      sql: str(r['query']),
      calls: Number(r['calls']),
      totalMs: Number(r['total_ms']),
      meanMs: Number(r['mean_ms']),
      rows: Number(r['rows'])
    }))
  }

  async serverMetrics(): Promise<ServerMetric[]> {
    const r =
      (
        await this.all(`
        SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS sessions,
               (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND state = 'active') AS active,
               (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock') AS waiting,
               sum(xact_commit) AS commits, sum(xact_rollback) AS rollbacks,
               sum(tup_returned + tup_fetched) AS rows_read, sum(tup_inserted + tup_updated + tup_deleted) AS rows_written,
               sum(blks_hit) AS cache_reads, sum(blks_read) AS disk_reads,
               pg_database_size(current_database()) AS db_size
        FROM pg_stat_database`)
      )[0] ?? {}
    const m = (key: string, label: string, kind: ServerMetric['kind'], unit?: ServerMetric['unit']): ServerMetric => ({
      key,
      label,
      value: Number(r[key] ?? 0),
      kind,
      unit
    })
    return [
      m('sessions', 'Sessions', 'gauge'),
      m('active', 'Active sessions', 'gauge'),
      m('waiting', 'Waiting on locks', 'gauge'),
      m('commits', 'Commits', 'counter'),
      m('rollbacks', 'Rollbacks', 'counter'),
      m('rows_read', 'Rows read', 'counter'),
      m('rows_written', 'Rows written', 'counter'),
      m('cache_reads', 'Blocks from cache', 'counter'),
      m('disk_reads', 'Blocks from disk', 'counter'),
      m('db_size', 'Database size', 'gauge', 'bytes')
    ]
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
