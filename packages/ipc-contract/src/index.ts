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
  SchemaInfo,
  SchemaObject,
  ServerMetric,
  ServerSession,
  StatementResult,
  TableDetails,
  TestResult,
  TopStatement
} from '@meridian/core'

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

  'meta:schemas': { args: [sessionId: string]; result: SchemaInfo[] }
  'meta:objects': { args: [sessionId: string, schema: string, kind: ObjectKind]; result: SchemaObject[] }
  'meta:columns': { args: [sessionId: string, schema: string, table: string]; result: ColumnInfo[] }
  'meta:table': { args: [sessionId: string, schema: string, table: string]; result: TableDetails }
  'meta:ddl': { args: [sessionId: string, object: SchemaObject]; result: string }
  'meta:source': { args: [sessionId: string, object: SchemaObject]; result: ObjectSource }
  'meta:errors': { args: [sessionId: string, object: SchemaObject, type: string]; result: CompileError[] }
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
  'meta:schemas',
  'meta:objects',
  'meta:columns',
  'meta:table',
  'meta:ddl',
  'meta:source',
  'meta:errors'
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
}

export type EventChannel = keyof EventChannels

export const EVENT_CHANNELS = [
  'menu:new-connection',
  'menu:new-editor',
  'menu:open-file',
  'menu:save-file',
  'menu:save-file-as',
  'app:close-requested',
  'sessions:reset'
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
