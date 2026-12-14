import { create } from 'zustand'
import {
  ENGINES,
  type BindValue,
  type Cell,
  type ExecError,
  type ExplainResult,
  type QueryColumn,
  type StatementResult
} from '@meridian/core'
import type { FetchOutcome } from '@meridian/ipc-contract'
import { findBinds, splitStatements, statementAt, type BindVariable, type Statement } from '@meridian/sql-tools'
import { call, message } from '../api'
import { registerEditorHooks, useStore } from '../store'
import { createModel, disposeModel, editorFor, getModel, monaco } from './monaco'

/** Rows fetched per page, and per round trip when fetching everything. */
export const PAGE_SIZE = 500
const FETCH_ALL_PAGE = 5000

export interface ResultSet {
  id: string
  title: string
  /** The statement that produced it (used to name the table for "Copy as INSERT"). */
  sql: string
  columns: QueryColumn[]
  /** Appended in place as pages arrive; `version` changes on every append. */
  rows: Cell[][]
  version: number
  /** Set while more rows can be fetched. */
  cursorId?: string
  /** The rows were cut short because a later statement or a commit closed the cursor. */
  truncated?: boolean
  fetching: boolean
  elapsedMs: number
}

export interface LogEntry {
  id: number
  time: number
  kind: 'ok' | 'error' | 'info' | 'output'
  text: string
  sql?: string
}

export interface PlanState {
  status: 'running' | 'ready' | 'error'
  sql: string
  analyzed: boolean
  result?: ExplainResult
  error?: string
  elapsedMs?: number
}

export type BindInput = { type: 'text' | 'number' | 'null'; value: string }

export interface EditorTab {
  id: string
  connectionId: string
  title: string
  filePath?: string
  dirty: boolean
  session: { status: 'none' | 'opening' | 'ready' | 'error'; sessionId?: string; error?: string }
  autoCommit: boolean
  txOpen: boolean
  running: boolean
  stopRequested: boolean
  results: ResultSet[]
  log: LogEntry[]
  /** The last execution plan. */
  plan: PlanState | null
  /** A result id, "messages" or "plan". */
  activeResult: string
  side: 'none' | 'history' | 'snippets'
}

interface EditorsState {
  editors: Record<string, EditorTab>
  /** Last values entered for bind variables, per connection. */
  bindMemory: Record<string, Record<string, BindInput>>

  newEditor(connectionId: string, opts?: { text?: string; filePath?: string; title?: string }): string
  openFile(connectionId: string): Promise<void>
  save(tabId: string, saveAs?: boolean): Promise<boolean>
  run(tabId: string, mode: 'statement' | 'script'): Promise<void>
  /** Shows the plan of the statement at the cursor (or the selection); `analyze` runs it to measure it. */
  explain(tabId: string, analyze: boolean): Promise<void>
  cancel(tabId: string): Promise<void>
  fetchMore(tabId: string, resultId: string, all?: boolean): Promise<void>
  commit(tabId: string): Promise<void>
  rollback(tabId: string): Promise<void>
  setAutoCommit(tabId: string, on: boolean): Promise<void>
  setActiveResult(tabId: string, id: string): void
  setSide(tabId: string, side: EditorTab['side']): void
  markDirty(tabId: string): void
  clearLog(tabId: string): void
  /** Asks about uncommitted work and unsaved text, then closes the editors. False if the user cancelled. */
  requestClose(tabIds: string[]): Promise<boolean>
  /** The DB worker restarted: every editor session is gone. */
  sessionsLost(reason: string): void
}

let untitled = 0
let logSeq = 0
let resultSeq = 0
const opening = new Map<string, Promise<string | null>>()

/** Bind values are matched by name; Oracle and SQL Server names are case-insensitive. */
const bindKey = (b: BindVariable | BindValue, caseless: boolean): string => (caseless ? b.name.toLowerCase() : b.name)

const firstLine = (sql: string): string => {
  const line = sql.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

const plural = (n: number, word: string): string => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

function ms(elapsed: number): string {
  return elapsed < 1000 ? `${Math.round(elapsed)} ms` : `${(elapsed / 1000).toFixed(2)} s`
}

/** Shows a choice dialog and resolves with the chosen value, or null when dismissed. */
export function choose(
  title: string,
  text: string,
  choices: { label: string; value: string; style?: 'primary' | 'danger' }[]
): Promise<string | null> {
  return new Promise((resolve) => {
    useStore.getState().openDialog({ kind: 'choice', title, message: text, choices, resolve })
  })
}

function askBinds(
  binds: BindVariable[],
  initial: Record<string, BindInput>
): Promise<Record<string, BindInput> | null> {
  return new Promise((resolve) => useStore.getState().openDialog({ kind: 'binds', binds, initial, resolve }))
}

export const useEditors = create<EditorsState>()((set, get) => {
  const patch = (tabId: string, p: Partial<EditorTab> | ((e: EditorTab) => Partial<EditorTab>)): void =>
    set((s) => {
      const e = s.editors[tabId]
      if (!e) return s
      return { editors: { ...s.editors, [tabId]: { ...e, ...(typeof p === 'function' ? p(e) : p) } } }
    })

  const log = (tabId: string, kind: LogEntry['kind'], text: string, sql?: string): void =>
    patch(tabId, (e) => ({ log: [...e.log, { id: ++logSeq, time: Date.now(), kind, text, sql }].slice(-2000) }))

  const connectionOf = (tabId: string) => {
    const e = get().editors[tabId]
    return e ? useStore.getState().connections.find((c) => c.id === e.connectionId) : undefined
  }

  /** Earlier results keep their rows but can no longer fetch more once their cursor is closed. */
  const closeCursors = (tabId: string): void =>
    patch(tabId, (e) => ({
      results: e.results.map((r) => (r.cursorId ? { ...r, cursorId: undefined, truncated: true } : r))
    }))

  const applyStatus = (tabId: string, messages: string[], txOpen: boolean): void => {
    for (const m of messages) log(tabId, 'output', m)
    patch(tabId, { txOpen })
  }

  /** Adds a statement's results; returns a one-line summary for the log. */
  const addResults = (tabId: string, sql: string, results: StatementResult[], elapsedMs: number): string => {
    const parts: string[] = []
    const added: ResultSet[] = []
    for (const r of results) {
      if (r.columns) {
        const rows = r.page?.rows ?? []
        const rs: ResultSet = {
          id: `r${++resultSeq}`,
          title: `Result ${(get().editors[tabId]?.results.length ?? 0) + added.length + 1}`,
          sql,
          columns: r.columns,
          rows,
          version: 0,
          cursorId: r.cursorId,
          fetching: false,
          elapsedMs
        }
        added.push(rs)
        parts.push(`${plural(rows.length, 'row')} fetched${r.cursorId ? ' (more available)' : ''}`)
      } else if (r.rowsAffected !== undefined) {
        parts.push(`${plural(r.rowsAffected, 'row')} affected`)
      }
    }
    if (added.length) {
      patch(tabId, (e) => ({
        results: [...e.results, ...added],
        // Show the first new result unless the user is already looking at one.
        activeResult:
          e.activeResult === 'messages' || !e.results.length ? (added[0]?.id ?? e.activeResult) : e.activeResult
      }))
    }
    return parts.length ? parts.join(', ') : 'Statement executed'
  }

  /** Marks the error in the editor, at the position the server reported when there is one. */
  const markError = (tabId: string, st: Statement, err: ExecError): void => {
    const model = getModel(tabId)
    if (!model) return
    const sourceMatches = model.getValue().slice(st.start, st.end) === st.text
    let start = st.start
    let end = Math.min(st.end, st.start + (st.text.indexOf('\n') >= 0 ? st.text.indexOf('\n') : st.text.length))
    if (sourceMatches && err.offset !== undefined && err.offset < st.text.length) {
      start = st.start + err.offset
      const word = /^[\w$#."]+/.exec(st.text.slice(err.offset))
      end = start + Math.max(1, word?.[0].length ?? 1)
    } else if (sourceMatches && err.line !== undefined) {
      const lines = st.text.split('\n')
      const before = lines.slice(0, err.line - 1).reduce((a, l) => a + l.length + 1, 0)
      if (err.line <= lines.length) {
        start = st.start + before
        end = start + (lines[err.line - 1]?.length ?? 1)
      }
    }
    const a = model.getPositionAt(start)
    const b = model.getPositionAt(Math.max(end, start + 1))
    monaco.editor.setModelMarkers(model, 'meridian', [
      {
        severity: monaco.MarkerSeverity.Error,
        message: err.message,
        startLineNumber: a.lineNumber,
        startColumn: a.column,
        endLineNumber: b.lineNumber,
        endColumn: b.column
      }
    ])
    const ed = editorFor(tabId)
    ed?.revealPositionInCenterIfOutsideViewport(a)
    ed?.setPosition(a)
  }

  async function ensureSession(tabId: string): Promise<string | null> {
    const e = get().editors[tabId]
    if (!e) return null
    if (e.session.status === 'ready' && e.session.sessionId) return e.session.sessionId
    const pending = opening.get(tabId)
    if (pending) return pending
    const p = (async () => {
      patch(tabId, { session: { status: 'opening' } })
      try {
        const info = await call('session:open', e.connectionId, undefined, { editor: true })
        if (!get().editors[tabId]) {
          await call('session:close', info.sessionId).catch(() => undefined)
          return null
        }
        if (!get().editors[tabId]?.autoCommit) await call('tx:autocommit', info.sessionId, false)
        patch(tabId, { session: { status: 'ready', sessionId: info.sessionId }, txOpen: false })
        return info.sessionId
      } catch (err) {
        patch(tabId, { session: { status: 'error', error: message(err) } })
        log(tabId, 'error', `Could not connect: ${message(err)}`)
        return null
      } finally {
        opening.delete(tabId)
      }
    })()
    opening.set(tabId, p)
    return p
  }

  /** Called when a call fails because the worker no longer knows the session. */
  const sessionGone = (tabId: string, err: unknown): boolean => {
    const code = (err as { code?: string }).code
    const gone = code === 'E_NO_SESSION' || /connection is closed/i.test(message(err))
    if (gone) patch(tabId, { session: { status: 'none' }, txOpen: false })
    return gone
  }

  async function closeEditor(tabId: string): Promise<void> {
    const e = get().editors[tabId]
    if (!e) return
    if (e.session.sessionId) await call('session:close', e.session.sessionId).catch(() => undefined)
    disposeModel(tabId)
    set((s) => {
      const editors = { ...s.editors }
      delete editors[tabId]
      return { editors }
    })
    useStore.getState().removeTab(tabId)
  }

  /**
   * The statements to run (selection, statement at the cursor, or the whole script) and their bind
   * values, asking for the values when there are binds. Null when there is nothing to do.
   */
  async function prepare(tabId: string, mode: 'statement' | 'script') {
    const e = get().editors[tabId]
    const c = connectionOf(tabId)
    const model = getModel(tabId)
    const ed = editorFor(tabId)
    if (!e || !c || !model || e.running) return null
    const text = model.getValue()

    let statements: Statement[]
    const sel = ed?.getSelection()
    if (sel && !sel.isEmpty()) {
      statements = splitStatements(text, c.engine, {
        start: model.getOffsetAt(sel.getStartPosition()),
        end: model.getOffsetAt(sel.getEndPosition())
      })
    } else if (mode === 'statement') {
      const pos = ed?.getPosition()
      const s = pos ? statementAt(text, model.getOffsetAt(pos), c.engine) : undefined
      statements = s ? [s] : []
    } else statements = splitStatements(text, c.engine)

    if (!statements.length) {
      useStore
        .getState()
        .notify('info', mode === 'statement' ? 'Place the cursor in a statement to run it.' : 'The editor is empty.')
      return null
    }

    // Bind variables: ask once for every distinct name in the statements to run.
    const caseless = c.engine === 'oracle' || c.engine === 'mssql'
    const needed = new Map<string, BindVariable>()
    const perStatement = statements.map((s) => (s.skipped ? [] : findBinds(s.text, c.engine)))
    for (const b of perStatement.flat()) if (!needed.has(bindKey(b, caseless))) needed.set(bindKey(b, caseless), b)
    // `inputs` and the remembered values are keyed by bindKey; the dialog works with placeholder names.
    const inputs: Record<string, BindInput> = {}
    if (needed.size) {
      const memory = get().bindMemory[c.id] ?? {}
      const initial = Object.fromEntries(
        [...needed].filter(([k]) => memory[k]).map(([k, b]) => [b.name, memory[k] as BindInput])
      )
      const answer = await askBinds([...needed.values()], initial)
      if (!answer) return null
      for (const [k, b] of needed) inputs[k] = answer[b.name] ?? { type: 'null', value: '' }
      set((s) => ({ bindMemory: { ...s.bindMemory, [c.id]: { ...s.bindMemory[c.id], ...inputs } } }))
    }
    const bindValues = (binds: BindVariable[]): BindValue[] =>
      binds.map((b) => {
        const input = inputs[bindKey(b, caseless)] ?? { type: 'null', value: '' }
        const value = input.type === 'null' ? null : input.type === 'number' ? Number(input.value) : input.value
        return { name: b.name, value }
      })

    return { c, model, ed, statements, perStatement, bindValues }
  }

  return {
    editors: {},
    bindMemory: {},

    newEditor(connectionId, opts = {}) {
      const c = useStore.getState().connections.find((x) => x.id === connectionId)
      if (!c) throw new Error('Unknown connection')
      const id = `sql-${Date.now().toString(36)}-${(++untitled).toString(36)}`
      createModel(id, opts.text ?? '', c.engine)
      const tab: EditorTab = {
        id,
        connectionId,
        title: opts.title ?? `SQL ${untitled}`,
        filePath: opts.filePath,
        dirty: false,
        session: { status: 'none' },
        autoCommit: true,
        txOpen: false,
        running: false,
        stopRequested: false,
        results: [],
        log: [],
        activeResult: 'messages',
        plan: null,
        side: 'none'
      }
      set((s) => ({ editors: { ...s.editors, [id]: tab } }))
      useStore.getState().addTab({ id, kind: 'sql', connectionId })
      void ensureSession(id)
      return id
    },

    async openFile(connectionId) {
      try {
        const f = await call('file:open')
        if (!f) return
        const name = f.path.split(/[\\/]/).pop() ?? f.path
        get().newEditor(connectionId, { text: f.content, filePath: f.path, title: name })
      } catch (e) {
        useStore.getState().notify('error', message(e))
      }
    },

    async save(tabId, saveAs = false) {
      const e = get().editors[tabId]
      const model = getModel(tabId)
      if (!e || !model) return false
      try {
        const suggested = e.filePath ? undefined : `${e.title.replace(/[^\w.-]+/g, '_')}.sql`
        const path = await call('file:save', saveAs ? null : (e.filePath ?? null), model.getValue(), suggested)
        if (!path) return false
        patch(tabId, { filePath: path, title: path.split(/[\\/]/).pop() ?? path, dirty: false })
        return true
      } catch (err) {
        useStore.getState().notify('error', message(err))
        return false
      }
    },

    async run(tabId, mode) {
      const p = await prepare(tabId, mode)
      if (!p) return
      const { model, ed, statements, perStatement, bindValues } = p

      monaco.editor.setModelMarkers(model, 'meridian', [])
      patch(tabId, { running: true, stopRequested: false, results: [], activeResult: 'messages' })
      const sessionId = await ensureSession(tabId)
      if (!sessionId) {
        patch(tabId, { running: false })
        return
      }

      const decorations = ed?.createDecorationsCollection()
      const scriptStart = performance.now()
      let executed = 0
      try {
        for (const [i, st] of statements.entries()) {
          if (get().editors[tabId]?.stopRequested) {
            log(tabId, 'info', 'Script stopped.')
            break
          }
          if (st.skipped) {
            log(tabId, 'info', `Skipped ${st.skipped}: ${firstLine(st.text)}`)
            continue
          }
          closeCursors(tabId)
          const a = model.getPositionAt(st.start)
          const b = model.getPositionAt(st.end)
          decorations?.set([
            {
              range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column),
              options: { className: 'running-statement', isWholeLine: false }
            }
          ])
          let outcome
          try {
            outcome = await call('exec:run', sessionId, st.text, bindValues(perStatement[i] ?? []), PAGE_SIZE)
          } catch (err) {
            sessionGone(tabId, err)
            log(tabId, 'error', message(err), st.text)
            break
          }
          applyStatus(tabId, outcome.messages, outcome.transactionOpen)
          executed++
          if (!outcome.ok) {
            log(tabId, 'error', outcome.error.message, st.text)
            markError(tabId, st, outcome.error)
            patch(tabId, { activeResult: 'messages' })
            break
          }
          const summary = addResults(tabId, st.text, outcome.results, outcome.elapsedMs)
          log(tabId, 'ok', `${summary} · ${ms(outcome.elapsedMs)}`, st.text)
        }
        if (statements.length > 1) {
          log(tabId, 'info', `Ran ${plural(executed, 'statement')} in ${ms(performance.now() - scriptStart)}.`)
        }
      } finally {
        decorations?.clear()
        patch(tabId, { running: false, stopRequested: false })
      }
    },

    async explain(tabId, analyze) {
      const c = connectionOf(tabId)
      if (!c) return
      if (analyze && !ENGINES[c.engine].explainAnalyze) {
        useStore.getState().notify('info', `${ENGINES[c.engine].label} shows the estimated plan only.`)
        return
      }
      const p = await prepare(tabId, 'statement')
      if (!p) return
      const index = p.statements.findIndex((x) => !x.skipped)
      const st = p.statements[index]
      if (!st) return
      const isQuery = /^\s*(\(\s*)*(SELECT|WITH|VALUES|TABLE)\b/i.test(st.text)
      if (analyze && (!isQuery || c.environment === 'prod')) {
        const answer = await choose(
          'Explain Analyze',
          `Explain Analyze runs the statement to measure it${isQuery ? '' : ', then rolls back what it changed'}.` +
            (c.environment === 'prod' ? ` ${c.name} is a PRODUCTION connection.` : '') +
            ' Run it?',
          [{ label: 'Run and measure', value: 'yes', style: c.environment === 'prod' ? 'danger' : 'primary' }]
        )
        if (answer !== 'yes') return
      }
      monaco.editor.setModelMarkers(p.model, 'meridian', [])
      patch(tabId, {
        running: true,
        plan: { status: 'running', sql: st.text, analyzed: analyze },
        activeResult: 'plan'
      })
      try {
        const sessionId = await ensureSession(tabId)
        if (!sessionId) {
          patch(tabId, { plan: null, activeResult: 'messages' })
          return
        }
        let r
        try {
          r = await call('exec:explain', sessionId, st.text, p.bindValues(p.perStatement[index] ?? []), analyze)
        } catch (err) {
          sessionGone(tabId, err)
          throw err
        }
        if (!r.ok) {
          log(tabId, 'error', r.error.message, st.text)
          markError(tabId, st, r.error)
          patch(tabId, { plan: { status: 'error', sql: st.text, analyzed: analyze, error: r.error.message } })
          return
        }
        patch(tabId, {
          plan: { status: 'ready', sql: st.text, analyzed: analyze, result: r.result, elapsedMs: r.elapsedMs }
        })
        log(tabId, 'info', `${analyze ? 'Analyzed' : 'Explained'} in ${ms(r.elapsedMs)}.`, st.text)
      } catch (err) {
        log(tabId, 'error', message(err), st.text)
        patch(tabId, { plan: { status: 'error', sql: st.text, analyzed: analyze, error: message(err) } })
      } finally {
        patch(tabId, { running: false })
      }
    },

    async cancel(tabId) {
      const e = get().editors[tabId]
      if (!e) return
      patch(tabId, { stopRequested: true })
      if (!e.session.sessionId) return
      log(tabId, 'info', 'Cancel requested.')
      try {
        await call('exec:cancel', e.session.sessionId)
      } catch (err) {
        log(tabId, 'error', `Could not cancel: ${message(err)}`)
      }
    },

    async fetchMore(tabId, resultId, all = false) {
      const e = get().editors[tabId]
      const rs = e?.results.find((r) => r.id === resultId)
      const sessionId = e?.session.sessionId
      if (!e || !rs?.cursorId || rs.fetching || e.running || !sessionId) return
      const setRs = (p: Partial<ResultSet>): void =>
        patch(tabId, (x) => ({ results: x.results.map((r) => (r.id === resultId ? { ...r, ...p } : r)) }))
      setRs({ fetching: true })
      patch(tabId, { stopRequested: false })
      let cursorId: string | undefined = rs.cursorId
      try {
        while (cursorId) {
          const out: FetchOutcome = await call('exec:fetch', sessionId, cursorId, all ? FETCH_ALL_PAGE : PAGE_SIZE)
          applyStatus(tabId, out.messages, out.transactionOpen)
          if (!out.ok) {
            log(tabId, 'error', out.error.message)
            cursorId = undefined
            setRs({ cursorId, truncated: true })
            break
          }
          for (const row of out.rows) rs.rows.push(row)
          cursorId = out.done ? undefined : cursorId
          setRs({ cursorId, version: (get().editors[tabId]?.results.find((r) => r.id === resultId)?.version ?? 0) + 1 })
          if (out.following.length) {
            const summary = addResults(tabId, rs.sql, out.following, 0)
            log(tabId, 'ok', `Further results: ${summary}`)
          }
          if (!all || get().editors[tabId]?.stopRequested) break
        }
      } catch (err) {
        sessionGone(tabId, err)
        log(tabId, 'error', message(err))
        setRs({ cursorId: undefined, truncated: true })
      } finally {
        setRs({ fetching: false })
        patch(tabId, { stopRequested: false })
      }
    },

    async commit(tabId) {
      const sid = get().editors[tabId]?.session.sessionId
      if (!sid) return
      try {
        const open = await call('tx:commit', sid)
        closeCursors(tabId)
        patch(tabId, { txOpen: open })
        log(tabId, 'ok', 'Committed.')
      } catch (err) {
        sessionGone(tabId, err)
        log(tabId, 'error', `Commit failed: ${message(err)}`)
      }
    },

    async rollback(tabId) {
      const sid = get().editors[tabId]?.session.sessionId
      if (!sid) return
      try {
        const open = await call('tx:rollback', sid)
        closeCursors(tabId)
        patch(tabId, { txOpen: open })
        log(tabId, 'ok', 'Rolled back.')
      } catch (err) {
        sessionGone(tabId, err)
        log(tabId, 'error', `Rollback failed: ${message(err)}`)
      }
    },

    async setAutoCommit(tabId, on) {
      const e = get().editors[tabId]
      if (!e || e.autoCommit === on) return
      if (on && e.txOpen) {
        const choice = await choose(
          'Uncommitted transaction',
          'This editor has uncommitted changes. Commit or roll them back before turning auto-commit on.',
          [
            { label: 'Rollback', value: 'rollback', style: 'danger' },
            { label: 'Commit', value: 'commit', style: 'primary' }
          ]
        )
        if (!choice) return
        if (choice === 'commit') await get().commit(tabId)
        else await get().rollback(tabId)
        if (get().editors[tabId]?.txOpen) return
      }
      const sid = get().editors[tabId]?.session.sessionId
      if (sid) {
        try {
          const open = await call('tx:autocommit', sid, on)
          closeCursors(tabId)
          patch(tabId, { txOpen: open })
        } catch (err) {
          sessionGone(tabId, err)
          log(tabId, 'error', message(err))
          return
        }
      }
      patch(tabId, { autoCommit: on })
      log(tabId, 'info', on ? 'Auto-commit on.' : 'Auto-commit off: changes stay uncommitted until you commit.')
    },

    setActiveResult: (tabId, id) => patch(tabId, { activeResult: id }),
    setSide: (tabId, side) => patch(tabId, { side }),
    markDirty: (tabId) => {
      if (!get().editors[tabId]?.dirty) patch(tabId, { dirty: true })
    },
    clearLog: (tabId) => patch(tabId, { log: [] }),

    async requestClose(tabIds) {
      const eds = tabIds.map((id) => get().editors[id]).filter((e): e is EditorTab => Boolean(e))
      const withTx = eds.filter((e) => e.txOpen && e.session.sessionId)
      const unsaved = eds.filter((e) => e.dirty && (getModel(e.id)?.getValue().trim() ?? '') !== '')
      if (withTx.length || unsaved.length) {
        const lines: string[] = []
        if (withTx.length) lines.push(`Uncommitted transaction in ${withTx.map((e) => e.title).join(', ')}.`)
        if (unsaved.length) lines.push(`Unsaved changes in ${unsaved.map((e) => e.title).join(', ')}.`)
        const choices: { label: string; value: string; style?: 'primary' | 'danger' }[] = withTx.length
          ? [
              { label: 'Rollback and close', value: 'rollback', style: 'danger' },
              { label: 'Commit and close', value: 'commit', style: 'primary' }
            ]
          : [{ label: 'Close without saving', value: 'discard', style: 'danger' }]
        const choice = await choose(
          eds.length > 1 ? 'Close editors' : `Close ${eds[0]?.title}`,
          lines.join(' '),
          choices
        )
        if (!choice) return false
        // Closing a session rolls back what it has not committed, on every engine, so "rollback" never
        // has to succeed for the editor to close. A failed commit is the one case worth asking about.
        if (choice === 'commit') {
          const failed: string[] = []
          for (const e of withTx) {
            await get().commit(e.id)
            if (get().editors[e.id]?.txOpen) failed.push(e.title)
          }
          if (failed.length) {
            const again = await choose(
              'Commit failed',
              `Could not commit in ${failed.join(', ')} (see Messages). Closing now rolls those changes back.`,
              [{ label: 'Close and roll back', value: 'close', style: 'danger' }]
            )
            if (!again) return false
          }
        } else {
          for (const e of withTx)
            await get()
              .rollback(e.id)
              .catch(() => undefined)
        }
      }
      for (const e of eds) {
        if (e.running) await get().cancel(e.id)
        await closeEditor(e.id)
      }
      return true
    },

    sessionsLost(reason) {
      for (const id of Object.keys(get().editors)) {
        patch(id, (e) => ({
          session: { status: 'none' },
          txOpen: false,
          running: false,
          results: e.results.map((r) => (r.cursorId ? { ...r, cursorId: undefined, truncated: true } : r))
        }))
        log(id, 'error', `${reason} Uncommitted work was rolled back by the server; the next run reconnects.`)
      }
    }
  }
})

registerEditorHooks({
  newEditor: (connectionId) => void useEditors.getState().newEditor(connectionId),
  requestClose: (tabIds) => useEditors.getState().requestClose(tabIds),
  sessionsLost: (reason) => useEditors.getState().sessionsLost(reason)
})
