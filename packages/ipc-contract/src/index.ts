/**
 * Contract-first IPC between renderer, main and DB worker.
 * Every channel is declared once here; preload and main are typed against it.
 */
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
  drivers: string[]
}

/** Request/response channels invoked from the renderer. */
export interface InvokeChannels {
  'app:info': { args: []; result: AppInfo }
  'worker:ping': { args: []; result: WorkerHealth }
}

export type InvokeChannel = keyof InvokeChannels

/** API exposed on `window.meridian` by the preload script. */
export interface MeridianApi {
  invoke<C extends InvokeChannel>(channel: C, ...args: InvokeChannels[C]['args']): Promise<InvokeChannels[C]['result']>
}

export const INVOKE_CHANNELS: readonly InvokeChannel[] = ['app:info', 'worker:ping'] as const

/** Messages between main process and DB worker (utilityProcess). */
export interface WorkerRequest {
  id: number
  method: string
  params?: unknown
}

export interface WorkerResponse {
  id: number
  result?: unknown
  error?: { message: string; code?: string }
}
