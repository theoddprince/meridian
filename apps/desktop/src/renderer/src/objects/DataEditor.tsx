import { useMemo, useState } from 'react'
import { LoaderCircle, Plus, RefreshCw, Save, TriangleAlert, Undo2 } from 'lucide-react'
import { qualifiedName, type Cell, type EngineId } from '@meridian/core'
import { parseCellInput } from '@meridian/sql-tools'
import { message } from '../api'
import type { ResultSet } from '../editor/editors'
import { ResultGrid, type GridEditing } from '../editor/ResultGrid'
import { pendingCount, useObjects } from './objects'

/** A table's or view's rows, with inline editing for tables that have a key. */
export function DataEditor({ tabId, engine }: { tabId: string; engine: EngineId }): React.JSX.Element {
  const d = useObjects((s) => s.tabs[tabId]?.data)
  const object = useObjects((s) => s.tabs[tabId]?.object)
  const actions = useObjects.getState()
  const [where, setWhere] = useState(d?.where ?? '')
  const [orderBy, setOrderBy] = useState(d?.orderBy ?? '')

  /** Fetched rows with pending edits applied, then the new rows. */
  const result = useMemo((): ResultSet | null => {
    if (!d || d.status !== 'ready') return null
    const rows = d.rows.map((r, i) => {
      const ch = d.changes[i]
      return ch ? r.map((v, c) => (ch[c] === undefined ? v : (ch[c] as Cell))) : r
    })
    // New rows keep undefined for values left to the column default; the grid shows them as "(default)".
    rows.push(...(d.inserted as Cell[][]))
    return {
      id: tabId,
      title: object?.name ?? '',
      sql: d.sql,
      columns: d.columns,
      rows,
      version: d.version,
      cursorId: d.cursorId,
      fetching: d.fetching,
      elapsedMs: d.elapsedMs
    }
    // `rows` grows in place; `version` changes with every fetch and edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.version, d?.status, d?.sql, tabId, object?.name])

  if (!d || !object) {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading data…
      </p>
    )
  }

  const pending = pendingCount(d)
  const fetched = d.rows.length
  const editing: GridEditing | undefined = d.keyColumns
    ? {
        writable: d.writable,
        rowState: (row) =>
          row >= fetched ? 'inserted' : d.deleted[row] ? 'deleted' : d.changes[row] ? 'changed' : undefined,
        cellChanged: (row, col) =>
          row >= fetched ? d.inserted[row - fetched]?.[col] !== undefined : d.changes[row]?.[col] !== undefined,
        onEdit: (row, col, text) => {
          const column = d.columns[col]
          if (!column) return null
          try {
            actions.editCell(tabId, row, col, text === null ? null : parseCellInput(text, column))
            return null
          } catch (e) {
            return message(e)
          }
        },
        onDelete: (rows) => actions.deleteRows(tabId, rows),
        onRevert: (rows) => actions.revertRows(tabId, rows),
        onInsert: () => actions.insertRow(tabId)
      }
    : undefined

  const reload = (): void => void actions.loadData(tabId, { where, orderBy })

  return (
    <div className="data-editor">
      <div className="view-toolbar data-toolbar">
        <label className="clause">
          <span>WHERE</span>
          <input
            value={where}
            placeholder="condition, e.g. id > 100"
            aria-label="WHERE condition"
            spellCheck={false}
            onChange={(e) => setWhere(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && reload()}
          />
        </label>
        <label className="clause">
          <span>ORDER BY</span>
          <input
            value={orderBy}
            placeholder="columns"
            aria-label="ORDER BY"
            spellCheck={false}
            onChange={(e) => setOrderBy(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && reload()}
          />
        </label>
        <button onClick={reload} title="Run the query again with this filter and order (Enter)">
          <RefreshCw size={13} /> Reload
        </button>
        <span className="spacer" />
        {editing && (
          <>
            <button onClick={() => actions.insertRow(tabId)} title="Add a new row">
              <Plus size={13} /> Add row
            </button>
            <button onClick={() => actions.revertAll(tabId)} disabled={!pending} title="Discard every pending change">
              <Undo2 size={13} /> Revert
            </button>
            <button
              className="primary"
              onClick={() => void actions.saveData(tabId)}
              disabled={!pending || d.applying}
              title="Review the generated SQL and save (Ctrl+S)"
            >
              {d.applying ? <LoaderCircle size={13} className="spin" /> : <Save size={13} />} Save
              {pending > 0 && ` (${pending})`}
            </button>
          </>
        )}
      </div>
      {d.readOnlyReason && d.status === 'ready' && <p className="info-banner">{d.readOnlyReason}</p>}
      {d.status === 'loading' && (
        <p className="muted pad">
          <LoaderCircle size={13} className="spin" /> Loading rows…
        </p>
      )}
      {d.status === 'error' && (
        <p className="error-text pad">
          <TriangleAlert size={13} /> {d.error}
        </p>
      )}
      {result && (
        <ResultGrid
          key={d.sql}
          result={result}
          engine={engine}
          editing={editing}
          tableName={qualifiedName(engine, object.schema, object.name)}
          onFetchMore={() => void actions.fetchMore(tabId)}
          onFetchAll={() => void actions.fetchMore(tabId, true)}
          toolbarExtra={
            editing && (
              <span className="muted small edit-hint">
                Double-click or F2 to edit · Ctrl+Delete deletes rows · right-click for NULL
              </span>
            )
          }
        />
      )}
    </div>
  )
}
