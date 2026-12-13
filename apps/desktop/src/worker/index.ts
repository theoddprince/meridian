import type { WorkerHealth, WorkerRequest, WorkerResponse } from '@meridian/ipc-contract'
import { ENGINES } from '@meridian/core'

/** DB worker (Electron utilityProcess). Hosts drivers and connections. */
const started = Date.now()

const methods: Record<string, (params: unknown) => unknown | Promise<unknown>> = {
  ping: (): WorkerHealth => ({
    ok: true,
    pid: process.pid,
    uptimeMs: Date.now() - started,
    drivers: Object.keys(ENGINES)
  })
}

process.parentPort.on('message', async (e) => {
  const req = e.data as WorkerRequest
  let res: WorkerResponse
  try {
    const fn = methods[req.method]
    if (!fn) throw Object.assign(new Error(`Unknown method: ${req.method}`), { code: 'E_METHOD' })
    res = { id: req.id, result: await fn(req.params) }
  } catch (err) {
    const error = err as Error & { code?: string }
    res = { id: req.id, error: { message: error.message, code: error.code } }
  }
  process.parentPort.postMessage(res)
})
