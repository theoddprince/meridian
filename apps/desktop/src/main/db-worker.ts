import { utilityProcess, type UtilityProcess } from 'electron'
import type {
  TaskProgress,
  WorkerEvent,
  WorkerMethod,
  WorkerMethods,
  WorkerRequest,
  WorkerResponse
} from '@meridian/ipc-contract'

/**
 * Owns the DB worker utilityProcess. All database drivers run there, so a slow
 * query or a driver crash never blocks or kills the UI.
 */
export class DbWorker {
  private proc: UtilityProcess | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private stopping = false

  /** Called after the worker died unexpectedly and was restarted; all sessions are gone. */
  onRestart: (reason: string) => void = () => undefined
  /** Progress of long tasks, pushed by the worker. */
  onProgress: (p: TaskProgress) => void = () => undefined

  constructor(private readonly entry: string) {}

  start(): void {
    this.stopping = false
    const proc = utilityProcess.fork(this.entry, [], { serviceName: 'Meridian SQL DB Worker', stdio: 'inherit' })
    this.proc = proc
    proc.on('message', (msg: WorkerResponse | WorkerEvent) => {
      if ('event' in msg) {
        this.onProgress(msg.progress)
        return
      }
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }))
      else p.resolve(msg.result)
    })
    proc.on('exit', (code) => {
      if (this.proc !== proc) return
      const reason = `The database worker stopped (exit code ${code}).`
      for (const p of this.pending.values()) p.reject(new Error(reason))
      this.pending.clear()
      this.proc = null
      if (!this.stopping) {
        setTimeout(() => {
          this.start()
          this.onRestart(reason)
        }, 500)
      }
    })
  }

  call<M extends WorkerMethod>(method: M, params?: WorkerMethods[M]['params']): Promise<WorkerMethods[M]['result']> {
    const proc = this.proc
    if (!proc) return Promise.reject(new Error('The database worker is not running'))
    const id = this.nextId++
    const req: WorkerRequest = { id, method, params }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      proc.postMessage(req)
    })
  }

  stop(): void {
    this.stopping = true
    this.proc?.kill()
  }
}
