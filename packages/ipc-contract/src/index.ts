/**
 * Contract-first IPC between renderer, main and DB worker.
 * Every channel is declared once here; preload, main and worker are typed against it.
 */
import type {
  ColumnInfo,
  ConnectionConfig,
  ConnectionSecrets,
  ConnectionSummary,
  ObjectKind,
  SchemaInfo,
  SchemaObject,
  TestResult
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
  'session:open': { args: [connectionId: string, prompted?: ConnectionSecrets]; result: SessionInfo }
  'session:close': { args: [sessionId: string]; result: void }

  'meta:schemas': { args: [sessionId: string]; result: SchemaInfo[] }
  'meta:objects': { args: [sessionId: string, schema: string, kind: ObjectKind]; result: SchemaObject[] }
  'meta:columns': { args: [sessionId: string, schema: string, table: string]; result: ColumnInfo[] }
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
  'meta:schemas',
  'meta:objects',
  'meta:columns'
] as const satisfies readonly InvokeChannel[]

/** Events pushed from main to the renderer. */
export interface EventChannels {
  'menu:new-connection': []
  /** The DB worker restarted; every open session is gone. */
  'sessions:reset': [reason: string]
}

export type EventChannel = keyof EventChannels

export const EVENT_CHANNELS = ['menu:new-connection', 'sessions:reset'] as const satisfies readonly EventChannel[]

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
    params: { config: ConnectionConfig; secrets: ConnectionSecrets }
    result: { sessionId: string; serverVersion: string }
  }
  close: { params: { sessionId: string }; result: void }
  schemas: { params: { sessionId: string }; result: SchemaInfo[] }
  objects: { params: { sessionId: string; schema: string; kind: ObjectKind }; result: SchemaObject[] }
  columns: { params: { sessionId: string; schema: string; table: string }; result: ColumnInfo[] }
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
