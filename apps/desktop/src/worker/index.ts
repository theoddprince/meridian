import { randomUUID } from 'node:crypto'
import type { WorkerHealth, WorkerMethod, WorkerMethods, WorkerRequest, WorkerResponse } from '@meridian/ipc-contract'
import { errorMessage, openSession, testConnection, type DbSession } from '@meridian/core/drivers'

/**
 * DB worker (Electron utilityProcess). Owns every driver and live session so that
 * slow queries or driver crashes never block or take down the UI.
 */
const started = Date.now()
const sessions = new Map<string, DbSession>()

function session(id: string): DbSession {
  const s = sessions.get(id)
  if (!s)
    throw Object.assign(new Error('This connection is closed. Reconnect and try again.'), { code: 'E_NO_SESSION' })
  return s
}

type Handlers = { [M in WorkerMethod]: (params: WorkerMethods[M]['params']) => Promise<WorkerMethods[M]['result']> }

const handlers: Handlers = {
  async ping(): Promise<WorkerHealth> {
    return { ok: true, pid: process.pid, uptimeMs: Date.now() - started, sessions: sessions.size }
  },
  test: ({ config, secrets }) => testConnection(config, secrets),
  async open({ config, secrets }) {
    const s = await openSession(config, secrets)
    try {
      const serverVersion = await s.serverVersion()
      const sessionId = randomUUID()
      sessions.set(sessionId, s)
      return { sessionId, serverVersion }
    } catch (e) {
      await s.close().catch(() => undefined)
      throw e
    }
  },
  async close({ sessionId }) {
    const s = sessions.get(sessionId)
    sessions.delete(sessionId)
    await s?.close()
  },
  schemas: ({ sessionId }) => session(sessionId).listSchemas(),
  objects: ({ sessionId, schema, kind }) => session(sessionId).listObjects(schema, kind),
  columns: ({ sessionId, schema, table }) => session(sessionId).listColumns(schema, table)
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
