import type {
  ColumnInfo,
  ConnectionConfig,
  ConnectionSecrets,
  EngineId,
  ObjectKind,
  QueryResult,
  SchemaInfo,
  SchemaObject
} from '../index'

/** A live connection to one database. Owned by the DB worker process. */
export interface DbSession {
  readonly engine: EngineId
  serverVersion(): Promise<string>
  /** Basic execution. Streaming, paging and cancel arrive in M2. */
  query(sql: string, params?: unknown[]): Promise<QueryResult>
  listSchemas(): Promise<SchemaInfo[]>
  listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]>
  listColumns(schema: string, table: string): Promise<ColumnInfo[]>
  close(): Promise<void>
}

export type SessionFactory = (config: ConnectionConfig, secrets: ConnectionSecrets) => Promise<DbSession>

export type Row = Record<string, unknown>

/** Converts driver values (Buffers from MySQL information_schema, numbers, null) to strings. */
export function str(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object' && v instanceof Uint8Array) return Buffer.from(v).toString('utf8')
  return String(v)
}

export function optStr(v: unknown): string | null {
  return v === null || v === undefined ? null : str(v)
}

/** Truthiness across engines: true/false, 1/0, 'Y'/'N', 'YES'/'NO'. */
export function bool(v: unknown): boolean {
  if (typeof v === 'string') return ['1', 'y', 'yes', 't', 'true'].includes(v.toLowerCase())
  if (typeof v === 'bigint') return v !== 0n
  return Boolean(v)
}

export function unsupportedKind(engine: EngineId, kind: ObjectKind): never {
  throw new Error(`${engine} does not support object kind "${kind}"`)
}

/** Turns driver errors (including AggregateError with an empty message) into a readable message. */
export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length) {
    return [...new Set(err.errors.map(errorMessage))].join('; ')
  }
  if (err instanceof Error) {
    const code = (err as Error & { code?: unknown }).code
    if (err.message) return err.message
    if (code) return String(code)
  }
  return String(err)
}
