import { randomUUID } from 'node:crypto'
import type { Cell, ExecError, StatementResult } from '@meridian/core'
import type {
  WorkerEvent,
  ApplyOutcome,
  ExplainOutcome,
  ExecOutcome,
  FetchOutcome,
  WorkerHealth,
  WorkerMethod,
  WorkerMethods,
  WorkerRequest,
  WorkerResponse
} from '@meridian/ipc-contract'
import { cancelTask, exportData, finished, importData, previewImport, readTable, snapshot, type Report } from './tasks'
import {
  errorMessage,
  openSession,
  SerialQueue,
  testConnection,
  type DbSession,
  type Execution
} from '@meridian/core/drivers'

/**
 * DB worker (Electron utilityProcess). Owns every driver and live session so that
 * slow queries or driver crashes never block or take down the UI.
 */
const started = Date.now()

interface SessionState {
  session: DbSession
  /** Statements, fetches and commits run one at a time; cancel skips the queue. */
  queue: SerialQueue
  exec: Execution | null
  /** Open row results by cursor id. */
  cursors: Map<string, (n: number) => Promise<Cell[][]>>
  /** The result that must be exhausted before the execution's next results can be read. */
  head: string | null
}

const sessions = new Map<string, SessionState>()

function state(id: string): SessionState {
  const s = sessions.get(id)
  if (!s)
    throw Object.assign(new Error('This connection is closed. Reconnect and try again.'), { code: 'E_NO_SESSION' })
  return s
}

function execError(e: unknown): ExecError {
  const x = e as Partial<ExecError>
  return {
    message: errorMessage(e),
    offset: typeof x.offset === 'number' ? x.offset : undefined,
    line: typeof x.line === 'number' ? x.line : undefined,
    code: x.code !== undefined ? String(x.code) : undefined
  }
}

async function closeExecution(st: SessionState): Promise<void> {
  const exec = st.exec
  st.exec = null
  st.cursors.clear()
  st.head = null
  await exec?.close().catch(() => undefined)
}

/**
 * Reads results until one still has rows to fetch (its cursor becomes the head) or none are left.
 * Returns the results and whether the execution has finished.
 */
async function collect(st: SessionState, pageSize: number): Promise<{ results: StatementResult[]; complete: boolean }> {
  const results: StatementResult[] = []
  const exec = st.exec
  if (!exec) return { results, complete: true }
  for (;;) {
    const r = await exec.next()
    if (!r) {
      st.exec = null
      await exec.close().catch(() => undefined)
      return { results, complete: true }
    }
    if (!r.fetch) {
      results.push({ rowsAffected: r.rowsAffected })
      continue
    }
    const rows = await r.fetch(pageSize)
    const done = rows.length < pageSize
    if (done) {
      results.push({ columns: r.columns, page: { rows, done } })
      continue
    }
    const cursorId = randomUUID()
    st.cursors.set(cursorId, r.fetch)
    st.head = cursorId
    results.push({ cursorId, columns: r.columns, page: { rows, done } })
    return { results, complete: false }
  }
}

async function sessionStatus(st: SessionState): Promise<{ messages: string[]; transactionOpen: boolean }> {
  const messages = await st.session
    .takeMessages()
    .catch((e: unknown) => [`(Could not read server output: ${errorMessage(e)})`])
  const transactionOpen = await st.session.transactionOpen().catch(() => false)
  return { messages, transactionOpen }
}

/** Sends a task's progress to the main process, at most every 150 ms. */
function reporter(taskId: string): Report {
  let last = 0
  return (p) => {
    const now = Date.now()
    if (now - last < 150 && p.phase !== 'Done') return
    last = now
    const ev: WorkerEvent = { event: 'progress', progress: { taskId, ...p } }
    process.parentPort.postMessage(ev)
  }
}

/** Runs a task in the session's queue, then forgets its cancellation. */
function task<T>(sessionId: string, taskId: string, fn: (st: SessionState, report: Report) => Promise<T>): Promise<T> {
  const st = state(sessionId)
  return st.queue
    .run(async () => {
      await closeExecution(st)
      return fn(st, reporter(taskId))
    })
    .finally(() => finished(taskId))
}

type Handlers = { [M in WorkerMethod]: (params: WorkerMethods[M]['params']) => Promise<WorkerMethods[M]['result']> }

const handlers: Handlers = {
  async ping(): Promise<WorkerHealth> {
    return { ok: true, pid: process.pid, uptimeMs: Date.now() - started, sessions: sessions.size }
  },
  test: ({ config, secrets }) => testConnection(config, secrets),
  async open({ config, secrets, editor }) {
    const s = await openSession(config, secrets, { serverOutput: editor })
    try {
      const serverVersion = await s.serverVersion()
      const sessionId = randomUUID()
      sessions.set(sessionId, { session: s, queue: new SerialQueue(), exec: null, cursors: new Map(), head: null })
      return { sessionId, serverVersion }
    } catch (e) {
      await s.close().catch(() => undefined)
      throw e
    }
  },
  async close({ sessionId }) {
    const st = sessions.get(sessionId)
    sessions.delete(sessionId)
    if (!st) return
    await st.session.cancel().catch(() => undefined)
    await st.queue.run(async () => {
      await closeExecution(st)
      await st.session.close()
    })
  },

  execute: ({ sessionId, sql, binds, pageSize }) => {
    const st = state(sessionId)
    return st.queue.run(async (): Promise<ExecOutcome> => {
      await closeExecution(st)
      const start = performance.now()
      try {
        st.exec = await st.session.execute(sql, binds)
        const { results, complete } = await collect(st, pageSize)
        const elapsedMs = performance.now() - start
        return { ok: true, results, complete, elapsedMs, ...(await sessionStatus(st)) }
      } catch (e) {
        const elapsedMs = performance.now() - start
        await closeExecution(st)
        return { ok: false, error: execError(e), elapsedMs, ...(await sessionStatus(st)) }
      }
    })
  },

  fetch: ({ sessionId, cursorId, count }) => {
    const st = state(sessionId)
    return st.queue.run(async (): Promise<FetchOutcome> => {
      const fetch = st.cursors.get(cursorId)
      if (!fetch) {
        return {
          ok: true,
          rows: [],
          done: true,
          following: [],
          complete: !st.exec,
          ...(await sessionStatus(st))
        }
      }
      try {
        const rows = await fetch(count)
        const done = rows.length < count
        let following: StatementResult[] = []
        let complete = !st.exec
        if (done) {
          st.cursors.delete(cursorId)
          if (st.head === cursorId) {
            st.head = null
            ;({ results: following, complete } = await collect(st, count))
          }
        }
        return { ok: true, rows, done, following, complete, ...(await sessionStatus(st)) }
      } catch (e) {
        await closeExecution(st)
        return { ok: false, error: execError(e), ...(await sessionStatus(st)) }
      }
    })
  },

  // Not queued: it must reach the server while a statement is running.
  cancel: ({ sessionId }) => state(sessionId).session.cancel(),

  autocommit: ({ sessionId, on }) => {
    const st = state(sessionId)
    return st.queue.run(async () => {
      await closeExecution(st)
      await st.session.setAutoCommit(on)
      return st.session.transactionOpen()
    })
  },
  commit: ({ sessionId }) => {
    const st = state(sessionId)
    return st.queue.run(async () => {
      await closeExecution(st)
      await st.session.commit()
      return st.session.transactionOpen()
    })
  },
  rollback: ({ sessionId }) => {
    const st = state(sessionId)
    return st.queue.run(async () => {
      await closeExecution(st)
      await st.session.rollback()
      return st.session.transactionOpen()
    })
  },

  apply: ({ sessionId, statements }) => {
    const st = state(sessionId)
    return st.queue.run(async (): Promise<ApplyOutcome> => {
      await closeExecution(st)
      const start = performance.now()
      const rowsAffected: (number | null)[] = []
      let index = 0
      await st.session.setAutoCommit(false)
      try {
        for (; index < statements.length; index++) {
          const { sql, expectRows } = statements[index] as (typeof statements)[number]
          const exec = await st.session.execute(sql, [])
          // The statement's own count comes last: SQL Server reports counts of trigger statements first.
          let count: number | null = null
          try {
            for (let r = await exec.next(); r; r = await exec.next()) {
              if (r.rowsAffected !== undefined) count = r.rowsAffected
            }
          } finally {
            await exec.close().catch(() => undefined)
          }
          if (expectRows !== undefined && count !== expectRows) {
            throw new Error(
              count === 0
                ? 'The row was not found: another session changed or deleted it. Reload the data and try again.'
                : `The statement changed ${count ?? 'an unknown number of'} rows instead of ${expectRows}.`
            )
          }
          rowsAffected.push(count)
        }
        await st.session.commit()
        const { messages } = await sessionStatus(st)
        return { ok: true, rowsAffected, elapsedMs: performance.now() - start, messages }
      } catch (e) {
        await st.session.rollback().catch(() => undefined)
        const { messages } = await sessionStatus(st)
        return { ok: false, index, error: execError(e), elapsedMs: performance.now() - start, messages }
      } finally {
        await st.session.setAutoCommit(true).catch(() => undefined)
      }
    })
  },

  databases: async ({ sessionId }) => {
    const { session } = state(sessionId)
    if (!session.listDatabases) throw new Error(`${session.engine} connections show one database`)
    return session.listDatabases()
  },
  schemas: ({ sessionId }) => state(sessionId).session.listSchemas(),
  objects: ({ sessionId, schema, kind }) => state(sessionId).session.listObjects(schema, kind),
  columns: ({ sessionId, schema, table }) => state(sessionId).session.listColumns(schema, table),
  explain: ({ sessionId, sql, binds, analyze }) => {
    const st = state(sessionId)
    return st.queue.run(async (): Promise<ExplainOutcome> => {
      await closeExecution(st)
      const start = performance.now()
      try {
        const result = await st.session.explain(sql, binds, analyze)
        return { ok: true, result, elapsedMs: performance.now() - start }
      } catch (e) {
        return { ok: false, error: execError(e), elapsedMs: performance.now() - start }
      }
    })
  },

  // The server monitor's own session runs nothing else, so its reads need no queue; kill must not wait.
  sessions: ({ sessionId }) => state(sessionId).session.listSessions(),
  kill: ({ sessionId, target, what }) => state(sessionId).session.killSession(target, what),
  locks: ({ sessionId }) => state(sessionId).session.listLocks(),
  top: ({ sessionId, limit }) => state(sessionId).session.topStatements(limit),
  metrics: ({ sessionId }) => state(sessionId).session.serverMetrics(),

  snapshot: ({ sessionId, schema, taskId }) =>
    task(sessionId, taskId, (st, r) => snapshot(st.session, schema, taskId, r)),
  readTable: ({ sessionId, taskId, ...p }) => task(sessionId, taskId, (st, r) => readTable(st.session, p, taskId, r)),
  exportData: (p) => task(p.sessionId, p.taskId, (st, r) => exportData(st.session, p, r)),
  previewImport: ({ path, format, delimiter }) => previewImport(path, format, delimiter),
  importData: (p) => task(p.sessionId, p.taskId, (st, r) => importData(st.session, p, r)),
  async cancelTask({ taskId }) {
    cancelTask(taskId)
  },

  // Reads for object tabs are queued: they share the tab's session with its data and change scripts.
  describe: ({ sessionId, schema, table }) => {
    const st = state(sessionId)
    return st.queue.run(() => st.session.describeTable(schema, table))
  },
  ddl: ({ sessionId, object }) => {
    const st = state(sessionId)
    return st.queue.run(() => st.session.objectDdl(object))
  },
  source: ({ sessionId, object }) => {
    const st = state(sessionId)
    return st.queue.run(() => st.session.objectSource(object))
  },
  errors: ({ sessionId, object, type }) => {
    const st = state(sessionId)
    return st.queue.run(() => st.session.compileErrors(object, type))
  }
}

process.parentPort.on('message', async (e) => {
  const req = e.data as WorkerRequest
  let res: WorkerResponse
  try {
    const fn = handlers[req.method] as ((p: unknown) => Promise<unknown>) | undefined
    if (!fn) throw Object.assign(new Error(`Unknown method: ${req.method}`), { code: 'E_METHOD' })
    res = { id: req.id, result: await fn(req.params) }
  } catch (err) {
    res = { id: req.id, error: { message: errorMessage(err), code: (err as { code?: string }).code } }
  }
  process.parentPort.postMessage(res)
})

// A stray driver error must not kill every session; log it and keep serving.
process.on('uncaughtException', (err) => console.error('[db-worker] uncaught:', err))
process.on('unhandledRejection', (err) => console.error('[db-worker] unhandled rejection:', err))
