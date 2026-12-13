import { utilityProcess, type UtilityProcess } from 'electron'
import type { WorkerRequest, WorkerResponse } from '@meridian/ipc-contract'

/**
 * Owns the DB worker utilityProcess. All database drivers run there so a
 * slow query or a driver crash never blocks or kills the UI.
 */
export class DbWorker {
  private proc: UtilityProcess | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private stopping = false

  constructor(private readonly entry: string) {}

  start(): void {
    this.stopping = false
    this.proc = utilityProcess.fork(this.entry, [], { serviceName: 'Meridian SQL DB Worker' })
    this.proc.on('message', (msg: WorkerResponse) => {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }))
      else p.resolve(msg.result)
    })
    this.proc.on('exit', (code) => {
      for (const p of this.pending.values()) p.reject(new Error(`DB worker exited (code ${code})`))
      this.pending.clear()
      this.proc = null
      if (!this.stopping) setTimeout(() => this.start(), 500) // auto-restart after a crash
    })
  }

  call(method: string, params?: unknown): Promise<unknown> {
    if (!this.proc) return Promise.reject(new Error('DB worker is not running'))
    const id = this.nextId++
    const req: WorkerRequest = { id, method, params }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.proc!.postMessage(req)
    })
  }

  stop(): void {
    this.stopping = true
    this.proc?.kill()
  }
}
