import { create } from 'zustand'
import {
  databaseConnectionId,
  ENGINES,
  splitConnectionId,
  type ColumnInfo,
  type ConnectionSecrets,
  type ConnectionSummary,
  type DatabaseInfo,
  type ObjectKind,
  type SchemaInfo,
  type SchemaObject
} from '@meridian/core'
import type { LegalDocument } from '@meridian/ipc-contract'
import type { BindVariable } from '@meridian/sql-tools'
import { call, message } from './api'
import type { BindInput } from './editor/editors'

/**
 * What the store needs from the SQL editors. The editor module registers itself here, so this store
 * (and everything that imports it, such as the tree model and its tests) never loads Monaco.
 */
export interface EditorHooks {
  newEditor(connectionId: string): void
  requestClose(tabIds: string[]): Promise<boolean>
  sessionsLost(reason: string): void
}
let editorHooks: EditorHooks = {
  newEditor: () => undefined,
  requestClose: async () => true,
  sessionsLost: () => undefined
}
export function registerEditorHooks(hooks: EditorHooks): void {
  editorHooks = hooks
}

/** What the store needs from object tabs (table data, designers, source editors), registered the same way. */
export interface ObjectHooks {
  /** Asks about pending edits, then closes the tabs and their sessions. False if the user cancelled. */
  requestClose(tabIds: string[]): Promise<boolean>
  sessionsLost(): void
}
let objectHooks: ObjectHooks = {
  requestClose: async (ids) => {
    for (const id of ids) useStore.getState().removeTab(id)
    return true
  },
  sessionsLost: () => undefined
}
export function registerObjectHooks(hooks: ObjectHooks): void {
  objectHooks = hooks
}

export type Load<T> = { status: 'loading' } | { status: 'ready'; items: T } | { status: 'error'; error: string }

export interface Session {
  sessionId: string
  serverVersion: string
}

export type Tab =
  | { id: 'welcome'; kind: 'welcome' }
  | { id: string; kind: 'object'; connectionId: string; object: SchemaObject }
  | { id: string; kind: 'sql'; connectionId: string }
  /** The designer for a new table in a schema. */
  | { id: string; kind: 'design'; connectionId: string; schema: string }
  /** Server monitor: dashboard, sessions, locks and top statements of a connection. */
  | { id: string; kind: 'monitor'; connectionId: string }
  /** Schema and data compare; opened from a connection and schema, both sides can be changed. */
  | { id: string; kind: 'compare'; connectionId: string; schema: string }
  | { id: string; kind: 'erd'; connectionId: string; schema: string }
  | { id: string; kind: 'builder'; connectionId: string; schema: string }

export type Dialog =
  | { kind: 'connection'; editing?: ConnectionSummary }
  | { kind: 'password'; connection: ConnectionSummary; needPassword: boolean; needSshPassword: boolean }
  | { kind: 'confirm'; title: string; message: string; confirmLabel: string; onConfirm: () => void }
  | {
      kind: 'choice'
      title: string
      message: string
      choices: { label: string; value: string; style?: 'primary' | 'danger' }[]
      resolve: (value: string | null) => void
    }
  | {
      kind: 'binds'
      binds: BindVariable[]
      initial: Record<string, BindInput>
      resolve: (values: Record<string, BindInput> | null) => void
    }
  | { kind: 'value'; title: string; value: string }
  | { kind: 'snippet'; id?: number; name: string; body: string; description?: string; onSaved?: () => void }
  | {
      kind: 'export'
      connectionId: string
      source: { kind: 'table'; schema: string; name: string } | { kind: 'query'; sql: string; title: string }
    }
  | { kind: 'import'; connectionId: string; schema: string; table?: string }
  | { kind: 'settings' }
  | { kind: 'license' }
  | { kind: 'about'; doc?: LegalDocument }
  | {
      kind: 'review'
      title: string
      intro: string
      sql: string
      /** Shown in red above the script, e.g. for a production connection. */
      warning?: string
      confirmLabel: string
      resolve: (ok: boolean) => void
    }

let designSeq = 0

/** Separator for composite keys; cannot occur in database identifiers typed by users. */
const SEP = '\u0001'
export const key = (...parts: string[]): string => parts.join(SEP)

interface State {
  /** Saved connections, followed by a connection to each other database listed under one (see `databaseConnectionId`). */
  connections: ConnectionSummary[]
  sessions: Record<string, Session>
  connecting: Record<string, boolean>
  connectErrors: Record<string, string>
  expanded: Record<string, boolean>
  /** Databases on the server, by saved connection, for engines that list them. */
  databases: Record<string, Load<DatabaseInfo[]>>
  schemas: Record<string, Load<SchemaInfo[]>>
  objects: Record<string, Load<SchemaObject[]>>
  columns: Record<string, Load<ColumnInfo[]>>
  filter: string
  showSystem: boolean
  selectedId: string | null
  tabs: Tab[]
  activeTab: string
  dialog: Dialog | null
  notice: { kind: 'error' | 'info'; text: string } | null
  /** Open a SQL editor on this connection once it has connected. */
  pendingEditor: string | null

  loadConnections(): Promise<void>
  connect(connectionId: string, prompted?: ConnectionSecrets): Promise<void>
  disconnect(connectionId: string): Promise<void>
  deleteConnection(c: ConnectionSummary): void
  duplicateConnection(id: string): Promise<void>
  resetSessions(reason: string): void
  setExpanded(nodeId: string, open: boolean): void
  loadDatabases(connectionId: string): Promise<void>
  loadSchemas(connectionId: string): Promise<void>
  loadObjects(connectionId: string, schema: string, kind: ObjectKind): Promise<void>
  loadColumns(connectionId: string, schema: string, table: string): Promise<void>
  refreshConnection(connectionId: string): void
  setFilter(filter: string): void
  setShowSystem(show: boolean): void
  select(nodeId: string | null): void
  openObject(connectionId: string, object: SchemaObject): void
  closeTab(id: string): void
  addTab(tab: Tab): void
  removeTab(id: string): void
  /** Opens a SQL editor on a connection, connecting first if needed. */
  openEditor(connectionId: string): void
  /** Opens the designer for a new table in a schema. */
  newTable(connectionId: string, schema: string): void
  /** Opens (or shows) the server monitor of a connected connection. */
  openMonitor(connectionId: string): void
  /** Opens a schema tool: compare, ER diagram or query builder. */
  openTool(kind: 'compare' | 'erd' | 'builder', connectionId: string, schema: string): void
  setActiveTab(id: string): void
  openDialog(d: Dialog): void
  closeDialog(): void
  notify(kind: 'error' | 'info', text: string): void
}

/** Secrets the user must type at connect time because they were not saved. */
export function missingSecrets(c: ConnectionSummary): { needPassword: boolean; needSshPassword: boolean } {
  return {
    needPassword: c.engine !== 'sqlite' && !c.hasPassword,
    needSshPassword: Boolean(c.ssh?.enabled && c.ssh.auth === 'password' && !c.hasSshPassword)
  }
}

/** True when the tree lists the server's databases under this saved connection. */
export function listsDatabases(c: ConnectionSummary): boolean {
  return ENGINES[c.engine].databases && c.showAllDatabases !== false && !splitConnectionId(c.id).database
}

/** The saved connections plus a connection to every other database listed under them. */
function withDatabases(
  connections: ConnectionSummary[],
  databases: Record<string, Load<DatabaseInfo[]>>
): ConnectionSummary[] {
  const saved = connections.filter((c) => !splitConnectionId(c.id).database)
  const derived = saved.flatMap((c) => {
    const list = databases[c.id]
    // While the list reloads, keep the connections open tabs refer to.
    if (list?.status === 'loading') {
      return connections.filter((x) => x.id !== c.id && splitConnectionId(x.id).connectionId === c.id)
    }
    if (list?.status !== 'ready' || !listsDatabases(c)) return []
    return list.items
      .filter((d) => !d.isDefault)
      .map((d) => ({ ...c, id: databaseConnectionId(c.id, d.name), name: `${c.name} / ${d.name}`, database: d.name }))
  })
  return [...saved, ...derived]
}

/** Drops every cached tree entry that belongs to a connection. */
function withoutConnection<T>(rec: Record<string, T>, connectionId: string): Record<string, T> {
  const prefix = connectionId + SEP
  return Object.fromEntries(Object.entries(rec).filter(([k]) => k !== connectionId && !k.startsWith(prefix)))
}

export const useStore = create<State>()((set, get) => {
  async function load<T>(
    field: 'databases' | 'schemas' | 'objects' | 'columns',
    k: string,
    connectionId: string,
    fetch: (sessionId: string) => Promise<T>
  ): Promise<void> {
    const session = get().sessions[connectionId]
    if (!session) return
    set((s) => ({ [field]: { ...s[field], [k]: { status: 'loading' } } }) as Partial<State>)
    try {
      const items = await fetch(session.sessionId)
      set((s) => ({ [field]: { ...s[field], [k]: { status: 'ready', items } } }) as Partial<State>)
    } catch (e) {
      set((s) => ({ [field]: { ...s[field], [k]: { status: 'error', error: message(e) } } }) as Partial<State>)
    }
  }

  return {
    connections: [],
    sessions: {},
    connecting: {},
    connectErrors: {},
    expanded: {},
    databases: {},
    schemas: {},
    objects: {},
    columns: {},
    filter: '',
    showSystem: false,
    selectedId: null,
    tabs: [{ id: 'welcome', kind: 'welcome' }],
    activeTab: 'welcome',
    dialog: null,
    notice: null,
    pendingEditor: null,

    async loadConnections() {
      const connections = await call('connections:list')
      set((s) => ({ connections: withDatabases(connections, s.databases) }))
      // A connection edited to list its databases while it is connected.
      for (const c of connections) {
        if (listsDatabases(c) && get().sessions[c.id] && !get().databases[c.id]) void get().loadDatabases(c.id)
      }
    },

    async connect(connectionId, prompted) {
      const c = get().connections.find((x) => x.id === connectionId)
      if (!c || get().sessions[connectionId] || get().connecting[connectionId]) return
      // Another database of a connected server: the main process reuses the secrets typed for it.
      const derived = splitConnectionId(connectionId).database !== undefined
      if (!prompted && !derived) {
        const need = missingSecrets(c)
        if (need.needPassword || need.needSshPassword) {
          set({ dialog: { kind: 'password', connection: c, ...need } })
          return
        }
      }
      set((s) => ({
        connecting: { ...s.connecting, [connectionId]: true },
        connectErrors: withoutConnection(s.connectErrors, connectionId)
      }))
      try {
        const info = await call('session:open', connectionId, prompted)
        set((s) => ({
          sessions: { ...s.sessions, [connectionId]: { sessionId: info.sessionId, serverVersion: info.serverVersion } },
          // A saved connection opens on its own database, listed under it or not.
          expanded: { ...s.expanded, [key('c', connectionId)]: !derived, [key('db', connectionId)]: true }
        }))
        if (listsDatabases(c)) void get().loadDatabases(connectionId)
        if (get().pendingEditor === connectionId) {
          set({ pendingEditor: null })
          editorHooks.newEditor(connectionId)
        }
        await get().loadSchemas(connectionId)
      } catch (e) {
        set((s) => ({
          connectErrors: { ...s.connectErrors, [connectionId]: message(e) },
          pendingEditor: s.pendingEditor === connectionId ? null : s.pendingEditor
        }))
        get().notify('error', `${c.name}: ${message(e)}`)
      } finally {
        set((s) => ({ connecting: { ...s.connecting, [connectionId]: false } }))
      }
    },

    async disconnect(connectionId) {
      // Connections to the server's other databases close first, each asking about its own tabs.
      if (!splitConnectionId(connectionId).database) {
        for (const c of get().connections) {
          if (splitConnectionId(c.id).connectionId !== connectionId || c.id === connectionId) continue
          await get().disconnect(c.id)
          if (get().sessions[c.id]) return
        }
      }
      // SQL editors on this connection close too, after asking about uncommitted work.
      const editorTabs = get()
        .tabs.filter((t) => t.kind === 'sql' && t.connectionId === connectionId)
        .map((t) => t.id)
      if (editorTabs.length && !(await editorHooks.requestClose(editorTabs))) return
      const objectTabs = get()
        .tabs.filter((t) => (t.kind === 'object' || t.kind === 'design') && t.connectionId === connectionId)
        .map((t) => t.id)
      if (objectTabs.length && !(await objectHooks.requestClose(objectTabs))) return
      const session = get().sessions[connectionId]
      set((s) => {
        const sessions = { ...s.sessions }
        delete sessions[connectionId]
        const databases = withoutConnection(s.databases, connectionId)
        return {
          sessions,
          databases,
          connections: withDatabases(s.connections, databases),
          schemas: withoutConnection(s.schemas, connectionId),
          objects: withoutConnection(s.objects, connectionId),
          columns: withoutConnection(s.columns, connectionId),
          expanded: { ...s.expanded, [key('c', connectionId)]: false, [key('db', connectionId)]: false },
          tabs: s.tabs.filter((t) => t.kind === 'welcome' || t.connectionId !== connectionId),
          activeTab: s.tabs.some((t) => t.id === s.activeTab && t.kind !== 'welcome' && t.connectionId === connectionId)
            ? 'welcome'
            : s.activeTab
        }
      })
      if (session) await call('session:close', session.sessionId).catch(() => undefined)
    },

    deleteConnection(c) {
      set({
        dialog: {
          kind: 'confirm',
          title: 'Delete connection',
          message: `Delete "${c.name}"? Its saved password is removed too. This cannot be undone.`,
          confirmLabel: 'Delete',
          onConfirm: () => {
            void (async () => {
              await get().disconnect(c.id)
              await call('connections:delete', c.id)
              await get().loadConnections()
            })()
          }
        }
      })
    },

    async duplicateConnection(id) {
      try {
        const copy = await call('connections:duplicate', id)
        await get().loadConnections()
        set({ selectedId: key('c', copy.id) })
      } catch (e) {
        get().notify('error', message(e))
      }
    },

    resetSessions(reason) {
      set((s) => ({
        sessions: {},
        databases: {},
        connections: withDatabases(s.connections, {}),
        schemas: {},
        objects: {},
        columns: {},
        // SQL editors stay open with their text; they reconnect on the next run.
        tabs: s.tabs.filter((t) => t.kind === 'welcome' || t.kind === 'sql'),
        activeTab: s.tabs.some((t) => t.id === s.activeTab && t.kind === 'sql') ? s.activeTab : 'welcome',
        notice: { kind: 'error', text: `${reason} All connections were closed.` }
      }))
      editorHooks.sessionsLost(reason)
      objectHooks.sessionsLost()
    },

    setExpanded(nodeId, open) {
      set((s) => ({ expanded: { ...s.expanded, [nodeId]: open } }))
    },

    async loadDatabases(connectionId) {
      await load('databases', connectionId, connectionId, (sid) => call('meta:databases', sid))
      set((s) => ({ connections: withDatabases(s.connections, s.databases) }))
    },
    loadSchemas: (connectionId) => load('schemas', connectionId, connectionId, (sid) => call('meta:schemas', sid)),
    loadObjects: (connectionId, schema, kind) =>
      load('objects', key(connectionId, schema, kind), connectionId, (sid) => call('meta:objects', sid, schema, kind)),
    loadColumns: (connectionId, schema, table) =>
      load('columns', key(connectionId, schema, table), connectionId, (sid) =>
        call('meta:columns', sid, schema, table)
      ),

    refreshConnection(connectionId) {
      set((s) => ({
        schemas: withoutConnection(s.schemas, connectionId),
        objects: withoutConnection(s.objects, connectionId),
        columns: withoutConnection(s.columns, connectionId)
      }))
      // Reload whatever is currently expanded.
      void get().loadSchemas(connectionId)
      const c = get().connections.find((x) => x.id === connectionId)
      if (c && listsDatabases(c)) void get().loadDatabases(connectionId)
      const prefix = key('k', connectionId) + SEP
      for (const [id, open] of Object.entries(get().expanded)) {
        if (!open || !id.startsWith(prefix)) continue
        const [, , schema, kind] = id.split(SEP)
        if (schema && kind) void get().loadObjects(connectionId, schema, kind as ObjectKind)
      }
    },

    setFilter: (filter) => set({ filter }),
    setShowSystem: (showSystem) => set({ showSystem }),
    select: (selectedId) => set({ selectedId }),

    openObject(connectionId, object) {
      const id = key('tab', connectionId, object.schema, object.kind, object.name, object.signature ?? '')
      set((s) => ({
        tabs: s.tabs.some((t) => t.id === id) ? s.tabs : [...s.tabs, { id, kind: 'object', connectionId, object }],
        activeTab: id
      }))
      if (['table', 'view', 'materialized_view'].includes(object.kind)) {
        const k = key(connectionId, object.schema, object.name)
        if (get().columns[k]?.status !== 'ready') void get().loadColumns(connectionId, object.schema, object.name)
      }
    },

    closeTab(id) {
      if (id === 'welcome') return
      const tab = get().tabs.find((t) => t.id === id)
      if (tab?.kind === 'sql') void editorHooks.requestClose([id])
      else if (tab?.kind === 'object' || tab?.kind === 'design') void objectHooks.requestClose([id])
      else get().removeTab(id)
    },

    removeTab(id) {
      set((s) => {
        const idx = s.tabs.findIndex((t) => t.id === id)
        if (idx < 0) return s
        const tabs = s.tabs.filter((t) => t.id !== id)
        const activeTab = s.activeTab === id ? (tabs[Math.max(0, idx - 1)]?.id ?? 'welcome') : s.activeTab
        return { tabs, activeTab }
      })
    },

    addTab(tab) {
      set((s) => ({ tabs: s.tabs.some((t) => t.id === tab.id) ? s.tabs : [...s.tabs, tab], activeTab: tab.id }))
    },

    openEditor(connectionId) {
      if (get().sessions[connectionId]) {
        editorHooks.newEditor(connectionId)
        return
      }
      set({ pendingEditor: connectionId })
      void get().connect(connectionId)
    },

    newTable(connectionId, schema) {
      const id = key('design', connectionId, schema, String(++designSeq))
      get().addTab({ id, kind: 'design', connectionId, schema })
    },

    openMonitor(connectionId) {
      if (!get().sessions[connectionId]) {
        get().notify('info', 'Connect first to monitor the server.')
        return
      }
      get().addTab({ id: key('monitor', connectionId), kind: 'monitor', connectionId })
    },

    openTool(kind, connectionId, schema) {
      if (!get().sessions[connectionId]) {
        get().notify('info', 'Connect first.')
        return
      }
      // One diagram or builder per schema; compare tabs are independent.
      const id = kind === 'compare' ? key('compare', String(++designSeq)) : key(kind, connectionId, schema)
      get().addTab({ id, kind, connectionId, schema })
    },

    setActiveTab: (activeTab) => set({ activeTab }),
    openDialog: (dialog) => set({ dialog }),
    closeDialog: () => set({ dialog: null }),
    notify: (kind, text) => set({ notice: { kind, text } })
  }
})
