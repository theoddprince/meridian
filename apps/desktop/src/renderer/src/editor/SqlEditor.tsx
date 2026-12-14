import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CircleCheck,
  CircleX,
  History,
  Info,
  LoaderCircle,
  Play,
  PlayCircle,
  Save,
  ScrollText,
  Square,
  Trash2,
  Undo2,
  WandSparkles,
  Check,
  Puzzle,
  Network,
  Gauge,
  Download
} from 'lucide-react'
import { ENGINES, ENVIRONMENTS } from '@meridian/core'
import { useStore } from '../store'
import { EngineBadge } from '../components/icons'
import { useEditors, type LogEntry } from './editors'
import { editorFor, getModel, monaco, registerEditor, saveViewState, viewState } from './monaco'
import { PlanView } from './PlanView'
import { ResultGrid } from './ResultGrid'
import { SidePanel } from './SidePanel'

const isMac = navigator.userAgent.includes('Mac')
const MOD = isMac ? '⌘' : 'Ctrl+'

export function SqlEditor({ tabId }: { tabId: string }): React.JSX.Element | null {
  const ed = useEditors((s) => s.editors[tabId])
  const connection = useStore((s) => s.connections.find((c) => c.id === ed?.connectionId))
  const actions = useEditors.getState()
  const hostRef = useRef<HTMLDivElement>(null)
  const [editorHeight, setEditorHeight] = useState(45)
  const bodyRef = useRef<HTMLDivElement>(null)

  // Monaco editor bound to this tab's model; view state (cursor, scroll) survives tab switches.
  useEffect(() => {
    const model = getModel(tabId)
    if (!hostRef.current || !model) return
    const editor = monaco.editor.create(hostRef.current, {
      model,
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: getComputedStyle(document.body).getPropertyValue('--mono') || 'monospace',
      fontSize: 13,
      lineNumbersMinChars: 3,
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      tabSize: 2,
      wordBasedSuggestions: 'off',
      quickSuggestions: { other: true, comments: false, strings: false },
      suggest: { showWords: false },
      fixedOverflowWidgets: true
    })
    const vs = viewState(tabId)
    if (vs) editor.restoreViewState(vs)
    registerEditor(tabId, editor)
    const run = (mode: 'statement' | 'script') => () => void useEditors.getState().run(tabId, mode)
    editor.addAction({
      id: 'meridian.runStatement',
      label: 'Run Statement',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 0,
      run: run('statement')
    })
    editor.addAction({
      id: 'meridian.runScript',
      label: 'Run Script',
      keybindings: [monaco.KeyCode.F5, monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1,
      run: run('script')
    })
    editor.addAction({
      id: 'meridian.explain',
      label: 'Explain Plan',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyE],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 2,
      run: () => void useEditors.getState().explain(tabId, false)
    })
    editor.addAction({
      id: 'meridian.explainAnalyze',
      label: 'Explain Analyze',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyE],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 3,
      run: () => void useEditors.getState().explain(tabId, true)
    })
    const changes = model.onDidChangeContent(() => {
      useEditors.getState().markDirty(tabId)
      // An error marker refers to the text as it was run; editing makes it stale.
      if (monaco.editor.getModelMarkers({ resource: model.uri, owner: 'meridian' }).length) {
        monaco.editor.setModelMarkers(model, 'meridian', [])
      }
    })
    editor.focus()
    return () => {
      changes.dispose()
      saveViewState(tabId, editor.saveViewState())
      registerEditor(tabId, null)
      editor.dispose()
    }
  }, [tabId])

  const startSplit = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const body = bodyRef.current
    if (!body) return
    const rect = body.getBoundingClientRect()
    const move = (ev: MouseEvent): void =>
      setEditorHeight(Math.min(85, Math.max(15, ((ev.clientY - rect.top) / rect.height) * 100)))
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }, [])

  if (!ed || !connection) return null
  const env = ENVIRONMENTS[connection.environment]
  const busy = ed.running || ed.results.some((r) => r.fetching)
  const ready = ed.session.status === 'ready'
  const activeResult = ed.results.find((r) => r.id === ed.activeResult)
  const errors = ed.log.filter((l) => l.kind === 'error').length

  return (
    <div className={`sql-editor ${ed.side !== 'none' ? 'with-side' : ''}`} data-tab={tabId}>
      <div className="editor-toolbar" role="toolbar" aria-label="SQL editor">
        <span className="conn-chip" title={`${connection.name} (${env.label})`}>
          <span className="env-dot" style={{ background: env.color }} />
          <EngineBadge engine={connection.engine} />
          {connection.name}
          {ed.session.status === 'opening' && <LoaderCircle size={12} className="spin muted" />}
          {ed.session.status === 'error' && (
            <span className="row-error" title={ed.session.error}>
              <CircleX size={12} />
            </span>
          )}
        </span>
        <span className="toolbar-sep" />
        <button
          className="run-button"
          disabled={busy}
          onClick={() => void actions.run(tabId, 'statement')}
          title={`Run the statement at the cursor, or the selection (${MOD}Enter)`}
        >
          <Play size={13} /> Run
        </button>
        <button disabled={busy} onClick={() => void actions.run(tabId, 'script')} title="Run the whole script (F5)">
          <PlayCircle size={13} /> Run Script
        </button>
        <button disabled={!busy} onClick={() => void actions.cancel(tabId)} title="Cancel the running statement">
          <Square size={12} /> Cancel
        </button>
        <button
          disabled={busy}
          onClick={() => void actions.explain(tabId, false)}
          title={`Show the estimated plan of the statement at the cursor (${MOD}E)`}
        >
          <Network size={13} /> Explain
        </button>
        {ENGINES[connection.engine].explainAnalyze && (
          <button
            disabled={busy}
            onClick={() => void actions.explain(tabId, true)}
            title={`Run the statement and show the actual plan; changes are rolled back (${MOD}Shift+E)`}
          >
            <Gauge size={13} /> Analyze
          </button>
        )}
        <span className="toolbar-sep" />
        <label className="toggle" title="Commit every statement automatically">
          <input
            type="checkbox"
            checked={ed.autoCommit}
            disabled={busy}
            onChange={(e) => void actions.setAutoCommit(tabId, e.target.checked)}
          />
          Auto-commit
        </label>
        <button disabled={!ready || busy || !ed.txOpen} onClick={() => void actions.commit(tabId)} title="Commit">
          <Check size={13} /> Commit
        </button>
        <button disabled={!ready || busy || !ed.txOpen} onClick={() => void actions.rollback(tabId)} title="Rollback">
          <Undo2 size={13} /> Rollback
        </button>
        {ed.txOpen && (
          <span className="tx-badge" role="status" title="This session has uncommitted changes">
            Transaction open
          </span>
        )}
        <span className="toolbar-sep" />
        <button
          className="icon-button"
          title="Format SQL (Shift+Alt+F)"
          aria-label="Format SQL"
          onClick={() => {
            const editor = editorFor(tabId)
            editor?.focus()
            const sel = editor?.getSelection()
            void editor
              ?.getAction(sel && !sel.isEmpty() ? 'editor.action.formatSelection' : 'editor.action.formatDocument')
              ?.run()
          }}
        >
          <WandSparkles size={14} />
        </button>
        <button
          className="icon-button"
          title={`Save (${MOD}S)`}
          aria-label="Save"
          onClick={() => void actions.save(tabId)}
        >
          <Save size={14} />
        </button>
        <span className="spacer" />
        <button
          className="icon-button"
          aria-pressed={ed.side === 'history'}
          title="Query history"
          aria-label="Query history"
          onClick={() => actions.setSide(tabId, ed.side === 'history' ? 'none' : 'history')}
        >
          <History size={14} />
        </button>
        <button
          className="icon-button"
          aria-pressed={ed.side === 'snippets'}
          title="Snippets"
          aria-label="Snippets"
          onClick={() => actions.setSide(tabId, ed.side === 'snippets' ? 'none' : 'snippets')}
        >
          <Puzzle size={14} />
        </button>
      </div>

      <div className="editor-body" ref={bodyRef}>
        <div className="editor-main">
          <div className="monaco-host" ref={hostRef} style={{ height: `${editorHeight}%` }} />
          <div className="hsplit" onMouseDown={startSplit} role="separator" aria-orientation="horizontal" />
          <div className="results-panel">
            <div className="result-tabs" role="tablist">
              {ed.results.map((r) => (
                <button
                  key={r.id}
                  role="tab"
                  aria-selected={r.id === ed.activeResult}
                  className={`result-tab ${r.id === ed.activeResult ? 'active' : ''}`}
                  onClick={() => actions.setActiveResult(tabId, r.id)}
                >
                  {r.title}
                  <span className="suffix">
                    {r.rows.length.toLocaleString()}
                    {r.cursorId ? '+' : ''}
                  </span>
                </button>
              ))}
              {ed.plan && (
                <button
                  role="tab"
                  aria-selected={ed.activeResult === 'plan'}
                  className={`result-tab ${ed.activeResult === 'plan' ? 'active' : ''}`}
                  onClick={() => actions.setActiveResult(tabId, 'plan')}
                >
                  <Network size={12} /> Plan
                </button>
              )}
              <button
                role="tab"
                aria-selected={ed.activeResult === 'messages'}
                className={`result-tab ${ed.activeResult === 'messages' ? 'active' : ''}`}
                onClick={() => actions.setActiveResult(tabId, 'messages')}
              >
                <ScrollText size={12} /> Messages
                {errors > 0 && <span className="badge err">{errors}</span>}
              </button>
              <span className="spacer" />
              {ed.running && (
                <span className="muted small running-label">
                  <LoaderCircle size={12} className="spin" /> Running…
                </span>
              )}
            </div>
            {activeResult ? (
              <ResultGrid
                key={activeResult.id}
                result={activeResult}
                engine={connection.engine}
                onFetchMore={() => void useEditors.getState().fetchMore(tabId, activeResult.id)}
                onFetchAll={() => void useEditors.getState().fetchMore(tabId, activeResult.id, true)}
                toolbarExtra={
                  <button
                    title="Export every row of this result to a file"
                    onClick={() =>
                      useStore.getState().openDialog({
                        kind: 'export',
                        connectionId: connection.id,
                        source: { kind: 'query', sql: activeResult.sql, title: activeResult.title }
                      })
                    }
                  >
                    <Download size={13} /> Export…
                  </button>
                }
              />
            ) : ed.activeResult === 'plan' && ed.plan ? (
              <PlanView key={`${ed.plan.sql}${ed.plan.status}`} plan={ed.plan} />
            ) : (
              <Messages log={ed.log} onClear={() => actions.clearLog(tabId)} />
            )}
          </div>
        </div>
        {ed.side !== 'none' && (
          <SidePanel tabId={tabId} connectionId={connection.id} engine={connection.engine} side={ed.side} />
        )}
      </div>
    </div>
  )
}

function Messages({ log, onClear }: { log: LogEntry[]; onClear: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, [log.length])
  return (
    <div className="messages">
      <div className="messages-scroll" ref={ref} role="log" aria-label="Messages">
        {log.length === 0 && (
          <p className="muted messages-empty">
            Run a statement with {MOD}Enter, or the whole script with F5. Results and server output appear here.
          </p>
        )}
        {log.map((l) => (
          <div key={l.id} className={`log-entry ${l.kind}`}>
            <span className="log-time">{new Date(l.time).toLocaleTimeString()}</span>
            <span className="log-icon">
              {l.kind === 'ok' && <CircleCheck size={13} />}
              {l.kind === 'error' && <CircleX size={13} />}
              {l.kind === 'info' && <Info size={13} />}
              {l.kind === 'output' && <ScrollText size={13} />}
            </span>
            <span className="log-body">
              <span className="log-text">{l.text}</span>
              {l.sql && <span className="log-sql">{l.sql.trim().split('\n')[0]}</span>}
            </span>
          </div>
        ))}
      </div>
      {log.length > 0 && (
        <button
          className="icon-button messages-clear"
          title="Clear messages"
          aria-label="Clear messages"
          onClick={onClear}
        >
          <Trash2 size={13} />
        </button>
      )}
    </div>
  )
}
