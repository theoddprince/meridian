import { useCallback, useEffect, useState } from 'react'
import { ClipboardCopy, CornerDownLeft, Plus, Search, Trash2, X } from 'lucide-react'
import type { EngineId } from '@meridian/core'
import type { HistoryEntry, Snippet } from '@meridian/ipc-contract'
import { call, message } from '../api'
import { useStore } from '../store'
import { useEditors } from './editors'
import { builtinSnippets, reloadSnippets } from './language'
import { editorFor } from './monaco'

/** Inserts text at the cursor (replacing the selection), as a snippet when asked. */
function insert(tabId: string, text: string, asSnippet = false): void {
  const ed = editorFor(tabId)
  if (!ed) return
  ed.focus()
  if (asSnippet) {
    const ctl = ed.getContribution('snippetController2') as { insert(t: string): void } | null
    if (ctl) {
      ctl.insert(text)
      return
    }
  }
  const sel = ed.getSelection()
  if (!sel) return
  ed.executeEdits('meridian', [{ range: sel, text, forceMoveMarkers: true }])
}

export function SidePanel({
  tabId,
  connectionId,
  engine,
  side
}: {
  tabId: string
  connectionId: string
  engine: EngineId
  side: 'history' | 'snippets'
}): React.JSX.Element {
  const setSide = useEditors((s) => s.setSide)
  return (
    <aside className="side-panel" aria-label={side === 'history' ? 'Query history' : 'Snippets'}>
      <div className="side-header">
        <span className="panel-title">{side === 'history' ? 'History' : 'Snippets'}</span>
        <span className="spacer" />
        <button className="icon-button" aria-label="Close panel" onClick={() => setSide(tabId, 'none')}>
          <X size={14} />
        </button>
      </div>
      {side === 'history' ? (
        <HistoryList tabId={tabId} connectionId={connectionId} />
      ) : (
        <SnippetList tabId={tabId} engine={engine} />
      )}
    </aside>
  )
}

function HistoryList({ tabId, connectionId }: { tabId: string; connectionId: string }): React.JSX.Element {
  const [search, setSearch] = useState('')
  const [thisConnection, setThisConnection] = useState(true)
  const [items, setItems] = useState<HistoryEntry[]>([])
  const notify = useStore((s) => s.notify)
  const openDialog = useStore((s) => s.openDialog)
  // Reload when a statement finishes in this editor.
  const runCount = useEditors((s) => s.editors[tabId]?.log.length ?? 0)

  const load = useCallback(() => {
    call('history:list', { search, connectionId: thisConnection ? connectionId : undefined, limit: 500 })
      .then(setItems)
      .catch((e: unknown) => notify('error', message(e)))
  }, [search, thisConnection, connectionId, notify])

  useEffect(() => {
    const t = setTimeout(load, 150)
    return () => clearTimeout(t)
  }, [load, runCount])

  return (
    <>
      <div className="side-tools">
        <div className="grid-filter">
          <Search size={12} className="muted" />
          <input
            value={search}
            placeholder="Search history"
            aria-label="Search history"
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <label className="toggle small">
          <input type="checkbox" checked={thisConnection} onChange={(e) => setThisConnection(e.target.checked)} />
          This connection only
        </label>
      </div>
      <div className="side-list">
        {items.length === 0 && <p className="muted small side-empty">No statements yet.</p>}
        {items.map((h) => (
          <div
            key={h.id}
            className={`history-item ${h.error ? 'failed' : ''}`}
            title="Double-click to insert into the editor"
            onDoubleClick={() => insert(tabId, h.sql.trim() + '\n')}
          >
            <pre className="history-sql">{h.sql.trim()}</pre>
            <div className="history-meta">
              <span>{new Date(h.executedAt).toLocaleString()}</span>
              {!thisConnection && <span>{h.connectionName}</span>}
              {h.error ? (
                <span className="error-text" title={h.error}>
                  failed
                </span>
              ) : (
                h.rowCount !== null && <span>{h.rowCount.toLocaleString()} rows</span>
              )}
              <span>
                {h.elapsedMs < 1000 ? `${Math.round(h.elapsedMs)} ms` : `${(h.elapsedMs / 1000).toFixed(1)} s`}
              </span>
              <span className="spacer" />
              <button
                className="icon-button"
                title="Insert into editor"
                aria-label="Insert"
                onClick={() => insert(tabId, h.sql.trim() + '\n')}
              >
                <CornerDownLeft size={12} />
              </button>
              <button
                className="icon-button"
                title="Copy"
                aria-label="Copy"
                onClick={() => void navigator.clipboard.writeText(h.sql)}
              >
                <ClipboardCopy size={12} />
              </button>
              <button
                className="icon-button"
                title="Delete from history"
                aria-label="Delete"
                onClick={() => void call('history:delete', h.id).then(load)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        ))}
      </div>
      {items.length > 0 && (
        <div className="side-footer">
          <button
            onClick={() =>
              openDialog({
                kind: 'confirm',
                title: 'Clear history',
                message: 'Delete every statement in the query history, for all connections?',
                confirmLabel: 'Clear',
                onConfirm: () => void call('history:clear').then(load)
              })
            }
          >
            <Trash2 size={12} /> Clear history
          </button>
        </div>
      )}
    </>
  )
}

function SnippetList({ tabId, engine }: { tabId: string; engine: EngineId }): React.JSX.Element {
  const [mine, setMine] = useState<Snippet[]>([])
  const openDialog = useStore((s) => s.openDialog)
  const reload = useCallback(() => void reloadSnippets().then(setMine), [])
  useEffect(reload, [reload])

  const addFromSelection = (): void => {
    const ed = editorFor(tabId)
    const sel = ed?.getSelection()
    const body = sel && !sel.isEmpty() ? (ed?.getModel()?.getValueInRange(sel) ?? '') : ''
    openDialog({ kind: 'snippet', name: '', body, onSaved: reload })
  }

  const item = (s: { name: string; body: string; description?: string }, user?: Snippet): React.JSX.Element => (
    <div
      key={user ? `u${user.id}` : `b${s.name}`}
      className="snippet-item"
      title="Double-click to insert"
      onDoubleClick={() => insert(tabId, s.body, true)}
    >
      <div className="snippet-head">
        <span className="snippet-name">{s.name}</span>
        <span className="muted small">{s.description}</span>
        <span className="spacer" />
        <button className="icon-button" title="Insert" aria-label="Insert" onClick={() => insert(tabId, s.body, true)}>
          <CornerDownLeft size={12} />
        </button>
        {user && (
          <>
            <button
              className="icon-button"
              title="Edit"
              aria-label="Edit"
              onClick={() => openDialog({ kind: 'snippet', ...user, onSaved: reload })}
            >
              ✎
            </button>
            <button
              className="icon-button"
              title="Delete"
              aria-label="Delete"
              onClick={() => void call('snippets:delete', user.id).then(reload)}
            >
              <Trash2 size={12} />
            </button>
          </>
        )}
      </div>
      <pre className="snippet-body">{s.body.replace(/\$\{\d+:([^}]*)\}/g, '$1').replace(/\$\{\d+\}|\$\d/g, '')}</pre>
    </div>
  )

  return (
    <>
      <div className="side-tools">
        <button onClick={addFromSelection} title="New snippet from the selected text">
          <Plus size={12} /> New snippet
        </button>
        <p className="muted small">
          Type a snippet name in the editor and pick it from the suggestions, or double-click here.
        </p>
      </div>
      <div className="side-list">
        {mine.length > 0 && <div className="side-group">My snippets</div>}
        {mine.map((s) => item(s, s))}
        <div className="side-group">Built-in</div>
        {builtinSnippets(engine).map((s) => item(s))}
      </div>
    </>
  )
}
