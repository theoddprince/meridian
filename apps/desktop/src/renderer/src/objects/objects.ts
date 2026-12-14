import { create } from 'zustand'
import {
  qualifiedName,
  quoteIdent,
  type Cell,
  type ColumnInfo,
  type EngineId,
  type ExecError,
  type ObjectSource,
  type QueryColumn,
  type SchemaObject,
  type TableDesign,
  type TableDetails
} from '@meridian/core'
import type { ApplyOutcome, ApplyStatement, FetchOutcome } from '@meridian/ipc-contract'
import {
  alterScript,
  createScript,
  dmlScript,
  splitStatements,
  type DesignColumn,
  type RowEdit,
  type TableDraft
} from '@meridian/sql-tools'
import { call, message } from '../api'
import { choose, PAGE_SIZE } from '../editor/editors'
import { createModel, disposeModel, editorFor, getModel, monaco, PART_SEP } from '../editor/monaco'
import { key, registerObjectHooks, useStore, type Load } from '../store'

export type SubView = 'columns' | 'constraints' | 'indexes' | 'data' | 'ddl' | 'source' | 'design'

export interface DataState {
  status: 'loading' | 'ready' | 'error'
  error?: string
  sql: string
  columns: QueryColumn[]
  /** Rows as fetched; appended in place, `version` changes on every change. */
  rows: Cell[][]
  version: number
  cursorId?: string
  fetching: boolean
  elapsedMs: number
  where: string
  orderBy: string
  /** Indexes of the columns that identify a row; null when rows cannot be edited. */
  keyColumns: number[] | null
  readOnlyReason?: string
  /** Per column: false when the grid must not write it (identity, computed, binary). */
  writable: boolean[]
  /** New values of fetched rows, by row index; an undefined entry is unchanged. */
  changes: Record<number, (Cell | undefined)[]>
  deleted: Record<number, true>
  /** New rows; an undefined value is left to the column default. */
  inserted: (Cell | undefined)[][]
  applying: boolean
}

export interface SourceState {
  status: 'loading' | 'ready' | 'error'
  error?: string
  source?: ObjectSource
  part: number
  /** Text as last loaded or compiled, per part; the Monaco models hold the current text. */
  saved: string[]
  dirty: boolean[]
  compiling: boolean
  /** Result of the last compile. */
  outcome?: { ok: boolean; text: string }
}

export interface DesignState {
  /** The table as it is in the database; null for a new table. */
  before: TableDesign | null
  draft: TableDraft
  /** The draft as first shown, to tell whether anything changed. */
  initial: string
  applying: boolean
  error?: string
}

export interface ObjectTabState {
  id: string
  connectionId: string
  object: SchemaObject
  view: SubView
  session: { status: 'none' | 'opening' | 'ready' | 'error'; sessionId?: string; error?: string }
  details: Load<TableDetails> | null
  ddl: Load<string> | null
  source: SourceState | null
  data: DataState | null
  design: DesignState | null
}

interface ObjectsState {
  tabs: Record<string, ObjectTabState>
  /** Creates the state of an object or designer tab the first time it is shown. */
  init(tabId: string): void
  setView(tabId: string, view: SubView): void
  loadDetails(tabId: string): Promise<void>
  loadDdl(tabId: string): Promise<void>
  loadSource(tabId: string): Promise<void>
  setPart(tabId: string, part: number): void
  markSourceDirty(tabId: string, part: number): void
  compile(tabId: string): Promise<void>
  loadData(tabId: string, opts?: { where?: string; orderBy?: string; force?: boolean }): Promise<void>
  fetchMore(tabId: string, all?: boolean): Promise<void>
  editCell(tabId: string, row: number, col: number, value: Cell): void
  deleteRows(tabId: string, rows: number[]): void
  revertRows(tabId: string, rows: number[]): void
  insertRow(tabId: string): void
  revertAll(tabId: string): void
  saveData(tabId: string): Promise<void>
  startDesign(tabId: string): void
  updateDraft(tabId: string, fn: (d: TableDraft) => TableDraft): void
  resetDesign(tabId: string): void
  applyDesign(tabId: string): Promise<void>
  /** Asks about pending changes, then closes the tabs and their sessions. False if the user cancelled. */
  requestClose(tabIds: string[]): Promise<boolean>
  sessionsLost(): void
}

export const isTable = (o: SchemaObject): boolean => o.kind === 'table'
export const hasColumns = (o: SchemaObject): boolean => ['table', 'view', 'materialized_view'].includes(o.kind)
export const hasSource = (o: SchemaObject): boolean =>
  ['view', 'materialized_view', 'procedure', 'function', 'package', 'trigger'].includes(o.kind)

/** Pending row changes in a data tab. */
export function pendingCount(d: DataState | null): number {
  if (!d) return 0
  return Object.keys(d.changes).length + Object.keys(d.deleted).length + d.inserted.length
}

export function designDirty(d: DesignState | null): boolean {
  return Boolean(d && JSON.stringify(d.draft) !== d.initial)
}

/** Anything in the tab that would be lost on close. */
export function tabDirty(t: ObjectTabState | undefined): boolean {
  if (!t) return false
  return pendingCount(t.data) > 0 || designDirty(t.design) || Boolean(t.source?.dirty.some(Boolean))
}

/** Views requested for tabs that have not been shown yet. */
const pendingViews = new Map<string, SubView>()

/** Opens an object's tab on one of its views (Data, Design, Source…). */
export function openObjectAt(connectionId: string, object: SchemaObject, view: SubView): void {
  useStore.getState().openObject(connectionId, object)
  const id = useStore.getState().activeTab
  if (useObjects.getState().tabs[id]) useObjects.getState().setView(id, view)
  else pendingViews.set(id, view)
}

const modelId = (tabId: string, part: number): string => `${tabId}${PART_SEP}${part}`

const cellText = (v: Cell | undefined): string => (v === undefined ? '\u0000' : v === null ? '\u0001' : String(v))

let columnSeq = 0
const newColumnId = (): string => `col${++columnSeq}`

/** The table as the designer edits it. */
function designOf(o: SchemaObject, d: TableDetails): TableDesign {
  const pk = d.constraints.find((k) => k.type === 'primary')
  const pkCols = new Set(pk?.columns ?? [])
  return {
    schema: o.schema,
    name: o.name,
    primaryKeyName: pk?.name || undefined,
    columns: d.columns.map((c) => ({
      name: c.name,
      dataType: c.dataType,
      nullable: c.nullable,
      primaryKey: pkCols.has(c.name),
      defaultValue: c.defaultValue ?? null,
      identity: c.identity,
      generated: c.generated,
      comment: c.comment
    }))
  }
}

function draftOf(before: TableDesign): TableDraft {
  return {
    schema: before.schema,
    name: before.name,
    primaryKeyName: before.primaryKeyName,
    columns: before.columns.map((c): DesignColumn => ({ ...c, id: newColumnId(), original: c.name }))
  }
}

/** A sensible first column for a new table in each engine. */
function newTableDraft(engine: EngineId, schema: string): TableDraft {
  const idType = { oracle: 'NUMBER(10)', postgres: 'integer', mssql: 'int', mysql: 'int', sqlite: 'INTEGER' }[engine]
  return {
    schema,
    name: '',
    columns: [{ id: newColumnId(), name: 'id', dataType: idType, nullable: false, primaryKey: true, identity: true }]
  }
}

/** Columns that identify a row: the primary key, else a unique key on NOT NULL columns. */
function keyColumnsOf(d: TableDetails): number[] | null {
  const index = (names: string[]): number[] => names.map((n) => d.columns.findIndex((c) => c.name === n))
  const pk = d.constraints.find((k) => k.type === 'primary')
  if (pk?.columns.length) return index(pk.columns)
  for (const k of d.constraints) {
    if (k.type !== 'unique' || !k.columns.length) continue
    if (k.columns.every((n) => d.columns.find((c) => c.name === n)?.nullable === false)) return index(k.columns)
  }
  return null
}

const engineOf = (connectionId: string): EngineId | undefined =>
  useStore.getState().connections.find((c) => c.id === connectionId)?.engine

const notify = (kind: 'error' | 'info', text: string): void => useStore.getState().notify(kind, text)

function review(
  title: string,
  intro: string,
  sql: string,
  confirmLabel: string,
  connectionId: string
): Promise<boolean> {
  const c = useStore.getState().connections.find((x) => x.id === connectionId)
  const warning =
    c?.environment === 'prod' ? `${c.name} is a PRODUCTION connection. Check the script carefully.` : undefined
  return new Promise((resolve) =>
    useStore.getState().openDialog({ kind: 'review', title, intro, sql, warning, confirmLabel, resolve })
  )
}

/** Error text for a failed change script, naming the statement that failed. */
function failure(r: Extract<ApplyOutcome, { ok: false }>, total: number, engine: EngineId, ddl: boolean): string {
  let text = r.error.message
  if (total > 1) text = `Statement ${r.index + 1} of ${total} failed: ${text}`
  if (ddl && r.index > 0 && (engine === 'oracle' || engine === 'mysql')) {
    text += ` ${engine === 'oracle' ? 'Oracle' : 'MySQL'} commits each DDL statement at once, so the statements before it were applied.`
  } else text += ' Nothing was changed.'
  return text
}

const sqlText = (statements: ApplyStatement[], engine: EngineId): string =>
  statements.map((s) => (engine === 'mssql' && /\n/.test(s.sql) ? `${s.sql}\nGO` : `${s.sql};`)).join('\n')

export const useObjects = create<ObjectsState>()((set, get) => {
  const patch = (tabId: string, p: Partial<ObjectTabState> | ((t: ObjectTabState) => Partial<ObjectTabState>)): void =>
    set((s) => {
      const t = s.tabs[tabId]
      if (!t) return s
      return { tabs: { ...s.tabs, [tabId]: { ...t, ...(typeof p === 'function' ? p(t) : p) } } }
    })
  const patchData = (tabId: string, p: Partial<DataState> | ((d: DataState) => Partial<DataState>)): void =>
    patch(tabId, (t) => (t.data ? { data: { ...t.data, ...(typeof p === 'function' ? p(t.data) : p) } } : {}))
  const patchSource = (tabId: string, p: Partial<SourceState>): void =>
    patch(tabId, (t) => (t.source ? { source: { ...t.source, ...p } } : {}))
  const patchDesign = (tabId: string, p: Partial<DesignState>): void =>
    patch(tabId, (t) => (t.design ? { design: { ...t.design, ...p } } : {}))

  /** The explorer's session for the tab's connection: catalog reads go through it. */
  const explorerSession = (tabId: string): string => {
    const t = get().tabs[tabId]
    const s = t && useStore.getState().sessions[t.connectionId]
    if (!s) throw new Error('The connection is closed. Connect again to load this object.')
    return s.sessionId
  }

  /** The tab's own session, opened on first use: it reads the data and runs change scripts. */
  async function tabSession(tabId: string): Promise<string | null> {
    const t = get().tabs[tabId]
    if (!t) return null
    if (t.session.status === 'ready' && t.session.sessionId) return t.session.sessionId
    patch(tabId, { session: { status: 'opening' } })
    try {
      const info = await call('session:open', t.connectionId)
      if (!get().tabs[tabId]) {
        await call('session:close', info.sessionId).catch(() => undefined)
        return null
      }
      patch(tabId, { session: { status: 'ready', sessionId: info.sessionId } })
      return info.sessionId
    } catch (e) {
      patch(tabId, { session: { status: 'error', error: message(e) } })
      notify('error', message(e))
      return null
    }
  }

  async function closeTabState(tabId: string): Promise<void> {
    const t = get().tabs[tabId]
    if (!t) return
    t.source?.source?.parts.forEach((_, i) => disposeModel(modelId(tabId, i)))
    set((s) => {
      const tabs = { ...s.tabs }
      delete tabs[tabId]
      return { tabs }
    })
    if (t.session.sessionId) await call('session:close', t.session.sessionId).catch(() => undefined)
  }

  /** Marks an error from a failed compile in the editor, at the statement that failed. */
  function markError(tabId: string, part: number, statementStart: number, err: ExecError): void {
    const model = getModel(modelId(tabId, part))
    if (!model) return
    let start = statementStart
    if (err.offset !== undefined) start += err.offset
    else if (err.line !== undefined) {
      const base = model.getPositionAt(statementStart)
      start = model.getOffsetAt({ lineNumber: base.lineNumber + err.line - 1, column: 1 })
    }
    const a = model.getPositionAt(start)
    const word = model.getWordAtPosition(a)
    monaco.editor.setModelMarkers(model, 'meridian', [
      {
        severity: monaco.MarkerSeverity.Error,
        message: err.message,
        startLineNumber: a.lineNumber,
        startColumn: word?.startColumn ?? a.column,
        endLineNumber: a.lineNumber,
        endColumn: word?.endColumn ?? model.getLineMaxColumn(a.lineNumber)
      }
    ])
    editorFor(modelId(tabId, part))?.revealLineInCenterIfOutsideViewport(a.lineNumber)
  }

  const api: ObjectsState = {
    tabs: {},

    init(tabId) {
      if (get().tabs[tabId]) return
      const tab = useStore.getState().tabs.find((t) => t.id === tabId)
      if (!tab || (tab.kind !== 'object' && tab.kind !== 'design')) return
      const engine = engineOf(tab.connectionId)
      if (!engine) return
      const object: SchemaObject = tab.kind === 'object' ? tab.object : { schema: tab.schema, name: '', kind: 'table' }
      const state: ObjectTabState = {
        id: tabId,
        connectionId: tab.connectionId,
        object,
        view:
          pendingViews.get(tabId) ??
          (tab.kind === 'design' ? 'design' : hasColumns(object) ? 'columns' : hasSource(object) ? 'source' : 'ddl'),
        session: { status: 'none' },
        details: null,
        ddl: null,
        source: null,
        data: null,
        design: null
      }
      if (tab.kind === 'design') {
        const draft = newTableDraft(engine, tab.schema)
        state.design = { before: null, draft, initial: JSON.stringify(draft), applying: false }
      }
      pendingViews.delete(tabId)
      set((s) => ({ tabs: { ...s.tabs, [tabId]: state } }))
      get().setView(tabId, state.view)
    },

    setView(tabId, view) {
      patch(tabId, { view })
      const t = get().tabs[tabId]
      if (!t) return
      if ((view === 'columns' || view === 'constraints' || view === 'indexes') && !t.details)
        void get().loadDetails(tabId)
      if (view === 'ddl' && !t.ddl) void get().loadDdl(tabId)
      if (view === 'source' && !t.source) void get().loadSource(tabId)
      if (view === 'data' && !t.data) void get().loadData(tabId)
      if (view === 'design' && !t.design) get().startDesign(tabId)
    },

    async loadDetails(tabId) {
      const t = get().tabs[tabId]
      if (!t) return
      patch(tabId, { details: { status: 'loading' } })
      try {
        const items = await call('meta:table', explorerSession(tabId), t.object.schema, t.object.name)
        patch(tabId, { details: { status: 'ready', items } })
      } catch (e) {
        patch(tabId, { details: { status: 'error', error: message(e) } })
      }
    },

    async loadDdl(tabId) {
      const t = get().tabs[tabId]
      if (!t) return
      patch(tabId, { ddl: { status: 'loading' } })
      try {
        const items = await call('meta:ddl', explorerSession(tabId), t.object)
        patch(tabId, { ddl: { status: 'ready', items } })
      } catch (e) {
        patch(tabId, { ddl: { status: 'error', error: message(e) } })
      }
    },

    async loadSource(tabId) {
      const t = get().tabs[tabId]
      const engine = t && engineOf(t.connectionId)
      if (!t || !engine) return
      patch(tabId, {
        source: { status: 'loading', part: t.source?.part ?? 0, saved: [], dirty: [], compiling: false }
      })
      try {
        const source = await call('meta:source', explorerSession(tabId), t.object)
        source.parts.forEach((p, i) => {
          const existing = getModel(modelId(tabId, i))
          if (existing) {
            existing.setValue(p.text)
            monaco.editor.setModelMarkers(existing, 'meridian', [])
          } else createModel(modelId(tabId, i), p.text, engine)
        })
        patchSource(tabId, {
          status: 'ready',
          source,
          part: Math.min(t.source?.part ?? 0, source.parts.length - 1),
          saved: source.parts.map((p) => p.text),
          dirty: source.parts.map(() => false),
          outcome: undefined
        })
      } catch (e) {
        patchSource(tabId, { status: 'error', error: message(e) })
      }
    },

    setPart(tabId, part) {
      patchSource(tabId, { part })
    },

    markSourceDirty(tabId, part) {
      const src = get().tabs[tabId]?.source
      const model = getModel(modelId(tabId, part))
      if (!src || !model) return
      const dirty = model.getValue() !== src.saved[part]
      if (src.dirty[part] !== dirty) patchSource(tabId, { dirty: src.dirty.map((d, i) => (i === part ? dirty : d)) })
    },

    async compile(tabId) {
      const t = get().tabs[tabId]
      const engine = t && engineOf(t.connectionId)
      const src = t?.source
      if (!t || !engine || !src?.source || src.compiling) return
      const partIndex = src.part
      const part = src.source.parts[partIndex]
      const model = getModel(modelId(tabId, partIndex))
      if (!part || !model) return
      const text = model.getValue()
      const units = splitStatements(text, engine).filter((s) => !s.skipped && s.text.trim())
      if (!units.length) {
        notify('info', 'There is nothing to compile.')
        return
      }
      const conn = useStore.getState().connections.find((c) => c.id === t.connectionId)
      if (conn?.environment === 'prod') {
        const ok = await choose(
          'Compile on production',
          `Compile ${t.object.name} on ${conn.name}, a PRODUCTION connection?`,
          [{ label: 'Compile', value: 'yes', style: 'danger' }]
        )
        if (ok !== 'yes') return
      }
      monaco.editor.setModelMarkers(model, 'meridian', [])
      patchSource(tabId, { compiling: true, outcome: undefined })
      try {
        const sessionId = await tabSession(tabId)
        if (!sessionId) return
        const setup = (src.source.setup ?? []).map((sql) => ({ sql }))
        const r = await call('exec:apply', sessionId, [...setup, ...units.map((u) => ({ sql: u.text }))])
        // Oracle stores compile errors and reports success with a warning; read them in every case.
        const errors = part.type ? await call('meta:errors', sessionId, t.object, part.type).catch(() => []) : []
        if (!r.ok) {
          const unit = units[r.index - setup.length]
          if (unit) markError(tabId, partIndex, unit.start, r.error)
          patchSource(tabId, { outcome: { ok: false, text: r.error.message } })
          return
        }
        if (errors.length) {
          // Oracle counts lines from the object keyword (PACKAGE, PROCEDURE…), after CREATE OR REPLACE.
          const unit = units.find((u) => /^\s*CREATE\b/i.test(u.text)) ?? units[0]
          const lead = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?/i.exec(unit?.text ?? '')
          const base = model.getPositionAt((unit?.start ?? 0) + (lead?.[0].length ?? 0))
          monaco.editor.setModelMarkers(
            model,
            'meridian',
            errors.map((e) => {
              const line = Math.min(model.getLineCount(), base.lineNumber + e.line - 1)
              const column = e.line === 1 ? base.column + e.column - 1 : Math.max(1, e.column)
              const word = model.getWordAtPosition({ lineNumber: line, column })
              return {
                severity: e.severity === 'WARNING' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
                message: e.message,
                startLineNumber: line,
                startColumn: word?.startColumn ?? column,
                endLineNumber: line,
                endColumn: word?.endColumn ?? model.getLineMaxColumn(line)
              }
            })
          )
        }
        const failed = errors.filter((e) => e.severity !== 'WARNING').length
        const saved = src.saved.map((s, i) => (i === partIndex ? text : s))
        patchSource(tabId, {
          saved,
          dirty: get().tabs[tabId]?.source?.dirty.map((d, i) => (i === partIndex ? false : d)) ?? [],
          outcome: failed
            ? {
                ok: false,
                text: `Compiled with ${failed} ${failed === 1 ? 'error' : 'errors'}; the object is invalid.`
              }
            : { ok: true, text: `${part.label === 'Source' ? t.object.name : part.label} compiled.` }
        })
        // The object may have changed status (valid / invalid) or appeared.
        void useStore.getState().loadObjects(t.connectionId, t.object.schema, t.object.kind)
        patch(tabId, { ddl: null })
      } finally {
        patchSource(tabId, { compiling: false })
      }
    },

    async loadData(tabId, opts = {}) {
      const t = get().tabs[tabId]
      const engine = t && engineOf(t.connectionId)
      if (!t || !engine) return
      if (pendingCount(t.data) && !opts.force) {
        const r = await choose('Discard changes', 'Reloading discards the changes you have not saved.', [
          { label: 'Discard and reload', value: 'yes', style: 'danger' }
        ])
        if (r !== 'yes') return
      }
      const where = opts.where ?? t.data?.where ?? ''
      const orderBy = opts.orderBy ?? t.data?.orderBy ?? ''
      const base: DataState = {
        status: 'loading',
        sql: '',
        columns: [],
        rows: [],
        version: 0,
        fetching: false,
        elapsedMs: 0,
        where,
        orderBy,
        keyColumns: null,
        writable: [],
        changes: {},
        deleted: {},
        inserted: [],
        applying: false
      }
      patch(tabId, { data: base })
      try {
        let details = t.details?.status === 'ready' ? t.details.items : undefined
        if (!details) {
          await get().loadDetails(tabId)
          const d = get().tabs[tabId]?.details
          if (d?.status === 'error') throw new Error(d.error)
          details = d?.status === 'ready' ? d.items : undefined
        }
        if (!details) return
        const cols = details.columns.map((c) => quoteIdent(c.name, engine)).join(', ')
        let sql = `SELECT ${cols || '*'} FROM ${qualifiedName(engine, t.object.schema, t.object.name)}`
        if (where.trim()) sql += `\nWHERE ${where.trim()}`
        if (orderBy.trim()) sql += `\nORDER BY ${orderBy.trim()}`
        const sessionId = await tabSession(tabId)
        if (!sessionId) throw new Error(get().tabs[tabId]?.session.error ?? 'Could not open a session')
        const r = await call('exec:run', sessionId, sql, [], PAGE_SIZE)
        if (!r.ok) throw new Error(r.error.message)
        const res = r.results.find((x) => x.columns)
        const columns: QueryColumn[] = res?.columns ?? []
        const keys = isTable(t.object) ? keyColumnsOf(details) : null
        const info = (i: number): ColumnInfo | undefined => details?.columns[i]
        patchData(tabId, {
          status: 'ready',
          sql,
          columns,
          rows: res?.page?.rows ?? [],
          version: 1,
          cursorId: res?.cursorId,
          elapsedMs: r.elapsedMs,
          keyColumns: keys,
          readOnlyReason: !isTable(t.object)
            ? `${t.object.kind === 'view' ? 'Views' : 'Materialized views'} are shown read-only.`
            : keys
              ? undefined
              : 'This table has no primary key (or unique key on NOT NULL columns), so its rows cannot be told apart for editing.',
          writable: columns.map((c, i) => {
            const ci = info(i)
            return Boolean(keys) && !ci?.identity && !ci?.generated && c.kind !== 'binary'
          })
        })
      } catch (e) {
        patchData(tabId, { status: 'error', error: message(e) })
      }
    },

    async fetchMore(tabId, all = false) {
      const t = get().tabs[tabId]
      const d = t?.data
      const sessionId = t?.session.sessionId
      if (!d?.cursorId || d.fetching || !sessionId) return
      patchData(tabId, { fetching: true })
      try {
        const cursorId = d.cursorId
        for (;;) {
          const r: FetchOutcome = await call('exec:fetch', sessionId, cursorId, all ? 5000 : PAGE_SIZE)
          if (!r.ok) throw new Error(r.error.message)
          const cur = get().tabs[tabId]?.data
          if (!cur || cur.cursorId !== cursorId) return
          cur.rows.push(...r.rows)
          patchData(tabId, { version: cur.version + 1, cursorId: r.done ? undefined : cursorId })
          if (r.done || !all) break
        }
      } catch (e) {
        notify('error', message(e))
        patchData(tabId, { cursorId: undefined })
      } finally {
        patchData(tabId, { fetching: false })
      }
    },

    editCell(tabId, row, col, value) {
      patchData(tabId, (d) => {
        if (row >= d.rows.length) {
          const i = row - d.rows.length
          const inserted = d.inserted.map((r, j) => (j === i ? r.map((v, c) => (c === col ? value : v)) : r))
          return { inserted, version: d.version + 1 }
        }
        const original = d.rows[row]?.[col] ?? null
        const current = d.changes[row] ?? d.columns.map(() => undefined)
        const next = current.map((v, c) =>
          c === col ? (cellText(value) === cellText(original) ? undefined : value) : v
        )
        const changes = { ...d.changes }
        if (next.every((v) => v === undefined)) delete changes[row]
        else changes[row] = next
        return { changes, version: d.version + 1 }
      })
    },

    deleteRows(tabId, rows) {
      patchData(tabId, (d) => {
        const deleted = { ...d.deleted }
        const drop = new Set(rows.filter((r) => r >= d.rows.length).map((r) => r - d.rows.length))
        for (const r of rows) if (r < d.rows.length) deleted[r] = true
        return { deleted, inserted: d.inserted.filter((_, i) => !drop.has(i)), version: d.version + 1 }
      })
    },

    revertRows(tabId, rows) {
      patchData(tabId, (d) => {
        const changes = { ...d.changes }
        const deleted = { ...d.deleted }
        const drop = new Set(rows.filter((r) => r >= d.rows.length).map((r) => r - d.rows.length))
        for (const r of rows) {
          delete changes[r]
          delete deleted[r]
        }
        return { changes, deleted, inserted: d.inserted.filter((_, i) => !drop.has(i)), version: d.version + 1 }
      })
    },

    insertRow(tabId) {
      patchData(tabId, (d) => ({ inserted: [...d.inserted, d.columns.map(() => undefined)], version: d.version + 1 }))
    },

    revertAll(tabId) {
      patchData(tabId, (d) => ({ changes: {}, deleted: {}, inserted: [], version: d.version + 1 }))
    },

    async saveData(tabId) {
      const t = get().tabs[tabId]
      const d = t?.data
      const engine = t && engineOf(t.connectionId)
      if (!t || !d || !engine || !d.keyColumns || d.applying || !pendingCount(d)) return
      const keys = d.keyColumns
      const edits: RowEdit[] = []
      for (const r of Object.keys(d.deleted).map(Number)) {
        edits.push({ kind: 'delete', key: keys.map((k) => d.rows[r]?.[k] ?? null) })
      }
      for (const [r, values] of Object.entries(d.changes)) {
        if (d.deleted[Number(r)]) continue
        edits.push({ kind: 'update', key: keys.map((k) => d.rows[Number(r)]?.[k] ?? null), values })
      }
      for (const values of d.inserted) edits.push({ kind: 'insert', values })
      const statements = dmlScript(engine, t.object, d.columns, keys, edits)
      const n = statements.length
      const ok = await review(
        'Save changes',
        `${n} ${n === 1 ? 'statement' : 'statements'} will run in one transaction. If any row was changed by someone else meanwhile, nothing is saved.`,
        sqlText(statements, engine),
        'Save',
        t.connectionId
      )
      if (!ok) return
      patchData(tabId, { applying: true })
      try {
        const sessionId = await tabSession(tabId)
        if (!sessionId) return
        const r = await call('exec:apply', sessionId, statements)
        if (!r.ok) {
          notify('error', failure(r, n, engine, false))
          return
        }
        notify('info', `Saved ${n} ${n === 1 ? 'change' : 'changes'} to ${t.object.name}.`)
        await get().loadData(tabId, { force: true })
      } finally {
        patchData(tabId, { applying: false })
      }
    },

    startDesign(tabId) {
      const t = get().tabs[tabId]
      if (!t) return
      const details = t.details
      if (details?.status !== 'ready') {
        void get()
          .loadDetails(tabId)
          .then(() => {
            if (get().tabs[tabId]?.details?.status === 'ready') get().startDesign(tabId)
          })
        return
      }
      const before = designOf(t.object, details.items)
      const draft = draftOf(before)
      patch(tabId, { design: { before, draft, initial: JSON.stringify(draft), applying: false } })
    },

    updateDraft(tabId, fn) {
      const d = get().tabs[tabId]?.design
      if (d) patchDesign(tabId, { draft: fn(d.draft), error: undefined })
    },

    resetDesign(tabId) {
      const d = get().tabs[tabId]?.design
      if (d) patchDesign(tabId, { draft: JSON.parse(d.initial) as TableDraft, error: undefined })
    },

    async applyDesign(tabId) {
      const t = get().tabs[tabId]
      const d = t?.design
      const engine = t && engineOf(t.connectionId)
      if (!t || !d || !engine || d.applying) return
      const script = d.before ? alterScript(engine, d.before, d.draft) : createScript(engine, d.draft)
      if (script.problems.length) {
        patchDesign(tabId, { error: script.problems.join(' ') })
        return
      }
      if (!script.statements.length) {
        notify('info', 'Nothing has changed.')
        return
      }
      const statements = script.statements.map((sql) => ({ sql }))
      const n = statements.length
      const nonTransactional = engine === 'oracle' || engine === 'mysql'
      const ok = await review(
        d.before ? `Alter ${d.before.name}` : 'Create table',
        nonTransactional && n > 1
          ? `${n} statements will run. ${engine === 'oracle' ? 'Oracle' : 'MySQL'} commits each DDL statement at once, so if one fails, the ones before it stay applied.`
          : `${n === 1 ? 'This statement' : `These ${n} statements`} will run in one transaction.`,
        sqlText(statements, engine),
        d.before ? 'Apply' : 'Create',
        t.connectionId
      )
      if (!ok) return
      patchDesign(tabId, { applying: true, error: undefined })
      try {
        const sessionId = await tabSession(tabId)
        if (!sessionId) return
        const r = await call('exec:apply', sessionId, statements)
        if (!r.ok) {
          patchDesign(tabId, { error: failure(r, n, engine, true) })
          return
        }
        const st = useStore.getState()
        void st.loadObjects(t.connectionId, d.draft.schema, 'table')
        st.setExpanded(key('k', t.connectionId, d.draft.schema, 'table'), true)
        const name = d.draft.name.trim()
        if (!d.before) {
          notify('info', `Created table ${name}.`)
          await closeTabState(tabId)
          st.removeTab(tabId)
          st.openObject(t.connectionId, { schema: d.draft.schema, name, kind: 'table' })
          return
        }
        notify('info', `Altered table ${name}.`)
        if (name !== d.before.name) {
          // A renamed table is a different object: reopen it under its new name.
          await closeTabState(tabId)
          st.removeTab(tabId)
          st.openObject(t.connectionId, { schema: d.draft.schema, name, kind: 'table' })
          return
        }
        patch(tabId, { data: null, ddl: null, design: null })
        void useStore.getState().loadColumns(t.connectionId, t.object.schema, t.object.name)
        await get().loadDetails(tabId)
        get().startDesign(tabId)
      } finally {
        patchDesign(tabId, { applying: false })
      }
    },

    async requestClose(tabIds) {
      const dirty = tabIds.filter((id) => tabDirty(get().tabs[id]))
      if (dirty.length) {
        const names = dirty.map((id) => get().tabs[id]?.object.name || 'New table').join(', ')
        const r = await choose(
          'Unsaved changes',
          `${names} ${dirty.length === 1 ? 'has' : 'have'} changes that are not saved. Close anyway and discard them?`,
          [{ label: 'Discard and close', value: 'discard', style: 'danger' }]
        )
        if (r !== 'discard') return false
      }
      for (const id of tabIds) {
        await closeTabState(id)
        useStore.getState().removeTab(id)
      }
      return true
    },

    sessionsLost() {
      for (const t of Object.values(get().tabs)) {
        t.source?.source?.parts.forEach((_, i) => disposeModel(modelId(t.id, i)))
      }
      set({ tabs: {} })
    }
  }
  return api
})

export { modelId }

registerObjectHooks({
  requestClose: (ids) => useObjects.getState().requestClose(ids),
  sessionsLost: () => useObjects.getState().sessionsLost()
})
