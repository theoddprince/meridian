import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import { splitConnectionId, type ConnectionSecrets } from '@meridian/core'
import type {
  AppInfo,
  EventChannel,
  EventChannels,
  InvokeChannel,
  InvokeChannels,
  SecretChanges
} from '@meridian/ipc-contract'
import type { AppStore } from './app-store'
import type { ConnectionStore } from './connection-store'
import type { DbWorker } from './db-worker'

type Handler<C extends InvokeChannel> = (
  ...args: InvokeChannels[C]['args']
) => Promise<InvokeChannels[C]['result']> | InvokeChannels[C]['result']

export function handle<C extends InvokeChannel>(channel: C, fn: Handler<C>): void {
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

const SQL_FILTERS = [
  { name: 'SQL files', extensions: ['sql', 'pks', 'pkb', 'pls', 'plsql', 'prc', 'fnc', 'trg', 'vw', 'ddl'] },
  { name: 'All files', extensions: ['*'] }
]
const MAX_FILE_BYTES = 50 * 1024 * 1024

export function registerIpc(
  store: ConnectionStore,
  worker: DbWorker,
  appStore: AppStore,
  /** Throws once the trial or license no longer allows connecting to databases. */
  assertLicensed: () => void
): void {
  /** sessionId -> connectionId, so deleting a connection closes its sessions. */
  const sessions = new Map<string, string>()
  /** Editor sessions, whose statements are recorded in the history. */
  const editorSessions = new Set<string>()
  /**
   * Secrets typed at connect time (not saved), kept in memory only so that SQL editors can open
   * further sessions without asking again. Forgotten when the connection is edited or deleted.
   */
  const promptedSecrets = new Map<string, ConnectionSecrets>()

  worker.onProgress = (p) => send('task:progress', p)
  worker.onRestart = (reason) => {
    sessions.clear()
    editorSessions.clear()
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
  handle('connections:save', (config, secrets) => {
    promptedSecrets.delete(config.id)
    return store.save(config, secrets)
  })
  handle('connections:duplicate', (id) => store.duplicate(id))
  handle('connections:delete', async (id) => {
    promptedSecrets.delete(id)
    for (const [sessionId, connectionId] of sessions) {
      if (splitConnectionId(connectionId).connectionId === id) {
        sessions.delete(sessionId)
        editorSessions.delete(sessionId)
        await worker.call('close', { sessionId }).catch(() => undefined)
      }
    }
    store.delete(id)
  })
  handle('connections:test', (config, changes) => {
    assertLicensed()
    // Editing a saved connection: start from its stored secrets so an untouched password still works.
    const stored = config.id && store.has(config.id) ? store.get(config.id).secrets : {}
    return worker.call('test', { config, secrets: applyChanges(stored, changes) })
  })

  handle('session:open', async (connectionId, typed, options) => {
    assertLicensed()
    // A connection to another database on the same server is the saved connection with that database.
    const { connectionId: savedId, database } = splitConnectionId(connectionId)
    const saved = store.get(savedId)
    const config = database === undefined ? saved.config : { ...saved.config, database }
    const secrets = saved.secrets
    // Only the secrets actually typed; an absent field must not blank out a remembered one.
    const prompted = typed
      ? (Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== undefined)) as ConnectionSecrets)
      : undefined
    const remembered = promptedSecrets.get(savedId)
    const r = await worker.call('open', {
      config,
      secrets: { ...secrets, ...remembered, ...prompted },
      editor: options?.editor
    })
    if (prompted) promptedSecrets.set(savedId, { ...remembered, ...prompted })
    sessions.set(r.sessionId, connectionId)
    if (options?.editor) editorSessions.add(r.sessionId)
    return { ...r, connectionId }
  })
  handle('session:close', async (sessionId) => {
    sessions.delete(sessionId)
    editorSessions.delete(sessionId)
    await worker.call('close', { sessionId })
  })

  handle('exec:run', async (sessionId, sql, binds, pageSize) => {
    const executedAt = Date.now()
    const r = await worker.call('execute', { sessionId, sql, binds, pageSize })
    const connectionId = sessions.get(sessionId)
    const target = connectionId ? splitConnectionId(connectionId) : undefined
    if (editorSessions.has(sessionId) && connectionId && target && store.has(target.connectionId)) {
      let rowCount: number | null = null
      if (r.ok) {
        const affected = r.results.filter((x) => x.rowsAffected !== undefined)
        const first = r.results.find((x) => x.page)
        if (affected.length) rowCount = affected.reduce((a, x) => a + (x.rowsAffected ?? 0), 0)
        else if (first?.page?.done) rowCount = first.page.rows.length
      }
      try {
        appStore.addHistory({
          connectionId,
          connectionName:
            store.get(target.connectionId).config.name + (target.database === undefined ? '' : ` / ${target.database}`),
          sql,
          executedAt,
          elapsedMs: r.elapsedMs,
          rowCount,
          error: r.ok ? null : r.error.message
        })
      } catch (e) {
        console.error('[history] could not record a statement:', e)
      }
    }
    return r
  })
  handle('exec:fetch', (sessionId, cursorId, count) => worker.call('fetch', { sessionId, cursorId, count }))
  handle('exec:cancel', (sessionId) => worker.call('cancel', { sessionId }))
  handle('exec:apply', (sessionId, statements) => worker.call('apply', { sessionId, statements }))
  handle('exec:explain', (sessionId, sql, binds, analyze) => worker.call('explain', { sessionId, sql, binds, analyze }))
  handle('monitor:sessions', (sessionId) => worker.call('sessions', { sessionId }))
  handle('monitor:kill', (sessionId, target, what) => worker.call('kill', { sessionId, target, what }))
  handle('monitor:locks', (sessionId) => worker.call('locks', { sessionId }))
  handle('monitor:top', (sessionId, limit) => worker.call('top', { sessionId, limit }))
  handle('monitor:metrics', (sessionId) => worker.call('metrics', { sessionId }))
  handle('tx:autocommit', (sessionId, on) => worker.call('autocommit', { sessionId, on }))
  handle('tx:commit', (sessionId) => worker.call('commit', { sessionId }))
  handle('tx:rollback', (sessionId) => worker.call('rollback', { sessionId }))

  handle('history:list', (q) => appStore.listHistory(q))
  handle('history:delete', (id) => appStore.deleteHistory(id))
  handle('history:clear', () => appStore.clearHistory())
  handle('snippets:list', () => appStore.listSnippets())
  handle('snippets:save', (s) => appStore.saveSnippet(s))
  handle('snippets:delete', (id) => appStore.deleteSnippet(id))

  handle('file:open', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const options: OpenDialogOptions = { title: 'Open SQL File', filters: SQL_FILTERS, properties: ['openFile'] }
    const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const path = r.canceled ? undefined : r.filePaths[0]
    if (!path) return null
    if ((await stat(path)).size > MAX_FILE_BYTES) throw new Error(`${basename(path)} is larger than 50 MB`)
    const content = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '')
    return { path, content }
  })
  handle('file:save', async (path, content, suggestedName) => {
    let target = path
    if (!target) {
      const win = BrowserWindow.getFocusedWindow()
      const options = { title: 'Save SQL File', defaultPath: suggestedName ?? 'query.sql', filters: SQL_FILTERS }
      const r = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
      if (r.canceled || !r.filePath) return null
      target = r.filePath
    }
    await writeFile(target, content, 'utf8')
    return target
  })

  handle('dialog:saveFile', async (opts) => {
    const win = BrowserWindow.getFocusedWindow()
    const options = { title: opts.title, defaultPath: opts.defaultPath, filters: opts.filters }
    const r = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    return r.canceled || !r.filePath ? null : r.filePath
  })
  handle('file:write', async (path, content, encoding) => {
    await writeFile(
      path,
      encoding === 'base64' ? Buffer.from(content, 'base64') : content,
      encoding === 'base64' ? undefined : 'utf8'
    )
  })
  handle('tools:snapshot', (sessionId, schema, taskId) => worker.call('snapshot', { sessionId, schema, taskId }))
  handle('tools:read-table', (sessionId, schema, table, columns, orderBy, limit, taskId) =>
    worker.call('readTable', { sessionId, schema, table, columns, orderBy, limit, taskId })
  )
  handle('tools:export', (request) => worker.call('exportData', request))
  handle('tools:preview-import', (path, format, delimiter) => worker.call('previewImport', { path, format, delimiter }))
  handle('tools:import', (request) => worker.call('importData', request))
  handle('tools:cancel', (taskId) => worker.call('cancelTask', { taskId }))

  handle('meta:databases', (sessionId) => worker.call('databases', { sessionId }))
  handle('meta:schemas', (sessionId) => worker.call('schemas', { sessionId }))
  handle('meta:objects', (sessionId, schema, kind) => worker.call('objects', { sessionId, schema, kind }))
  handle('meta:columns', (sessionId, schema, table) => worker.call('columns', { sessionId, schema, table }))
  handle('meta:table', (sessionId, schema, table) => worker.call('describe', { sessionId, schema, table }))
  handle('meta:ddl', (sessionId, object) => worker.call('ddl', { sessionId, object }))
  handle('meta:source', (sessionId, object) => worker.call('source', { sessionId, object }))
  handle('meta:errors', (sessionId, object, type) => worker.call('errors', { sessionId, object, type }))
}
