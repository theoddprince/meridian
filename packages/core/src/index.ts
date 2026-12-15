/**
 * Engine-neutral types shared by every process. This entry point is pure TypeScript
 * (safe for the renderer). Node-only driver code lives in `@meridian/core/drivers`.
 */
export type EngineId = 'oracle' | 'postgres' | 'mssql' | 'mysql' | 'sqlite'

export type ObjectKind =
  'table' | 'view' | 'materialized_view' | 'index' | 'sequence' | 'procedure' | 'function' | 'package' | 'trigger'

export interface EngineInfo {
  label: string
  defaultPort?: number
  defaultUser?: string
  /** Word the engine uses for a schema-level namespace, as shown in the tree. */
  schemaNoun: string
  kinds: readonly ObjectKind[]
  /** EXPLAIN can run the statement and report actual rows and times. */
  explainAnalyze: boolean
  /** Has server sessions, locks and statistics to monitor (SQLite runs inside the app). */
  monitor: boolean
  /**
   * One server holds several databases that a connection can only see one at a time, so the tree lists them
   * and opens each on its own session. (MySQL calls its schemas databases and already shows them all.)
   */
  databases: boolean
}

export const ENGINES: Record<EngineId, EngineInfo> = {
  oracle: {
    label: 'Oracle',
    defaultPort: 1521,
    schemaNoun: 'Schema',
    kinds: ['table', 'view', 'materialized_view', 'index', 'sequence', 'procedure', 'function', 'package', 'trigger'],
    explainAnalyze: false,
    monitor: true,
    databases: false
  },
  postgres: {
    label: 'PostgreSQL',
    defaultPort: 5432,
    defaultUser: 'postgres',
    schemaNoun: 'Schema',
    kinds: ['table', 'view', 'materialized_view', 'index', 'sequence', 'procedure', 'function', 'trigger'],
    explainAnalyze: true,
    monitor: true,
    databases: true
  },
  mssql: {
    label: 'SQL Server',
    defaultPort: 1433,
    defaultUser: 'sa',
    schemaNoun: 'Schema',
    kinds: ['table', 'view', 'index', 'sequence', 'procedure', 'function', 'trigger'],
    explainAnalyze: true,
    monitor: true,
    databases: true
  },
  mysql: {
    label: 'MySQL / MariaDB',
    defaultPort: 3306,
    defaultUser: 'root',
    schemaNoun: 'Database',
    kinds: ['table', 'view', 'index', 'procedure', 'function', 'trigger'],
    explainAnalyze: true,
    monitor: true,
    databases: false
  },
  sqlite: {
    label: 'SQLite',
    schemaNoun: 'Database',
    kinds: ['table', 'view', 'index', 'trigger'],
    explainAnalyze: false,
    monitor: false,
    databases: false
  }
}

export const ENGINE_IDS = Object.keys(ENGINES) as EngineId[]

export const KIND_LABELS: Record<ObjectKind, string> = {
  table: 'Tables',
  view: 'Views',
  materialized_view: 'Materialized Views',
  index: 'Indexes',
  sequence: 'Sequences',
  procedure: 'Procedures',
  function: 'Functions',
  package: 'Packages',
  trigger: 'Triggers'
}

export function engineLabel(engine: EngineId): string {
  return ENGINES[engine].label
}

export type Environment = 'dev' | 'test' | 'staging' | 'prod'

export const ENVIRONMENTS: Record<Environment, { label: string; color: string }> = {
  dev: { label: 'Development', color: '#16a34a' },
  test: { label: 'Test', color: '#2563eb' },
  staging: { label: 'Staging', color: '#d97706' },
  prod: { label: 'Production', color: '#dc2626' }
}

export type SslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full'

export interface SslOptions {
  mode: SslMode
  /** Paths to PEM files. */
  caFile?: string
  certFile?: string
  keyFile?: string
}

export interface SshOptions {
  enabled: boolean
  host: string
  port: number
  user: string
  auth: 'password' | 'key' | 'agent'
  privateKeyFile?: string
}

export interface OracleOptions {
  /** basic = host/port + service or SID; tns = alias from tnsnames.ora; custom = raw connect string */
  connectionType: 'basic' | 'tns' | 'custom'
  serviceName?: string
  sid?: string
  tnsAlias?: string
  /** Folder that contains tnsnames.ora (TNS_ADMIN). */
  configDir?: string
  connectString?: string
  privilege?: 'none' | 'SYSDBA' | 'SYSOPER' | 'SYSBACKUP' | 'SYSDG' | 'SYSKM'
}

export interface MssqlOptions {
  instanceName?: string
  trustServerCertificate?: boolean
}

/** Saved connection. Never contains secrets; those are stored encrypted by the main process. */
export interface ConnectionConfig {
  id: string
  name: string
  engine: EngineId
  group?: string
  environment: Environment
  host?: string
  port?: number
  database?: string
  user?: string
  savePassword: boolean
  /** SQLite file path. */
  filePath?: string
  ssl?: SslOptions
  ssh?: SshOptions
  oracle?: OracleOptions
  mssql?: MssqlOptions
  /** List every database on the server in the tree, not only `database` (engines with `databases`). Default on. */
  showAllDatabases?: boolean
}

export interface ConnectionSecrets {
  password?: string
  sshPassword?: string
  sshPassphrase?: string
}

/** What the renderer sees: config plus which secrets are stored (never the secrets themselves). */
export interface ConnectionSummary extends ConnectionConfig {
  hasPassword: boolean
  hasSshPassword: boolean
  hasSshPassphrase: boolean
}

/** Joins a saved connection's id and a database on the same server into the id of a connection to that database. */
const DATABASE_SEP = '\u0002'

export function databaseConnectionId(connectionId: string, database: string): string {
  return connectionId + DATABASE_SEP + database
}

/** Splits an id from `databaseConnectionId`; a saved connection's own id has no database. */
export function splitConnectionId(id: string): { connectionId: string; database?: string } {
  const i = id.indexOf(DATABASE_SEP)
  return i < 0 ? { connectionId: id } : { connectionId: id.slice(0, i), database: id.slice(i + 1) }
}

/** A database on the server, as listed by engines with `databases`. */
export interface DatabaseInfo {
  name: string
  /** The database the session is connected to. */
  isDefault: boolean
  isSystem: boolean
}

export interface SchemaInfo {
  name: string
  isDefault: boolean
  isSystem: boolean
}

export interface SchemaObject {
  schema: string
  name: string
  kind: ObjectKind
  /** Owning table for indexes and triggers. */
  table?: string
  /** e.g. Oracle INVALID objects, disabled triggers. */
  status?: 'valid' | 'invalid' | 'disabled'
  /** Argument list for functions/procedures, so overloads can be told apart, e.g. "integer, text". */
  signature?: string
}

export interface ColumnInfo {
  name: string
  dataType: string
  nullable: boolean
  defaultValue?: string | null
  primaryKey: boolean
  position: number
  /** Filled in by the database: identity, AUTO_INCREMENT, serial, SQLite INTEGER PRIMARY KEY. */
  identity?: boolean
  /** Computed (generated) column; never written. */
  generated?: boolean
  comment?: string | null
}

export type ConstraintType = 'primary' | 'unique' | 'foreign' | 'check'

export interface ConstraintInfo {
  name: string
  type: ConstraintType
  columns: string[]
  /** Foreign keys: the referenced table and columns. */
  refSchema?: string
  refTable?: string
  refColumns?: string[]
  onDelete?: string
  onUpdate?: string
  /** Check constraints: the condition. */
  definition?: string
}

export interface IndexInfo {
  name: string
  /** Column names, or expressions for function-based indexes. */
  columns: string[]
  unique: boolean
  /** The index that backs the primary key. */
  primary: boolean
  /** Access method or index type when it is not the default (gin, BITMAP, CLUSTERED…). */
  type?: string
  /** The engine's own CREATE INDEX text, when it provides one (PostgreSQL). */
  definition?: string
  /** The constraint this index enforces, when its name differs from the index's own. */
  constraint?: string
}

/** Everything the table viewer and designer show about one table. */
export interface TableDetails {
  columns: ColumnInfo[]
  constraints: ConstraintInfo[]
  indexes: IndexInfo[]
  comment?: string | null
}

/** One editable unit of an object's source: Oracle packages have a spec and a body. */
export interface SourcePart {
  label: string
  /** A complete statement that replaces the object, e.g. CREATE OR REPLACE …. */
  text: string
  /** Engine type name used to look up compile errors (Oracle: "PACKAGE BODY"). */
  type?: string
}

export interface ObjectSource {
  parts: SourcePart[]
  /** Statements to run first in the compiling session (e.g. switching the current schema). */
  setup?: string[]
  /** Shown above the editor, e.g. that MySQL drops and recreates routines. */
  note?: string
}

/** A compile error the server stored for an object (Oracle USER_ERRORS). Lines are 1-based. */
export interface CompileError {
  line: number
  column: number
  message: string
  /** "ERROR" or "WARNING". */
  severity: string
}

/** How a column's values are displayed, aligned and written as SQL literals. */
export type ValueKind = 'number' | 'text' | 'datetime' | 'binary' | 'boolean' | 'json' | 'other'

export interface QueryColumn {
  name: string
  /** Native type name as reported by the driver, e.g. "NUMBER", "int4", "varchar". */
  type?: string
  kind?: ValueKind
}

/**
 * A value as it travels to the UI: numbers that fit a double stay numbers, everything else
 * (big integers, decimals, dates, binary as 0x…, JSON) becomes text the engine would show.
 */
export type Cell = string | number | boolean | null

export interface QueryResult {
  columns: QueryColumn[]
  rows: unknown[][]
  rowsAffected?: number
  elapsedMs: number
}

/** A bind variable value. `name` is the placeholder as written (":id", "$1", "@id") or "?n" for anonymous ones. */
export interface BindValue {
  name: string
  value: string | number | null
}

/** One page of a result set. */
export interface ResultPage {
  rows: Cell[][]
  /** No more rows to fetch. */
  done: boolean
}

/** One result of a statement: a set of rows, or a count of affected rows. */
export interface StatementResult {
  /** Set for row results; use it to fetch further pages. */
  cursorId?: string
  columns?: QueryColumn[]
  page?: ResultPage
  rowsAffected?: number
}

export interface ExecuteResponse {
  results: StatementResult[]
  /** DBMS_OUTPUT, RAISE NOTICE, PRINT and similar server messages. */
  messages: string[]
  elapsedMs: number
  transactionOpen: boolean
}

/** A database error with the position the server reported, when it did. */
export interface ExecError {
  message: string
  /** 0-based character offset into the statement text. */
  offset?: number
  /** 1-based line within the statement text. */
  line?: number
  code?: string
}

/** A connection to the server, as the session browser lists it. */
export interface ServerSession {
  /** What killSession takes: the pid, SPID, thread id, or "sid,serial#" on Oracle. */
  id: string
  user?: string
  database?: string
  program?: string
  client?: string
  /** active, idle, idle in transaction, sleeping, … as the engine words it. */
  state?: string
  wait?: string
  /** The statement running now, or the last one. */
  sql?: string
  /** How long the current statement (or state) has lasted. */
  durationMs?: number
  /** Sessions this one waits for. */
  blockedBy: string[]
  /** The session Meridian uses to read this list. */
  current: boolean
}

export interface LockInfo {
  sessionId: string
  /** The locked table or other object, when the engine names one. */
  object?: string
  /** relation, row, page, transactionid, … */
  type: string
  mode: string
  /** False while the session waits for the lock. */
  granted: boolean
}

/** A statement from the server's statistics (pg_stat_statements, query stats, digest summaries, V$SQLAREA). */
export interface TopStatement {
  sql: string
  calls: number | null
  totalMs: number | null
  meanMs: number | null
  rows: number | null
}

/** A server statistic. Counters only ever grow; the dashboard charts their rate per second. */
export interface ServerMetric {
  key: string
  label: string
  value: number
  kind: 'gauge' | 'counter'
  unit?: 'count' | 'bytes' | 'percent' | 'ms'
}

export interface TestResult {
  ok: boolean
  serverVersion?: string
  elapsedMs: number
  error?: string
}

export {
  columnSql,
  constraintSql,
  createIndexSql,
  createTableSql,
  qualifiedName,
  quoteIdent,
  tableDdl,
  type ColumnDef,
  type TableDesign
} from './ddl'
export {
  mssqlPlan,
  mysqlJsonPlan,
  mysqlTreePlan,
  oraclePlan,
  parseXml,
  postgresPlan,
  sqlitePlan,
  type ExplainResult,
  type OraclePlanRow,
  type PlanNode
} from './plan'
