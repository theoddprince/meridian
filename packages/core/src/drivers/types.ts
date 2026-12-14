import type {
  BindValue,
  Cell,
  ColumnInfo,
  ConnectionConfig,
  ConnectionSecrets,
  EngineId,
  ExecError,
  ObjectKind,
  QueryColumn,
  QueryResult,
  SchemaInfo,
  SchemaObject,
  ValueKind
} from '../index'

/** One result of a running statement: rows to pull, or a count of affected rows. */
export interface RawResult {
  columns?: QueryColumn[]
  /** Pulls up to `n` rows; fewer than `n` (or none) means the result set is exhausted. */
  fetch?: (n: number) => Promise<Cell[][]>
  rowsAffected?: number
}

/** A statement that is running or has open result sets. */
export interface Execution {
  /** Moves to the next result; null when there are none left. Earlier results stay fetchable when the engine allows. */
  next(): Promise<RawResult | null>
  /** Releases cursors and stops any remaining work. */
  close(): Promise<void>
}

/** A live connection to one database. Owned by the DB worker process. */
export interface DbSession {
  readonly engine: EngineId
  serverVersion(): Promise<string>
  /** Runs a statement and returns all rows at once. For internal and test use. */
  query(sql: string, params?: unknown[]): Promise<QueryResult>
  /** Starts a statement whose rows are pulled page by page. Only one execution is open at a time. */
  execute(sql: string, binds: BindValue[]): Promise<Execution>
  /** Asks the server to stop the running statement. Safe to call when nothing runs. */
  cancel(): Promise<void>
  setAutoCommit(on: boolean): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** True when the session holds uncommitted work. */
  transactionOpen(): Promise<boolean>
  /** Server messages collected since the last call: DBMS_OUTPUT, notices, PRINT. */
  takeMessages(): Promise<string[]>
  listSchemas(): Promise<SchemaInfo[]>
  listObjects(schema: string, kind: ObjectKind): Promise<SchemaObject[]>
  listColumns(schema: string, table: string): Promise<ColumnInfo[]>
  close(): Promise<void>
}

/** Options for a session opened for a SQL editor rather than for the object explorer. */
export interface SessionOptions {
  /** Collect server output (enables DBMS_OUTPUT on Oracle). */
  serverOutput?: boolean
}

export type SessionFactory = (
  config: ConnectionConfig,
  secrets: ConnectionSecrets,
  options?: SessionOptions
) => Promise<DbSession>

/** Largest binary value shown in full; longer values are cut and marked with "…". */
const MAX_BINARY_BYTES = 64 * 1024

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

/** Formats a Date by its UTC fields, which drivers use to carry the server's own wall-clock value. */
export function utcDateText(d: Date): string {
  if (Number.isNaN(d.getTime())) return 'Invalid date'
  const ms = d.getUTCMilliseconds()
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` +
    (ms ? `.${pad(ms, 3)}` : '')
  )
}

/** Converts any driver value to a cell the UI can show and copy. */
export function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v
    case 'number':
      return Number.isFinite(v) ? v : String(v)
    case 'bigint':
      return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()
    case 'object': {
      if (v instanceof Date) return utcDateText(v)
      if (v instanceof Uint8Array) {
        const hex = Buffer.from(v.subarray(0, MAX_BINARY_BYTES)).toString('hex')
        return `0x${hex.toUpperCase()}${v.length > MAX_BINARY_BYTES ? '…' : ''}`
      }
      try {
        return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x))
      } catch {
        return String(v)
      }
    }
    default:
      return String(v)
  }
}

export const toCells = (rows: unknown[][]): Cell[][] => rows.map((r) => r.map(toCell))

const NUMBER_TYPES =
  /^(tinyint|smallint|mediumint|int|integer|bigint|int[248]|serial[248]?|smallserial|bigserial|number|numeric|decimal|dec|real|float[48]?|float|double( precision)?|money|smallmoney|binary float|binary double|year|oid)$/
const DATETIME_TYPES =
  /^(date|time|timetz|timestamp|timestamptz|datetime|datetime2|smalldatetime|datetimeoffset|newdate|timestamp with( local)? time zone|timestamp without time zone|time with(out)? time zone)$/
const BINARY_TYPES =
  /^(bytea|blob|tinyblob|mediumblob|longblob|tiny blob|medium blob|long blob|binary|varbinary|raw|long raw|image|bfile|geometry)$/

/** Infers how to show a column from its native type name. */
export function kindOfType(type: string | undefined): ValueKind {
  if (!type) return 'other'
  const t = type
    .toLowerCase()
    .replace(/^db_type_/, '')
    .replace(/\(.*?\)/g, '')
    .replace(/\s+(unsigned|zerofill)\b/g, '')
    .replace(/_/g, ' ')
    .trim()
  if (NUMBER_TYPES.test(t)) return 'number'
  if (t === 'bool' || t === 'boolean' || t === 'bit') return 'boolean'
  if (DATETIME_TYPES.test(t) || t.startsWith('timestamp')) return 'datetime'
  if (BINARY_TYPES.test(t)) return 'binary'
  if (t === 'json' || t === 'jsonb') return 'json'
  return 'text'
}

/** A database error enriched with the position the server reported. */
export class DbError extends Error implements ExecError {
  offset?: number
  line?: number
  code?: string
  constructor(e: ExecError) {
    super(e.message)
    this.offset = e.offset
    this.line = e.line
    this.code = e.code
  }
}

/**
 * Runs tasks one at a time. A session's statements, fetches and commits must not overlap,
 * while cancel() must be able to run beside them, so it is the only call that skips the queue.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.catch(() => undefined)
    return result
  }
}

/**
 * Buffers one statement's stream of events (rows, result-set starts, counts) for drivers that push
 * data (MySQL, SQL Server), and turns it into the pull-based Execution interface.
 * `pause` / `resume` apply back-pressure so a huge result never piles up in memory.
 */
export type StreamEvent =
  | { type: 'columns'; columns: QueryColumn[] }
  | { type: 'row'; row: Cell[] }
  | { type: 'count'; rowsAffected: number }
  | { type: 'end' }
  | { type: 'error'; error: unknown }

export class StreamExecution implements Execution {
  private events: StreamEvent[] = []
  private waiter: (() => void) | null = null
  private ended = false
  private current: { done: boolean } | null = null
  private paused = false
  /** Rows buffered before the stream is paused. */
  private readonly highWater = 2000

  constructor(private readonly control: { pause(): void; resume(): void; abort(): Promise<void> }) {}

  push(ev: StreamEvent): void {
    if (this.ended) return
    if (ev.type === 'end' || ev.type === 'error') this.ended = true
    this.events.push(ev)
    if (!this.paused && this.events.length >= this.highWater && !this.ended) {
      this.paused = true
      this.control.pause()
    }
    this.waiter?.()
  }

  private async take(): Promise<StreamEvent> {
    while (!this.events.length) {
      await new Promise<void>((resolve) => (this.waiter = resolve))
      this.waiter = null
    }
    const ev = this.events.shift() as StreamEvent
    if (this.paused && this.events.length < this.highWater / 2) {
      this.paused = false
      this.control.resume()
    }
    return ev
  }

  private peekType(): StreamEvent['type'] | undefined {
    return this.events[0]?.type
  }

  async next(): Promise<RawResult | null> {
    // Skip whatever is left of the current result set.
    if (this.current && !this.current.done) {
      while (true) {
        if (!this.events.length) await this.waitForEvent()
        if (this.peekType() !== 'row') break
        await this.take()
      }
      this.current.done = true
    }
    for (;;) {
      const ev = await this.take()
      if (ev.type === 'error') throw ev.error
      if (ev.type === 'end') {
        this.events.unshift(ev)
        return null
      }
      if (ev.type === 'count') return { rowsAffected: ev.rowsAffected }
      if (ev.type === 'columns') {
        const state = { done: false }
        this.current = state
        return {
          columns: ev.columns,
          fetch: async (n) => {
            const rows: Cell[][] = []
            while (!state.done && rows.length < n) {
              if (!this.events.length) await this.waitForEvent()
              const type = this.peekType()
              if (type === 'row') rows.push(((await this.take()) as { row: Cell[] }).row)
              else if (type === 'error') throw ((await this.take()) as { error: unknown }).error
              else state.done = true
            }
            return rows
          }
        }
      }
      // A stray row without a header: ignore.
    }
  }

  private async waitForEvent(): Promise<void> {
    if (this.events.length) return
    if (this.paused) {
      this.paused = false
      this.control.resume()
    }
    await new Promise<void>((resolve) => (this.waiter = resolve))
    this.waiter = null
  }

  /** Resolves once the stream has finished. */
  async drain(): Promise<void> {
    while (!this.ended || this.events.length) {
      if (!this.events.length) {
        await this.waitForEvent()
        continue
      }
      this.events.shift()
      if (this.paused) {
        this.paused = false
        this.control.resume()
      }
    }
  }

  async close(): Promise<void> {
    if (!this.ended) await this.control.abort().catch(() => undefined)
    if (this.paused) {
      this.paused = false
      this.control.resume()
    }
    this.events = []
    this.ended = true
    this.waiter?.()
  }

  get finished(): boolean {
    return this.ended
  }
}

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
