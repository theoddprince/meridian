import { app, BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import type { ConnectionSecrets } from '@meridian/core'
import type {
  AppInfo,
  EventChannel,
  EventChannels,
  InvokeChannel,
  InvokeChannels,
  SecretChanges
} from '@meridian/ipc-contract'
import type { ConnectionStore } from './connection-store'
import type { DbWorker } from './db-worker'

type Handler<C extends InvokeChannel> = (
  ...args: InvokeChannels[C]['args']
) => Promise<InvokeChannels[C]['result']> | InvokeChannels[C]['result']

function handle<C extends InvokeChannel>(channel: C, fn: Handler<C>): void {
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as InvokeChannels[C]['args'])))
}

export function send<E extends EventChannel>(channel: E, ...args: EventChannels[E]): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, ...args)
}

function applyChanges(base: ConnectionSecrets, changes: SecretChanges): ConnectionSecrets {
  const out = { ...base }
  for (const [k, v] of Object.entries(changes) as [keyof ConnectionSecrets, string | null | undefined][]) {
    if (v === null) delete out[k]
    else if (typeof v === 'string') out[k] = v
  }
  return out
}

export function registerIpc(store: ConnectionStore, worker: DbWorker): void {
  /** sessionId -> connectionId, so deleting a connection closes its sessions. */
  const sessions = new Map<string, string>()

  worker.onRestart = (reason) => {
    sessions.clear()
    send('sessions:reset', reason)
  }

  handle('app:info', (): AppInfo => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node
  }))
  handle('worker:ping', () => worker.call('ping'))

  handle('dialog:openFile', async (opts) => {
    const win = BrowserWindow.getFocusedWindow()
    const options: OpenDialogOptions = {
      title: opts.title,
      filters: opts.filters,
      properties: [opts.directory ? 'openDirectory' : 'openFile']
    }
    const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })

  handle('connections:list', () => store.list())
  handle('connections:save', (config, secrets) => store.save(config, secrets))
  handle('connections:duplicate', (id) => store.duplicate(id))
  handle('connections:delete', async (id) => {
    for (const [sessionId, connectionId] of sessions) {
      if (connectionId === id) {
        sessions.delete(sessionId)
        await worker.call('close', { sessionId }).catch(() => undefined)
      }
    }
    store.delete(id)
  })
  handle('connections:test', (config, changes) => {
    // Editing a saved connection: start from its stored secrets so an untouched password still works.
    const stored = config.id && store.has(config.id) ? store.get(config.id).secrets : {}
    return worker.call('test', { config, secrets: applyChanges(stored, changes) })
  })

  handle('session:open', async (connectionId, prompted) => {
    const { config, secrets } = store.get(connectionId)
    const r = await worker.call('open', { config, secrets: { ...secrets, ...prompted } })
    sessions.set(r.sessionId, connectionId)
    return { ...r, connectionId }
  })
  handle('session:close', async (sessionId) => {
    sessions.delete(sessionId)
    await worker.call('close', { sessionId })
  })

  handle('meta:schemas', (sessionId) => worker.call('schemas', { sessionId }))
  handle('meta:objects', (sessionId, schema, kind) => worker.call('objects', { sessionId, schema, kind }))
  handle('meta:columns', (sessionId, schema, table) => worker.call('columns', { sessionId, schema, table }))
}
