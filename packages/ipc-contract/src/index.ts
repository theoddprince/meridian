/**
 * Contract-first IPC between renderer, main and DB worker.
 * Every channel is declared once here; preload, main and worker are typed against it.
 */
import type {
  BindValue,
  Cell,
  ColumnInfo,
  CompileError,
  ConnectionConfig,
  ConnectionSecrets,
  ConnectionSummary,
  ExecError,
  ExplainResult,
  LockInfo,
  ObjectKind,
  ObjectSource,
  QueryColumn,
  DatabaseInfo,
  SchemaInfo,
  SchemaObject,
  ServerMetric,
  ServerSession,
  StatementResult,
  TableDetails,
  TestResult,
  TopStatement
} from '@meridian/core'
import type { SchemaSnapshot } from '@meridian/sql-tools'

export interface AppInfo {
  name: string
  version: string
  platform: NodeJS.Platform
  arch: string
  electron: string
  node: string
}

export interface WorkerHealth {
  ok: boolean
  pid: number
  uptimeMs: number
  sessions: number
}

/**
 * Changes to stored secrets sent with a save or test:
 * a string sets the value ('' is a valid empty password), null clears it, a missing key keeps it.
 */
export type SecretChanges = { [K in keyof ConnectionSecrets]?: string | null }

export interface SessionInfo {
  sessionId: string
  connectionId: string
  serverVersion: string
}

export interface SessionOpenOptions {
  /** A SQL editor session: collects server output (DBMS_OUTPUT) and records history. */
  editor?: boolean
}

/** Outcome of running one statement. Errors are data here so their position and messages survive IPC. */
export type ExecOutcome =
  | {
      ok: true
      results: StatementResult[]
      /** False while a row result still has rows to fetch; more results may follow it. */
      complete: boolean
      messages: string[]
      elapsedMs: number
      transactionOpen: boolean
    }
  | { ok: false; error: ExecError; messages: string[]; elapsedMs: number; transactionOpen: boolean }

export type FetchOutcome =
  | {
      ok: true
      rows: Cell[][]
      done: boolean
      /** Results that followed this one, read once it was exhausted. */
      following: StatementResult[]
      complete: boolean
      messages: string[]
      transactionOpen: boolean
    }
  | { ok: false; error: ExecError; messages: string[]; transactionOpen: boolean }

/** One statement of a change script; `expectRows` guards UPDATE and DELETE against rows changed meanwhile. */
export interface ApplyStatement {
  sql: string
  expectRows?: number
}

/**
 * Outcome of running a change script in one transaction: committed as a whole, or rolled back at the
 * statement that failed. Oracle and MySQL commit each DDL statement on their own, so DDL there is not undone.
 */
export type ApplyOutcome =
  | { ok: true; rowsAffected: (number | null)[]; elapsedMs: number; messages: string[] }
  | { ok: false; index: number; error: ExecError; elapsedMs: number; messages: string[] }

/** Outcome of EXPLAIN; errors are data so their position reaches the editor. */
export type ExplainOutcome =
  { ok: true; result: ExplainResult; elapsedMs: number } | { ok: false; error: ExecError; elapsedMs: number }

export type ExportFormat = 'csv' | 'json' | 'sql' | 'xlsx'
export type ImportFormat = 'csv' | 'json' | 'xlsx'

/** Progress of a long task (snapshot, export, import), pushed while it runs. */
export interface TaskProgress {
  taskId: string
  done: number
  /** Unknown while counting is not possible. */
  total?: number
  phase: string
}

export interface ExportRequest {
  sessionId: string
  taskId: string
  /** The query whose rows are written. */
  sql: string
  /** Rows to expect, for the progress bar (e.g. from SELECT COUNT(*)). */
  countSql?: string
  format: ExportFormat
  path: string
  /** Names the table in SQL INSERT exports and the sheet in Excel. */
  table?: { schema: string; name: string }
  delimiter?: string
}

export interface ImportPreview {
  /** All rows as text, header row included; capped for the preview. */
  rows: string[][]
  total: number
}

export interface ImportRequest {
  sessionId: string
  taskId: string
  path: string
  format: ImportFormat
  delimiter?: string
  /** The first row holds column names. */
  header: boolean
  schema: string
  table: string
  /** Statements that create the table first (an import into a new table). */
  create?: string[]
  /** Delete the table's rows first, in the same transaction. */
  truncate: boolean
  /** File column (0-based) → table column. */
  mapping: { source: number; column: string }[]
  /** Empty fields become NULL. */
  emptyAsNull: boolean
}

export interface HistoryEntry {
  id: number
  connectionId: string
  connectionName: string
  sql: string
  executedAt: number
  elapsedMs: number
  rowCount: number | null
  error: string | null
}

export interface HistoryQuery {
  search?: string
  connectionId?: string
  limit?: number
}

/**
 * License state. "disabled" is a build without a licensing account (development and private builds):
 * nothing is restricted. "expired" blocks opening connections until a license is activated.
 */
export type LicenseStatus =
  | { state: 'disabled' }
  | { state: 'trial'; daysLeft: number; endsAt: number }
  | { state: 'expired'; reason: string }
  | {
      state: 'licensed'
      /** The key with all but its last characters hidden. */
      key: string
      name?: string
      /** When the license itself ends (ISO), or null for a perpetual license. */
      licenseExpiry: string | null
      /** Until when the license works without reaching the licensing server. */
      offlineUntil: number
      checkedAt: number
    }

export type UpdateStatus =
  | { state: 'unsupported'; reason: string }
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'available'; version: string }
  | { state: 'none'; checkedAt: number }
  | { state: 'downloading'; version: string; percent: number }
  | { state: 'ready'; version: string }
  | { state: 'error'; message: string }

export interface AppSettings {
  /** Check for updates at start-up and every few hours, and download them in the background. */
  autoUpdate: boolean
  /** Send crash and error reports. Off unless the user turns it on; takes effect after a restart. */
  crashReports: boolean
}

export interface AppCapabilities {
  /** This build was given a crash-report destination (DSN); without one the setting does nothing. */
  crashReporting: boolean
  /** Whether crash reporting is running in this session (it starts only at launch). */
  crashReportingActive: boolean
  licensing: boolean
  updates: boolean
}

export type LegalDocument = 'eula' | 'notices' | 'privacy'

export interface Snippet {
  id: number
  name: string
  /** Text inserted; Monaco snippet syntax (${1:placeholder}) is allowed. */
  body: string
  description?: string
}

export interface OpenedFile {
  path: string
  content: string
}

export interface OpenFileOptions {
  title?: string
  filters?: { name: string; extensions: string[] }[]
  directory?: boolean
}

/** Request/response channels invoked from the renderer. */
export interface InvokeChannels {
  'app:info': { args: []; result: AppInfo }
  'worker:ping': { args: []; result: WorkerHealth }
  'dialog:openFile': { args: [options: OpenFileOptions]; result: string | null }

  'connections:list': { args: []; result: ConnectionSummary[] }
  'connections:save': { args: [config: ConnectionConfig, secrets: SecretChanges]; result: ConnectionSummary }
  'connections:duplicate': { args: [id: string]; result: ConnectionSummary }
  'connections:delete': { args: [id: string]; result: void }
  'connections:test': { args: [config: ConnectionConfig, secrets: SecretChanges]; result: TestResult }

  /** `prompted` carries secrets the user typed at connect time; they are not stored. */
  'session:open': {
    args: [connectionId: string, prompted?: ConnectionSecrets, options?: SessionOpenOptions]
    result: SessionInfo
  }
  'session:close': { args: [sessionId: string]; result: void }

  'exec:run': { args: [sessionId: string, sql: string, binds: BindValue[], pageSize: number]; result: ExecOutcome }
  'exec:fetch': { args: [sessionId: string, cursorId: string, count: number]; result: FetchOutcome }
  'exec:cancel': { args: [sessionId: string]; result: void }
  'exec:apply': { args: [sessionId: string, statements: ApplyStatement[]]; result: ApplyOutcome }
  'exec:explain': {
    args: [sessionId: string, sql: string, binds: BindValue[], analyze: boolean]
    result: ExplainOutcome
  }

  'monitor:sessions': { args: [sessionId: string]; result: ServerSession[] }
  'monitor:kill': { args: [sessionId: string, target: string, what: 'query' | 'session']; result: void }
  'monitor:locks': { args: [sessionId: string]; result: LockInfo[] }
  'monitor:top': { args: [sessionId: string, limit: number]; result: TopStatement[] }
  'monitor:metrics': { args: [sessionId: string]; result: ServerMetric[] }
  /** Returns whether a transaction is still open afterwards. */
  'tx:autocommit': { args: [sessionId: string, on: boolean]; result: boolean }
  'tx:commit': { args: [sessionId: string]; result: boolean }
  'tx:rollback': { args: [sessionId: string]; result: boolean }

  'history:list': { args: [query: HistoryQuery]; result: HistoryEntry[] }
  'history:delete': { args: [id: number]; result: void }
  'history:clear': { args: []; result: void }
  'snippets:list': { args: []; result: Snippet[] }
  'snippets:save': { args: [snippet: Omit<Snippet, 'id'> & { id?: number }]; result: Snippet }
  'snippets:delete': { args: [id: number]; result: void }

  /**
   * Reply to 'app:close-requested'. "pending" means the renderer is asking the user (uncommitted work,
   * unsaved text); "close" and "cancel" are the final answer.
   */
  'app:close-reply': { args: [decision: 'pending' | 'close' | 'cancel']; result: void }

  'file:open': { args: []; result: OpenedFile | null }
  /** Writes to `path`, or asks for a path when it is null. Returns the path written, or null if cancelled. */
  'file:save': { args: [path: string | null, content: string, suggestedName?: string]; result: string | null }

  'dialog:saveFile': {
    args: [options: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }]
    result: string | null
  }

  /** Writes a file the user chose with dialog:saveFile; `base64` for binary content. */
  'file:write': { args: [path: string, content: string, encoding: 'utf8' | 'base64']; result: void }
  'tools:snapshot': { args: [sessionId: string, schema: string, taskId: string]; result: SchemaSnapshot }
  'tools:read-table': {
    args: [
      sessionId: string,
      schema: string,
      table: string,
      columns: string[],
      orderBy: string[],
      limit: number,
      taskId: string
    ]
    result: { columns: QueryColumn[]; rows: Cell[][]; truncated: boolean }
  }
  'tools:export': { args: [request: ExportRequest]; result: { rows: number } }
  'tools:preview-import': { args: [path: string, format: ImportFormat, delimiter?: string]; result: ImportPreview }
  'tools:import': { args: [request: ImportRequest]; result: { rows: number } }
  'tools:cancel': { args: [taskId: string]; result: void }

  'meta:databases': { args: [sessionId: string]; result: DatabaseInfo[] }
  'meta:schemas': { args: [sessionId: string]; result: SchemaInfo[] }
  'meta:objects': { args: [sessionId: string, schema: string, kind: ObjectKind]; result: SchemaObject[] }
  'meta:columns': { args: [sessionId: string, schema: string, table: string]; result: ColumnInfo[] }
  'meta:table': { args: [sessionId: string, schema: string, table: string]; result: TableDetails }
  'meta:ddl': { args: [sessionId: string, object: SchemaObject]; result: string }
  'meta:source': { args: [sessionId: string, object: SchemaObject]; result: ObjectSource }
  'meta:errors': { args: [sessionId: string, object: SchemaObject, type: string]; result: CompileError[] }

  'settings:get': { args: []; result: { settings: AppSettings; capabilities: AppCapabilities } }
  'settings:set': { args: [changes: Partial<AppSettings>]; result: AppSettings }
  'license:status': { args: []; result: LicenseStatus }
  'license:activate': { args: [key: string]; result: LicenseStatus }
  'license:deactivate': { args: []; result: LicenseStatus }
  'update:status': { args: []; result: UpdateStatus }
  'update:check': { args: []; result: UpdateStatus }
  /** Quits and installs a downloaded update; the usual close prompts still apply. */
  'update:install': { args: []; result: void }
  /** Text of a document shipped with the app. */
  'app:legal': { args: [doc: LegalDocument]; result: string }
  /** An error the renderer could not handle; sent on only if the user turned crash reports on. */
  'app:report-error': { args: [error: { message: string; stack?: string; source: string }]; result: void }
  'app:open-external': { args: [url: string]; result: void }
}

export type InvokeChannel = keyof InvokeChannels

export const INVOKE_CHANNELS = [
  'app:info',
  'worker:ping',
  'dialog:openFile',
  'connections:list',
  'connections:save',
  'connections:duplicate',
  'connections:delete',
  'connections:test',
  'session:open',
  'session:close',
  'exec:run',
  'exec:fetch',
  'exec:cancel',
  'exec:apply',
  'exec:explain',
  'monitor:sessions',
  'monitor:kill',
  'monitor:locks',
  'monitor:top',
  'monitor:metrics',
  'tx:autocommit',
  'tx:commit',
  'tx:rollback',
  'history:list',
  'history:delete',
  'history:clear',
  'snippets:list',
  'snippets:save',
  'snippets:delete',
  'app:close-reply',
  'file:open',
  'file:save',
  'dialog:saveFile',
  'file:write',
  'tools:snapshot',
  'tools:read-table',
  'tools:export',
  'tools:preview-import',
  'tools:import',
  'tools:cancel',
  'meta:databases',
  'meta:schemas',
  'meta:objects',
  'meta:columns',
  'meta:table',
  'meta:ddl',
  'meta:source',
  'meta:errors',
  'settings:get',
  'settings:set',
  'license:status',
  'license:activate',
  'license:deactivate',
  'update:status',
  'update:check',
  'update:install',
  'app:legal',
  'app:report-error',
  'app:open-external'
] as const satisfies readonly InvokeChannel[]

/** Events pushed from main to the renderer. */
export interface EventChannels {
  'menu:new-connection': []
  'menu:new-editor': []
  'menu:open-file': []
  'menu:save-file': []
  'menu:save-file-as': []
  /** The user asked to close the window; reply with 'app:close-reply'. */
  'app:close-requested': []
  /** The DB worker restarted; every open session is gone. */
  'sessions:reset': [reason: string]
  'task:progress': [progress: TaskProgress]
  'menu:compare': []
  'menu:import': []
  'update:status': [status: UpdateStatus]
  'license:status': [status: LicenseStatus]
  'menu:settings': []
  'menu:license': []
  'menu:about': []
}

export type EventChannel = keyof EventChannels

export const EVENT_CHANNELS = [
  'menu:new-connection',
  'menu:new-editor',
  'menu:open-file',
  'menu:save-file',
  'menu:save-file-as',
  'app:close-requested',
  'sessions:reset',
  'task:progress',
  'menu:compare',
  'menu:import',
  'update:status',
  'license:status',
  'menu:settings',
  'menu:license',
  'menu:about'
] as const satisfies readonly EventChannel[]

/** API exposed on `window.meridian` by the preload script. */
export interface MeridianApi {
  invoke<C extends InvokeChannel>(channel: C, ...args: InvokeChannels[C]['args']): Promise<InvokeChannels[C]['result']>
  /** Subscribes to a main-process event; returns an unsubscribe function. */
  on<E extends EventChannel>(channel: E, listener: (...args: EventChannels[E]) => void): () => void
}

/** Methods served by the DB worker (utilityProcess). */
export interface WorkerMethods {
  ping: { params: void; result: WorkerHealth }
  test: { params: { config: ConnectionConfig; secrets: ConnectionSecrets }; result: TestResult }
  open: {
    params: { config: ConnectionConfig; secrets: ConnectionSecrets; editor?: boolean }
    result: { sessionId: string; serverVersion: string }
  }
  execute: {
    params: { sessionId: string; sql: string; binds: BindValue[]; pageSize: number }
    result: ExecOutcome
  }
  fetch: { params: { sessionId: string; cursorId: string; count: number }; result: FetchOutcome }
  cancel: { params: { sessionId: string }; result: void }
  autocommit: { params: { sessionId: string; on: boolean }; result: boolean }
  commit: { params: { sessionId: string }; result: boolean }
  rollback: { params: { sessionId: string }; result: boolean }
  close: { params: { sessionId: string }; result: void }
  databases: { params: { sessionId: string }; result: DatabaseInfo[] }
  schemas: { params: { sessionId: string }; result: SchemaInfo[] }
  objects: { params: { sessionId: string; schema: string; kind: ObjectKind }; result: SchemaObject[] }
  columns: { params: { sessionId: string; schema: string; table: string }; result: ColumnInfo[] }
  describe: { params: { sessionId: string; schema: string; table: string }; result: TableDetails }
  ddl: { params: { sessionId: string; object: SchemaObject }; result: string }
  source: { params: { sessionId: string; object: SchemaObject }; result: ObjectSource }
  errors: { params: { sessionId: string; object: SchemaObject; type: string }; result: CompileError[] }
  apply: { params: { sessionId: string; statements: ApplyStatement[] }; result: ApplyOutcome }
  explain: { params: { sessionId: string; sql: string; binds: BindValue[]; analyze: boolean }; result: ExplainOutcome }
  sessions: { params: { sessionId: string }; result: ServerSession[] }
  kill: { params: { sessionId: string; target: string; what: 'query' | 'session' }; result: void }
  locks: { params: { sessionId: string }; result: LockInfo[] }
  top: { params: { sessionId: string; limit: number }; result: TopStatement[] }
  metrics: { params: { sessionId: string }; result: ServerMetric[] }
  snapshot: { params: { sessionId: string; schema: string; taskId: string }; result: SchemaSnapshot }
  readTable: {
    params: {
      sessionId: string
      schema: string
      table: string
      columns: string[]
      orderBy: string[]
      limit: number
      taskId: string
    }
    result: { columns: QueryColumn[]; rows: Cell[][]; truncated: boolean }
  }
  exportData: { params: ExportRequest; result: { rows: number } }
  previewImport: { params: { path: string; format: ImportFormat; delimiter?: string }; result: ImportPreview }
  importData: { params: ImportRequest; result: { rows: number } }
  cancelTask: { params: { taskId: string }; result: void }
}

export type WorkerMethod = keyof WorkerMethods

/** Messages between main process and DB worker. */
export interface WorkerRequest {
  id: number
  method: WorkerMethod
  params?: unknown
}

export interface WorkerResponse {
  id: number
  result?: unknown
  error?: { message: string; code?: string }
}

/** Pushed by the worker without a request: progress of a running task. */
export interface WorkerEvent {
  event: 'progress'
  progress: TaskProgress
}
