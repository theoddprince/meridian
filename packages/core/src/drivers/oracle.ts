import oracledb from 'oracledb'
import { tableDdl } from '../ddl'
import type {
  BindValue,
  ColumnInfo,
  CompileError,
  ConnectionConfig,
  ConstraintInfo,
  IndexInfo,
  LockInfo,
  ObjectKind,
  ObjectSource,
  QueryColumn,
  QueryResult,
  SchemaInfo,
  SchemaObject,
  ServerMetric,
  ServerSession,
  SourcePart,
  TableDetails,
  TopStatement
} from '../index'
import { oraclePlan, type ExplainResult } from '../plan'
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

/**
 * Values fetched as the text Oracle itself would show: dates and timestamps (session NLS format,
 * no time-zone shifting) and NUMBER (full precision). LOBs are fetched inline.
 */
const AS_STRING = new Set<unknown>([
  oracledb.DB_TYPE_NUMBER,
  oracledb.DB_TYPE_DATE,
  oracledb.DB_TYPE_TIMESTAMP,
  oracledb.DB_TYPE_TIMESTAMP_TZ,
  oracledb.DB_TYPE_TIMESTAMP_LTZ,
  oracledb.DB_TYPE_INTERVAL_DS,
  oracledb.DB_TYPE_INTERVAL_YM,
  oracledb.DB_TYPE_CLOB,
  oracledb.DB_TYPE_NCLOB,
  oracledb.DB_TYPE_ROWID,
  oracledb.DB_TYPE_UROWID
])

const fetchTypeHandler = (meta: oracledb.Metadata<unknown>): oracledb.FetchTypeResponse | undefined => {
  if (AS_STRING.has(meta.dbType)) return { type: oracledb.STRING }
  if (meta.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER }
  return undefined
}

/** Reads everything DBMS_OUTPUT has buffered, in one round trip. */
const GET_OUTPUT = `
DECLARE
  l VARCHAR2(32767);
  s INTEGER;
  buf CLOB;
BEGIN
  DBMS_LOB.CREATETEMPORARY(buf, TRUE);
  LOOP
    DBMS_OUTPUT.GET_LINE(l, s);
    EXIT WHEN s <> 0;
    DBMS_LOB.WRITEAPPEND(buf, NVL(LENGTH(l), 0) + 1, l || CHR(10));
  END LOOP;
  :out := buf;
END;`

/** Oracle errors carry a character offset; PL/SQL compile errors report "line N, column M". */
function oracleError(e: unknown, sql: string): unknown {
  const msg = errorMessage(e)
  const code = (e as { code?: string }).code
  const lc = /line (\d+), column (\d+)/.exec(msg)
  if (lc) {
    const line = Number(lc[1])
    const lines = sql.split('\n')
    const offset = lines.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0) + Number(lc[2]) - 1
    return new DbError({ message: msg, line, offset, code })
  }
  const offset = (e as { offset?: number }).offset
  if (typeof offset === 'number' && offset > 0) return new DbError({ message: msg, offset, code })
  return e
}

/** Binds by name, or by position when every placeholder is numeric (:1, :2). */
function oracleBinds(binds: BindValue[]): oracledb.BindParameters {
  if (binds.length && binds.every((b) => /^:\d+$/.test(b.name))) return binds.map((b) => b.value)
  return Object.fromEntries(binds.map((b) => [b.name.slice(1), b.value]))
}

function columnsOf(meta: oracledb.Metadata<unknown[]>[] | undefined): QueryColumn[] {
  return (meta ?? []).map((m) => {
    const type = m.dbTypeName ?? undefined
    return { name: m.name, type, kind: kindOfType(type) }
  })
}

function resultSetResult(rs: oracledb.ResultSet<unknown[]>): RawResult {
  let done = false
  return {
    columns: columnsOf(rs.metaData),
    fetch: async (n) => {
      if (done) return []
      const rows = await rs.getRows(n)
      if (rows.length < n) {
        done = true
        await rs.close().catch(() => undefined)
      }
      return toCells(rows)
    }
  }
}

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

/** Lock modes in V$LOCK. */
const LOCK_MODES = ['none', 'null', 'row share', 'row exclusive', 'share', 'share row exclusive', 'exclusive']

/** Monitoring reads V$ views, which need privileges many accounts lack: say which. */
function monitorError(e: unknown): unknown {
  const msg = errorMessage(e)
  if (/ORA-00942|ORA-01031/.test(msg)) {
    return new Error(
      `Your account cannot read the V$ views this needs (${msg.split('\n')[0]}). Ask a DBA for SELECT_CATALOG_ROLE or SELECT ANY DICTIONARY.`
    )
  }
  return e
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
  private autoCommit = true
  private open: oracledb.ResultSet<unknown[]>[] = []

  constructor(
    private readonly conn: oracledb.Connection,
    private readonly serverOutput: boolean
  ) {}

  async execute(sql: string, binds: BindValue[]): Promise<Execution> {
    await this.closeOpen()
    let r: oracledb.Result<unknown[]>
    try {
      r = await this.conn.execute<unknown[]>(sql, oracleBinds(binds), {
        resultSet: true,
        outFormat: oracledb.OUT_FORMAT_ARRAY,
        autoCommit: this.autoCommit,
        fetchTypeHandler
      })
    } catch (e) {
      throw oracleError(e, sql)
    }
    const results: RawResult[] = []
    if (r.resultSet) {
      this.open.push(r.resultSet)
      results.push(resultSetResult(r.resultSet))
    }
    // Result sets a PL/SQL block returned with DBMS_SQL.RETURN_RESULT.
    const implicit = r.implicitResults as oracledb.ResultSet<unknown[]>[] | undefined
    for (const rs of implicit ?? []) {
      this.open.push(rs)
      results.push(resultSetResult(rs))
    }
    if (!results.length) results.push({ rowsAffected: r.rowsAffected })
    return {
      next: async () => results.shift() ?? null,
      close: () => this.closeOpen()
    }
  }

  private async closeOpen(): Promise<void> {
    const open = this.open
    this.open = []
    for (const rs of open) await rs.close().catch(() => undefined)
  }

  async cancel(): Promise<void> {
    await this.conn.break()
  }

  async setAutoCommit(on: boolean): Promise<void> {
    this.autoCommit = on
  }

  async commit(): Promise<void> {
    await this.closeOpen()
    await this.conn.commit()
  }

  async rollback(): Promise<void> {
    await this.closeOpen()
    await this.conn.rollback()
  }

  async transactionOpen(): Promise<boolean> {
    return Boolean(this.conn.transactionInProgress)
  }

  async takeMessages(): Promise<string[]> {
    if (!this.serverOutput) return []
    const r = await this.conn.execute<{ out: oracledb.Lob | null }>(GET_OUTPUT, {
      out: { dir: oracledb.BIND_OUT, type: oracledb.CLOB }
    })
    const lob = r.outBinds?.out
    if (!lob) return []
    // An empty CLOB reads as null.
    const text = ((await lob.getData()) as string | null) ?? ''
    lob.destroy()
    return text ? text.replace(/\n$/, '').split('\n') : []
  }

  private async all(sql: string, params: unknown[] | Record<string, unknown> = []): Promise<Row[]> {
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
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      // node-oracledb does not commit by default; follow the session's setting, as execute() does.
      autoCommit: this.autoCommit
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
                  WHEN c.data_type = 'NUMBER' AND c.data_scale = 0 THEN '(*,0)'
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
              c.column_id AS "position",
              CASE c.identity_column WHEN 'YES' THEN 1 ELSE 0 END AS "is_identity",
              CASE c.virtual_column WHEN 'YES' THEN 1 ELSE 0 END AS "is_virtual",
              cc.comments AS "comment"
       FROM all_tab_cols c
       LEFT JOIN all_col_comments cc
         ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
       WHERE c.owner = :1 AND c.table_name = :2 AND c.hidden_column = 'NO'
       ORDER BY c.column_id`,
      [schema, table]
    )
    return rows.map((r) => ({
      name: str(r['name']),
      dataType: str(r['data_type']),
      nullable: bool(r['nullable']),
      defaultValue: optStr(r['default_value'])?.trim() ?? null,
      primaryKey: bool(r['primary_key']),
      position: Number(r['position']),
      identity: bool(r['is_identity']),
      generated: bool(r['is_virtual']),
      comment: optStr(r['comment'])
    }))
  }

  async describeTable(schema: string, table: string): Promise<TableDetails> {
    const columns = await this.listColumns(schema, table)
    const cons = await this.all(
      `SELECT c.constraint_name AS "name", c.constraint_type AS "type", c.delete_rule AS "del",
              c.r_owner AS "r_owner", r.table_name AS "r_table", c.r_constraint_name AS "r_name",
              c.index_name AS "index_name"
       FROM all_constraints c
       LEFT JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
       WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type IN ('P', 'U', 'R', 'C')
       ORDER BY DECODE(c.constraint_type, 'P', 0, 'U', 1, 'R', 2, 3), c.constraint_name`,
      [schema, table]
    )
    // search_condition is a LONG, which cannot take part in a join: read it on its own.
    const conditions = new Map(
      (
        await this.all(
          `SELECT constraint_name AS "name", search_condition AS "cond" FROM all_constraints
           WHERE owner = :1 AND table_name = :2 AND constraint_type = 'C'`,
          [schema, table]
        )
      ).map((r) => [str(r['name']), str(r['cond'])])
    )
    // Named binds: positional ones are bound per occurrence, so a repeated :1 would need its value twice.
    const colRows = await this.all(
      `SELECT owner AS "owner", constraint_name AS "name", column_name AS "col" FROM all_cons_columns
       WHERE (owner = :owner AND table_name = :tab)
          OR (owner, constraint_name) IN (
               SELECT r_owner, r_constraint_name FROM all_constraints
               WHERE owner = :owner AND table_name = :tab AND constraint_type = 'R')
       ORDER BY owner, constraint_name, position`,
      { owner: schema, tab: table }
    )
    const colsOf = (owner: string, name: string): string[] =>
      colRows.filter((r) => str(r['owner']) === owner && str(r['name']) === name).map((r) => str(r['col']))
    const TYPE: Record<string, ConstraintInfo['type']> = { P: 'primary', U: 'unique', R: 'foreign', C: 'check' }
    const constraints: ConstraintInfo[] = []
    const constraintIndexes = new Map<string, string>()
    for (const r of cons) {
      const name = str(r['name'])
      const type = TYPE[str(r['type'])] ?? 'check'
      if (type === 'check') {
        const cond = conditions.get(name) ?? ''
        // NOT NULL columns are stored as system-named checks; they show as the column's nullability instead.
        if (/^\s*"[^"]+"\s+IS\s+NOT\s+NULL\s*$/i.test(cond)) continue
        constraints.push({ name, type, columns: [], definition: cond })
        continue
      }
      const k: ConstraintInfo = { name, type, columns: colsOf(schema, name) }
      if (type === 'foreign') {
        k.refSchema = str(r['r_owner'])
        k.refTable = str(r['r_table'])
        k.refColumns = colsOf(str(r['r_owner']), str(r['r_name']))
        k.onDelete = str(r['del']) || undefined
      }
      if (optStr(r['index_name'])) constraintIndexes.set(str(r['index_name']), name)
      constraints.push(k)
    }
    const pkName = constraints.find((k) => k.type === 'primary')?.name

    const ixRows = await this.all(
      `SELECT i.index_name AS "name", i.index_type AS "type", i.uniqueness AS "uniq",
              ic.column_name AS "col", ic.column_position AS "pos", ic.descend AS "descend"
       FROM all_indexes i
       JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
       WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type <> 'LOB'
       ORDER BY i.index_name, ic.column_position`,
      [schema, table]
    )
    // Function-based index columns are hidden SYS_NC… columns; the expression is in ALL_IND_EXPRESSIONS (a LONG).
    const exprRows = await this.all(
      `SELECT index_name AS "name", column_position AS "pos", column_expression AS "expr"
       FROM all_ind_expressions WHERE table_owner = :1 AND table_name = :2`,
      [schema, table]
    )
    const exprs = new Map(exprRows.map((r) => [`${str(r['name'])}\u0001${str(r['pos'])}`, str(r['expr'])]))
    const ixMap = new Map<string, IndexInfo>()
    for (const r of ixRows) {
      const name = str(r['name'])
      let ix = ixMap.get(name)
      if (!ix) {
        const type = str(r['type']).replace(/^FUNCTION-BASED\s+/, '')
        ix = {
          name,
          columns: [],
          unique: str(r['uniq']) === 'UNIQUE',
          primary: constraintIndexes.get(name) === pkName && pkName !== undefined,
          type: type === 'NORMAL' ? undefined : type
        }
        ixMap.set(name, ix)
      }
      const expr = exprs.get(`${name}\u0001${str(r['pos'])}`)
      ix.columns.push(expr ?? str(r['col']))
    }
    const indexes = [...ixMap.values()].sort((a, b) => Number(b.primary) - Number(a.primary))
    for (const ix of indexes) ix.constraint = constraintIndexes.get(ix.name)
    const comment = await this.all(
      'SELECT comments AS "c" FROM all_tab_comments WHERE owner = :1 AND table_name = :2',
      [schema, table]
    )
    return { columns, constraints, indexes, comment: optStr(comment[0]?.['c']) }
  }

  /** DBMS_METADATA's DDL for an object, as a CLOB fetched as text. */
  private async metadataDdl(type: string, schema: string, name: string): Promise<string> {
    await this.conn.execute(
      `BEGIN
         DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', TRUE);
         DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'PRETTY', TRUE);
       END;`
    )
    const r = await this.conn.execute<unknown[]>(
      'SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM dual',
      [type, name, schema],
      { outFormat: oracledb.OUT_FORMAT_ARRAY, fetchTypeHandler }
    )
    return str(r.rows?.[0]?.[0]).replace(/^\s+/, '')
  }

  async objectDdl(o: SchemaObject): Promise<string> {
    const TYPES: Record<ObjectKind, string> = {
      table: 'TABLE',
      view: 'VIEW',
      materialized_view: 'MATERIALIZED_VIEW',
      index: 'INDEX',
      sequence: 'SEQUENCE',
      procedure: 'PROCEDURE',
      function: 'FUNCTION',
      package: 'PACKAGE',
      trigger: 'TRIGGER'
    }
    try {
      return `${(await this.metadataDdl(TYPES[o.kind], o.schema, o.name)).trimEnd()}\n`
    } catch (e) {
      // Without SELECT_CATALOG_ROLE, DBMS_METADATA only serves the user's own schema.
      if (o.kind === 'table') return tableDdl('oracle', o.schema, o.name, await this.describeTable(o.schema, o.name))
      if (['procedure', 'function', 'package', 'trigger', 'view'].includes(o.kind)) {
        return (await this.objectSource(o)).parts.map((p) => p.text).join('\n')
      }
      throw e
    }
  }

  /** Text of a stored PL/SQL unit from ALL_SOURCE, or null when it has none (a package without a body). */
  private async storedSource(schema: string, name: string, type: string): Promise<string | null> {
    const rows = await this.all(
      `SELECT text AS "text" FROM all_source WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY line`,
      [schema, name, type]
    )
    if (!rows.length) return null
    return rows.map((r) => str(r['text'])).join('')
  }

  async objectSource(o: SchemaObject): Promise<ObjectSource> {
    // Unqualified names, including the object's own, resolve in the object's schema.
    const setup = [`ALTER SESSION SET CURRENT_SCHEMA = "${o.schema.replaceAll('"', '""')}"`]
    if (o.kind === 'view') {
      let text: string
      try {
        text = (await this.metadataDdl('VIEW', o.schema, o.name)).trimEnd()
      } catch {
        const r = await this.all('SELECT text AS "text" FROM all_views WHERE owner = :1 AND view_name = :2', [
          o.schema,
          o.name
        ])
        text = `CREATE OR REPLACE VIEW "${o.name}" AS\n${str(r[0]?.['text']).trimEnd()};`
      }
      return { setup, parts: [{ label: 'Source', text: `${text}\n` }] }
    }
    const types: Partial<Record<ObjectKind, [string, string][]>> = {
      procedure: [['Source', 'PROCEDURE']],
      function: [['Source', 'FUNCTION']],
      trigger: [['Source', 'TRIGGER']],
      package: [
        ['Specification', 'PACKAGE'],
        ['Body', 'PACKAGE BODY']
      ]
    }
    const wanted = types[o.kind]
    if (!wanted) throw new Error(`Oracle has no editable source for ${o.kind.replace('_', ' ')}s`)
    const parts: SourcePart[] = []
    for (const [label, type] of wanted) {
      const text = await this.storedSource(o.schema, o.name, type)
      if (text === null) {
        if (type === 'PACKAGE BODY') {
          parts.push({
            label,
            type,
            text: `CREATE OR REPLACE PACKAGE BODY "${o.name}" AS\n\nEND;\n/\n`
          })
          continue
        }
        throw new Error(`The source of ${o.schema}.${o.name} is not available to your account.`)
      }
      parts.push({ label, type, text: `CREATE OR REPLACE ${text.trimEnd()}\n/\n` })
    }
    return { setup, parts }
  }

  async explain(sql: string, binds: BindValue[], analyze: boolean): Promise<ExplainResult> {
    if (analyze)
      throw new Error('Oracle shows the estimated plan here; use DBMS_XPLAN.DISPLAY_CURSOR for actual statistics.')
    void binds // EXPLAIN PLAN does not need bind values.
    await this.closeOpen()
    const id = `MX${Date.now().toString(36).toUpperCase()}`
    // EXPLAIN PLAN writes PLAN_TABLE: clean up, and commit only if no transaction of the user's was open.
    const hadTransaction = Boolean(this.conn.transactionInProgress)
    try {
      try {
        await this.conn.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${withoutTerminator(sql)}`)
      } catch (e) {
        throw oracleError(e, sql)
      }
      const rows = await this.all(
        `SELECT id AS "id", parent_id AS "parent_id", operation AS "operation", options AS "options",
                object_owner AS "owner", object_name AS "object", cost AS "cost", cardinality AS "rows",
                access_predicates AS "access", filter_predicates AS "filter"
         FROM plan_table WHERE statement_id = :1 ORDER BY id`,
        [id]
      )
      const text = await this.all(
        `SELECT plan_table_output AS "line" FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :1, 'TYPICAL'))`,
        [id]
      )
      return {
        plans: oraclePlan(
          rows.map((r) => ({
            id: Number(r['id']),
            parentId: r['parent_id'] === null ? null : Number(r['parent_id']),
            operation: str(r['operation']),
            options: optStr(r['options']),
            objectOwner: optStr(r['owner']),
            objectName: optStr(r['object']),
            cost: r['cost'] === null ? null : Number(r['cost']),
            cardinality: r['rows'] === null ? null : Number(r['rows']),
            accessPredicates: optStr(r['access']),
            filterPredicates: optStr(r['filter'])
          }))
        ),
        raw: text.map((r) => str(r['line'])).join('\n'),
        analyzed: false
      }
    } finally {
      await this.conn.execute('DELETE FROM plan_table WHERE statement_id = :1', [id]).catch(() => undefined)
      if (!hadTransaction) await this.conn.commit().catch(() => undefined)
    }
  }

  async listSessions(): Promise<ServerSession[]> {
    let rows: Row[]
    try {
      rows = await this.all(`
        SELECT s.sid AS "sid", s.serial# AS "serial", s.username AS "username", s.program AS "program",
               s.machine AS "machine", s.status AS "status", s.state AS "state", s.event AS "event",
               q.sql_text AS "sql_text", s.last_call_et * 1000 AS "ms", s.blocking_session AS "blocker",
               CASE WHEN s.sid = SYS_CONTEXT('USERENV', 'SID') THEN 1 ELSE 0 END AS "cur"
        FROM v$session s
        LEFT JOIN v$sql q ON q.sql_id = s.sql_id AND q.child_number = s.sql_child_number
        WHERE s.type = 'USER'
        ORDER BY s.sid`)
    } catch (e) {
      throw monitorError(e)
    }
    const idOf = new Map(rows.map((r) => [str(r['sid']), `${str(r['sid'])},${str(r['serial'])}`]))
    return rows.map((r) => {
      const blocker = optStr(r['blocker'])
      return {
        id: `${str(r['sid'])},${str(r['serial'])}`,
        user: optStr(r['username']) ?? undefined,
        program: optStr(r['program']) ?? undefined,
        client: optStr(r['machine']) ?? undefined,
        state: str(r['status']).toLowerCase(),
        wait: str(r['state']) === 'WAITING' ? (optStr(r['event']) ?? undefined) : undefined,
        sql: optStr(r['sql_text']) ?? undefined,
        durationMs: Number(r['ms'] ?? 0),
        blockedBy: blocker ? [idOf.get(blocker) ?? blocker] : [],
        current: bool(r['cur'])
      }
    })
  }

  async killSession(id: string, what: 'query' | 'session'): Promise<void> {
    if (!/^\d+,\d+$/.test(id)) throw new Error(`Not an Oracle session id ("sid,serial#"): ${id}`)
    try {
      await this.conn.execute(
        what === 'query' ? `ALTER SYSTEM CANCEL SQL '${id}'` : `ALTER SYSTEM KILL SESSION '${id}' IMMEDIATE`
      )
    } catch (e) {
      if (/ORA-01031/.test(errorMessage(e)))
        throw new Error('Your account lacks the ALTER SYSTEM privilege needed to end sessions.', { cause: e })
      throw e
    }
  }

  async listLocks(): Promise<LockInfo[]> {
    let rows: Row[]
    try {
      rows = await this.all(`
        SELECT l.sid AS "sid", s.serial# AS "serial", l.type AS "type", l.lmode AS "lmode", l.request AS "request",
               o.owner || '.' || o.object_name AS "obj"
        FROM v$lock l
        JOIN v$session s ON s.sid = l.sid
        LEFT JOIN all_objects o ON l.type = 'TM' AND o.object_id = l.id1
        WHERE l.type IN ('TM', 'TX', 'UL') AND l.sid <> SYS_CONTEXT('USERENV', 'SID')
        ORDER BY l.request DESC, l.sid`)
    } catch (e) {
      throw monitorError(e)
    }
    return rows.map((r) => {
      const request = Number(r['request'] ?? 0)
      const held = Number(r['lmode'] ?? 0)
      return {
        sessionId: `${str(r['sid'])},${str(r['serial'])}`,
        object: optStr(r['obj']) ?? undefined,
        type: { TM: 'table', TX: 'transaction', UL: 'user' }[str(r['type'])] ?? str(r['type']),
        mode: LOCK_MODES[request > 0 ? request : held] ?? String(request || held),
        granted: request === 0
      }
    })
  }

  async topStatements(limit: number): Promise<TopStatement[]> {
    let rows: Row[]
    try {
      rows = await this.all(
        `SELECT * FROM (
           SELECT sql_text AS "sql_text", executions AS "calls", elapsed_time / 1000 AS "total_ms",
                  elapsed_time / 1000 / NULLIF(executions, 0) AS "mean_ms", rows_processed AS "row_count"
           FROM v$sqlarea ORDER BY elapsed_time DESC
         ) WHERE ROWNUM <= :1`,
        [limit]
      )
    } catch (e) {
      throw monitorError(e)
    }
    return rows.map((r) => ({
      sql: str(r['sql_text']),
      calls: Number(r['calls']),
      totalMs: Number(r['total_ms']),
      meanMs: r['mean_ms'] === null ? null : Number(r['mean_ms']),
      rows: Number(r['row_count'])
    }))
  }

  async serverMetrics(): Promise<ServerMetric[]> {
    let stats: Row[]
    let sessions: Row[]
    try {
      stats = await this.all(
        `SELECT name AS "name", value AS "value" FROM v$sysstat
         WHERE name IN ('user commits', 'user rollbacks', 'execute count', 'session logical reads',
                        'physical reads', 'redo size', 'parse count (hard)')`
      )
      sessions = await this.all(
        `SELECT COUNT(*) AS "total", SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END) AS "active"
         FROM v$session WHERE type = 'USER'`
      )
    } catch (e) {
      throw monitorError(e)
    }
    const v = new Map(stats.map((r) => [str(r['name']), Number(r['value'])]))
    const c = (name: string, label: string, unit?: ServerMetric['unit']): ServerMetric => ({
      key: name,
      label,
      value: v.get(name) ?? 0,
      kind: 'counter',
      unit
    })
    return [
      { key: 'sessions', label: 'Sessions', value: Number(sessions[0]?.['total'] ?? 0), kind: 'gauge' },
      { key: 'active', label: 'Active sessions', value: Number(sessions[0]?.['active'] ?? 0), kind: 'gauge' },
      c('execute count', 'Executions'),
      c('user commits', 'Commits'),
      c('user rollbacks', 'Rollbacks'),
      c('session logical reads', 'Logical reads'),
      c('physical reads', 'Physical reads'),
      c('parse count (hard)', 'Hard parses'),
      c('redo size', 'Redo', 'bytes')
    ]
  }

  async compileErrors(o: SchemaObject, type: string): Promise<CompileError[]> {
    const rows = await this.all(
      `SELECT line AS "line", position AS "position", text AS "text", attribute AS "attribute"
       FROM all_errors WHERE owner = :1 AND name = :2 AND type = :3 ORDER BY sequence`,
      [o.schema, o.name, type]
    )
    return rows.map((r) => ({
      line: Number(r['line']),
      column: Number(r['position']),
      message: str(r['text']).trim(),
      severity: str(r['attribute']) || 'ERROR'
    }))
  }

  async close(): Promise<void> {
    await this.closeOpen()
    await this.conn.close()
  }
}

export const openOracle: SessionFactory = async (config, secrets, options) => {
  const privilege = config.oracle?.privilege
  const conn = await oracledb.getConnection({
    user: config.user || undefined,
    password: secrets.password,
    connectString: oracleConnectString(config),
    configDir: config.oracle?.connectionType === 'tns' ? config.oracle.configDir || undefined : undefined,
    privilege: privilege && privilege !== 'none' ? PRIVILEGES[privilege] : undefined,
    connectTimeout: 15
  })
  const serverOutput = Boolean(options?.serverOutput)
  try {
    // ISO formats: dates read back exactly as they must be written, whatever the server's NLS defaults.
    await conn.execute(
      `ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'
       NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'`
    )
    if (serverOutput) await conn.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;')
  } catch (e) {
    await conn.close().catch(() => undefined)
    throw e
  }
  return new OracleSession(conn, serverOutput)
}
