import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowDown,
  ArrowUp,
  ClipboardCopy,
  Download,
  ListEnd,
  LoaderCircle,
  Pencil,
  Plus,
  Search,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import type { Cell, EngineId, QueryColumn } from '@meridian/core'
import { quoteIdent, tableRefs, toCsv, toInsert, toJson, toTsv } from '@meridian/sql-tools'
import { ContextMenu, type MenuItem } from '../components/ContextMenu'
import { useStore } from '../store'
import type { ResultSet } from './editors'

const ROW_H = 22
const HEADER_H = 26
const CHAR_W = 7.2

type Pos = { r: number; c: number }

/** Editing support for a table's data. Row numbers index `result.rows`; new rows come after the fetched ones. */
export interface GridEditing {
  /** Per column: false when the column cannot be written. */
  writable: boolean[]
  rowState(row: number): 'inserted' | 'deleted' | 'changed' | undefined
  /** The cell differs from what the database holds. */
  cellChanged(row: number, col: number): boolean
  /** Text typed into a cell, or null for NULL. Returns an error message to keep the editor open. */
  onEdit(row: number, col: number, text: string | null): string | null
  onDelete(rows: number[]): void
  onRevert(rows: number[]): void
  onInsert(): void
}
type Sort = { col: number; dir: 1 | -1 } | null

function cellText(v: Cell): string {
  if (v === null) return ''
  return typeof v === 'string' ? v : String(v)
}

/** One-line display: long text is cut and line breaks shown as ↵. */
function displayText(v: Cell): string {
  const s = cellText(v)
  const cut = s.length > 300 ? `${s.slice(0, 300)}…` : s
  return cut.replace(/\r?\n/g, '↵')
}

function initialWidths(columns: QueryColumn[], rows: Cell[][]): number[] {
  return columns.map((c, i) => {
    let chars = c.name.length + 2
    for (let r = 0; r < Math.min(rows.length, 200); r++)
      chars = Math.max(chars, displayText(rows[r]?.[i] ?? null).length)
    return Math.round(Math.min(360, Math.max(64, chars * CHAR_W + 18)))
  })
}

function compare(a: Cell, b: Cell, numeric: boolean): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (numeric) {
    const x = Number(a)
    const y = Number(b)
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y
  }
  return cellText(a).localeCompare(cellText(b), undefined, { numeric: true, sensitivity: 'base' })
}

export function ResultGrid({
  result,
  engine,
  onFetchMore,
  onFetchAll,
  editing,
  tableName: fixedTableName,
  toolbarExtra
}: {
  result: ResultSet
  engine: EngineId
  onFetchMore: () => void
  onFetchAll: () => void
  editing?: GridEditing
  /** The table the rows come from, for "Copy as INSERT"; read from the SQL when absent. */
  tableName?: string
  toolbarExtra?: React.ReactNode
}): React.JSX.Element {
  const { columns, rows, version } = result
  const [sort, setSort] = useState<Sort>(null)
  const [filter, setFilter] = useState('')
  const deferredFilter = useDeferredValue(filter)
  const [widths, setWidths] = useState(() => initialWidths(columns, rows))
  const [anchor, setAnchor] = useState<Pos | null>(null)
  const [focus, setFocus] = useState<Pos | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  /** The cell being edited (view position) and the text in its editor. */
  const [editor, setEditor] = useState<{ r: number; c: number; text: string; error?: string } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const notify = useStore((s) => s.notify)
  const openDialog = useStore((s) => s.openDialog)

  /** Row indexes in display order, after filtering and sorting the fetched rows. */
  const view = useMemo(() => {
    let idx = rows.map((_, i) => i)
    const f = deferredFilter.trim().toLowerCase()
    if (f) idx = idx.filter((i) => rows[i]?.some((v) => v !== null && cellText(v).toLowerCase().includes(f)))
    if (sort) {
      const numeric = columns[sort.col]?.kind === 'number'
      idx.sort((a, b) => sort.dir * compare(rows[a]?.[sort.col] ?? null, rows[b]?.[sort.col] ?? null, numeric) || a - b)
    }
    return idx
    // `rows` is appended in place; `version` tells when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, version, deferredFilter, sort, columns])

  // A new order or filter starts at the top.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
    setAnchor(null)
    setFocus(null)
  }, [sort, deferredFilter])

  const rowNumW = Math.max(40, String(rows.length).length * CHAR_W + 18)

  // eslint-disable-next-line react-hooks/incompatible-library
  const rowV = useVirtualizer({
    count: view.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 12
  })
  const colV = useVirtualizer({
    horizontal: true,
    count: columns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => widths[i] ?? 100,
    overscan: 4
  })
  useEffect(() => colV.measure(), [widths, colV])

  // Fetch the next page when the user scrolls near the end of the fetched rows.
  const virtualRows = rowV.getVirtualItems()
  const lastVisible = virtualRows[virtualRows.length - 1]?.index ?? 0
  useEffect(() => {
    if (result.cursorId && !result.fetching && lastVisible >= view.length - 40) onFetchMore()
  }, [lastVisible, view.length, result.cursorId, result.fetching, onFetchMore])

  const sel = useMemo(() => {
    if (!anchor || !focus) return null
    return {
      r1: Math.min(anchor.r, focus.r),
      r2: Math.max(anchor.r, focus.r),
      c1: Math.min(anchor.c, focus.c),
      c2: Math.max(anchor.c, focus.c)
    }
  }, [anchor, focus])

  const rowAt = (viewIndex: number): Cell[] => rows[view[viewIndex] ?? -1] ?? []

  /** Rows of the selection (all columns), or every fetched row in view when nothing is selected. */
  const scopeRows = (): Cell[][] => {
    if (!sel) return view.map((i) => rows[i] ?? [])
    const out: Cell[][] = []
    for (let r = sel.r1; r <= sel.r2; r++) out.push(rowAt(r))
    return out
  }

  const tableName = (): string => {
    if (fixedTableName) return fixedTableName
    const ref = tableRefs(result.sql, engine)[0]
    if (!ref) return 'table_name'
    return [ref.schema, ref.name]
      .filter((x): x is string => Boolean(x))
      .map((x) => quoteIdent(x, engine))
      .join('.')
  }

  const copy = useCallback(
    (text: string, what: string) => {
      void navigator.clipboard.writeText(text).then(
        () => notify('info', `Copied ${what}.`),
        () => notify('error', 'Could not write to the clipboard.')
      )
    },
    [notify]
  )

  const copySelection = (headers: boolean): void => {
    if (!sel) return
    const cols = columns.slice(sel.c1, sel.c2 + 1)
    const data: Cell[][] = []
    for (let r = sel.r1; r <= sel.r2; r++) data.push(rowAt(r).slice(sel.c1, sel.c2 + 1))
    copy(toTsv(cols, data, headers), `${data.length} × ${cols.length} cells`)
  }

  const copyAs = (fmt: 'csv' | 'json' | 'insert', all = false): void => {
    const data = all ? view.map((i) => rows[i] ?? []) : scopeRows()
    const text =
      fmt === 'csv'
        ? toCsv(columns, data)
        : fmt === 'json'
          ? toJson(columns, data)
          : toInsert(tableName(), columns, data, engine)
    copy(text, `${data.length.toLocaleString()} ${data.length === 1 ? 'row' : 'rows'} as ${fmt.toUpperCase()}`)
  }

  const showValue = (p: Pos): void => {
    const v = rowAt(p.r)[p.c] ?? null
    let text = v === null ? '(null)' : cellText(v)
    if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
      try {
        text = JSON.stringify(JSON.parse(v), null, 2)
      } catch {
        // not JSON
      }
    }
    openDialog({ kind: 'value', title: columns[p.c]?.name ?? 'Value', value: text })
  }

  const scrollTo = (p: Pos): void => {
    rowV.scrollToIndex(p.r, { align: 'auto' })
    colV.scrollToIndex(p.c, { align: 'auto' })
  }

  function onKeyDown(e: React.KeyboardEvent): void {
    const mod = e.ctrlKey || e.metaKey
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      setAnchor({ r: 0, c: 0 })
      setFocus({ r: view.length - 1, c: columns.length - 1 })
      return
    }
    if (mod && e.key.toLowerCase() === 'c') {
      e.preventDefault()
      copySelection(e.shiftKey)
      return
    }
    if (!focus) return
    if (editing) {
      if ((e.key === 'Delete' || e.key === 'Backspace') && mod) {
        e.preventDefault()
        editing.onDelete(selectedRows())
        return
      }
      if (e.key === 'F2' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        startEdit(focus)
        return
      }
      if (e.key.length === 1 && !mod && !e.altKey && canEdit(focus)) {
        e.preventDefault()
        startEdit(focus, e.key)
        return
      }
    }
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 300) / ROW_H) - 2)
    const moves: Record<string, Pos> = {
      ArrowDown: { r: focus.r + 1, c: focus.c },
      ArrowUp: { r: focus.r - 1, c: focus.c },
      ArrowRight: { r: focus.r, c: focus.c + 1 },
      ArrowLeft: { r: focus.r, c: focus.c - 1 },
      PageDown: { r: focus.r + page, c: focus.c },
      PageUp: { r: focus.r - page, c: focus.c },
      Home: mod ? { r: 0, c: 0 } : { r: focus.r, c: 0 },
      End: mod ? { r: view.length - 1, c: columns.length - 1 } : { r: focus.r, c: columns.length - 1 }
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      showValue(focus)
      return
    }
    const next = moves[e.key]
    if (!next) return
    e.preventDefault()
    const p = {
      r: Math.max(0, Math.min(view.length - 1, next.r)),
      c: Math.max(0, Math.min(columns.length - 1, next.c))
    }
    setFocus(p)
    if (!e.shiftKey) setAnchor(p)
    scrollTo(p)
  }

  /** Fetched-row numbers (indexes into result.rows) of the selected rows, or of the focused cell's row. */
  const selectedRows = (): number[] => {
    const out: number[] = []
    const r1 = sel?.r1 ?? focus?.r
    const r2 = sel?.r2 ?? focus?.r
    if (r1 === undefined || r2 === undefined) return out
    for (let r = r1; r <= r2; r++) {
      const i = view[r]
      if (i !== undefined) out.push(i)
    }
    return out
  }

  const canEdit = (p: Pos): boolean => {
    const row = view[p.r]
    return Boolean(editing?.writable[p.c]) && row !== undefined && editing?.rowState(row) !== 'deleted'
  }

  const startEdit = (p: Pos, initial?: string): void => {
    if (!canEdit(p)) return
    const v = rowAt(p.r)[p.c]
    setEditor({ r: p.r, c: p.c, text: initial ?? (v === null || v === undefined ? '' : cellText(v)) })
    scrollTo(p)
  }

  /** Commits the editor's text; returns false when the value was refused. */
  const commitEdit = (value: string | null = editor?.text ?? null): boolean => {
    if (!editor || !editing) return true
    const row = view[editor.r]
    if (row === undefined) {
      setEditor(null)
      return true
    }
    const error = editing.onEdit(row, editor.c, value)
    if (error) {
      setEditor({ ...editor, error })
      return false
    }
    setEditor(null)
    scrollRef.current?.focus({ preventScroll: true })
    return true
  }

  const setNull = (): void => {
    if (!editing || !sel) return
    for (let r = sel.r1; r <= sel.r2; r++) {
      const row = view[r]
      if (row === undefined) continue
      for (let c = sel.c1; c <= sel.c2; c++) if (canEdit({ r, c })) editing.onEdit(row, c, null)
    }
  }

  useEffect(() => {
    const up = (): void => {
      dragging.current = false
    }
    window.addEventListener('mouseup', up)
    return () => window.removeEventListener('mouseup', up)
  }, [])

  function cellDown(e: React.MouseEvent, p: Pos): void {
    if (e.button !== 0) {
      // Right-click inside the selection keeps it; elsewhere it selects the cell.
      if (sel && p.r >= sel.r1 && p.r <= sel.r2 && p.c >= sel.c1 && p.c <= sel.c2) return
    }
    if (e.shiftKey && anchor) setFocus(p)
    else {
      setAnchor(p)
      setFocus(p)
    }
    if (e.button === 0) dragging.current = true
    scrollRef.current?.focus({ preventScroll: true })
  }

  function rowDown(e: React.MouseEvent, r: number): void {
    if (e.shiftKey && anchor) setFocus({ r, c: columns.length - 1 })
    else {
      setAnchor({ r, c: 0 })
      setFocus({ r, c: columns.length - 1 })
    }
    scrollRef.current?.focus({ preventScroll: true })
  }

  function toggleSort(col: number): void {
    setSort((s) => (s?.col !== col ? { col, dir: 1 } : s.dir === 1 ? { col, dir: -1 } : null))
  }

  function startResize(e: React.MouseEvent, col: number): void {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startW = widths[col] ?? 100
    const move = (ev: MouseEvent): void =>
      setWidths((w) => w.map((x, i) => (i === col ? Math.max(40, startW + ev.clientX - startX) : x)))
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  function contextMenu(e: React.MouseEvent): void {
    e.preventDefault()
    const single = sel && sel.r1 === sel.r2 && sel.c1 === sel.c2 ? { r: sel.r1, c: sel.c1 } : null
    const scope = sel ? 'selected rows' : 'all rows'
    const editItems: MenuItem[] = editing
      ? [
          {
            label: 'Edit cell',
            icon: Pencil,
            onSelect: () => single && startEdit(single),
            disabled: !single || !canEdit(single)
          },
          { label: 'Set to NULL', onSelect: setNull, disabled: !sel },
          { label: 'Add row', icon: Plus, onSelect: editing.onInsert },
          {
            label: 'Delete selected rows',
            icon: Trash2,
            danger: true,
            onSelect: () => editing.onDelete(selectedRows()),
            disabled: !sel
          },
          {
            label: 'Revert selected rows',
            icon: Undo2,
            onSelect: () => editing.onRevert(selectedRows()),
            disabled: !sel
          }
        ]
      : []
    const items: MenuItem[] = [
      ...editItems,
      {
        label: 'Copy',
        icon: ClipboardCopy,
        onSelect: () => copySelection(false),
        disabled: !sel,
        separatorBefore: editItems.length > 0
      },
      { label: 'Copy with headers', onSelect: () => copySelection(true), disabled: !sel },
      { label: `Copy ${scope} as CSV`, onSelect: () => copyAs('csv'), separatorBefore: true },
      { label: `Copy ${scope} as JSON`, onSelect: () => copyAs('json') },
      { label: `Copy ${scope} as INSERT`, onSelect: () => copyAs('insert') },
      { label: 'View value…', onSelect: () => single && showValue(single), disabled: !single, separatorBefore: true }
    ]
    if (focus) {
      const col = focus.c
      items.push(
        { label: 'Sort ascending', icon: ArrowUp, onSelect: () => setSort({ col, dir: 1 }), separatorBefore: true },
        { label: 'Sort descending', icon: ArrowDown, onSelect: () => setSort({ col, dir: -1 }) },
        { label: 'Clear sort', onSelect: () => setSort(null), disabled: !sort }
      )
    }
    setMenu({ x: e.clientX, y: e.clientY, items })
  }

  const totalW = rowNumW + colV.getTotalSize()
  const filtered = deferredFilter.trim() !== ''

  return (
    <div className="result-grid">
      <div className="grid-toolbar">
        <div className="grid-filter">
          <Search size={12} className="muted" />
          <input
            value={filter}
            placeholder="Filter fetched rows"
            aria-label="Filter rows"
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
          />
          {filter && (
            <button className="icon-button" aria-label="Clear filter" onClick={() => setFilter('')}>
              <X size={11} />
            </button>
          )}
        </div>
        <span className="grid-count" data-testid="row-count">
          {filtered && `${view.length.toLocaleString()} of `}
          {rows.length.toLocaleString()} {rows.length === 1 ? 'row' : 'rows'}
          {result.cursorId ? ' fetched, more available' : result.truncated ? ' (fetch stopped)' : ''}
          {sort && ` · sorted by ${columns[sort.col]?.name}`}
        </span>
        {result.fetching && <LoaderCircle size={13} className="spin muted" />}
        <span className="spacer" />
        {toolbarExtra}
        {result.cursorId && (
          <>
            <button onClick={onFetchMore} disabled={result.fetching} title="Fetch the next 500 rows">
              <ListEnd size={13} /> Next page
            </button>
            <button onClick={onFetchAll} disabled={result.fetching} title="Fetch every remaining row">
              Fetch all
            </button>
          </>
        )}
        <button
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
            setMenu({
              x: r.left,
              y: r.bottom + 2,
              items: [
                { label: 'Copy all as CSV', onSelect: () => copyAs('csv', true) },
                { label: 'Copy all as JSON', onSelect: () => copyAs('json', true) },
                { label: 'Copy all as INSERT', onSelect: () => copyAs('insert', true) }
              ]
            })
          }}
          title="Copy the fetched rows"
        >
          <Download size={13} /> Copy as
        </button>
      </div>

      <div
        ref={scrollRef}
        className="grid-scroll"
        tabIndex={0}
        role="grid"
        aria-rowcount={view.length}
        aria-colcount={columns.length}
        onKeyDown={onKeyDown}
        onContextMenu={contextMenu}
      >
        <div style={{ width: totalW, height: HEADER_H + rowV.getTotalSize(), position: 'relative' }}>
          <div className="grid-header" style={{ width: totalW, height: HEADER_H }} role="row">
            <div
              className="grid-corner"
              style={{ width: rowNumW }}
              title="Select all"
              onMouseDown={() => {
                setAnchor({ r: 0, c: 0 })
                setFocus({ r: view.length - 1, c: columns.length - 1 })
              }}
            />
            {colV.getVirtualItems().map((vc) => {
              const col = columns[vc.index]
              if (!col) return null
              return (
                <div
                  key={vc.index}
                  role="columnheader"
                  className={`grid-hcell ${col.kind === 'number' ? 'num' : ''}`}
                  style={{ left: rowNumW + vc.start, width: vc.size }}
                  title={`${col.name}${col.type ? ` (${col.type})` : ''} — click to sort`}
                  onClick={() => toggleSort(vc.index)}
                >
                  <span className="hcell-name">{col.name}</span>
                  {sort?.col === vc.index && (sort.dir === 1 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                  <span
                    className="col-resizer"
                    onMouseDown={(e) => startResize(e, vc.index)}
                    onClick={(e) => e.stopPropagation()}
                  />
                </div>
              )
            })}
          </div>

          {virtualRows.map((vr) => {
            const row = rowAt(vr.index)
            const rowIndex = view[vr.index] ?? 0
            const rowSelected = sel && vr.index >= sel.r1 && vr.index <= sel.r2
            const state = editing?.rowState(rowIndex)
            return (
              <div
                key={vr.index}
                className={`grid-row ${vr.index % 2 ? 'odd' : ''} ${state ? `row-${state}` : ''}`}
                role="row"
                style={{ top: HEADER_H + vr.start, width: totalW, height: ROW_H }}
              >
                <div
                  className={`grid-rownum ${rowSelected ? 'selected' : ''}`}
                  style={{ width: rowNumW }}
                  onMouseDown={(e) => rowDown(e, vr.index)}
                >
                  {state === 'inserted' ? '+' : rowIndex + 1}
                </div>
                {colV.getVirtualItems().map((vc) => {
                  const raw = row[vc.index]
                  // In a new row, a value never set is left to the column default.
                  const isDefault = raw === undefined && state === 'inserted'
                  const v = raw ?? null
                  const col = columns[vc.index]
                  const inSel = rowSelected && sel && vc.index >= sel.c1 && vc.index <= sel.c2
                  const isFocus = focus?.r === vr.index && focus.c === vc.index
                  const changed = editing?.cellChanged(rowIndex, vc.index)
                  const text = displayText(v)
                  if (editor && editor.r === vr.index && editor.c === vc.index) {
                    return (
                      <CellEditor
                        key={vc.index}
                        left={rowNumW + vc.start}
                        width={Math.max(vc.size, 120)}
                        text={editor.text}
                        error={editor.error}
                        onChange={(text) => setEditor({ ...editor, text, error: undefined })}
                        onCommit={(move) => {
                          if (!commitEdit()) return
                          if (move) {
                            const p = {
                              r: Math.min(view.length - 1, editor.r + (move === 'down' ? 1 : 0)),
                              c: Math.min(columns.length - 1, editor.c + (move === 'right' ? 1 : 0))
                            }
                            setFocus(p)
                            setAnchor(p)
                            scrollTo(p)
                          }
                        }}
                        onCancel={() => {
                          setEditor(null)
                          scrollRef.current?.focus({ preventScroll: true })
                        }}
                      />
                    )
                  }
                  return (
                    <div
                      key={vc.index}
                      role="gridcell"
                      className={`grid-cell ${col?.kind === 'number' || typeof v === 'number' ? 'num' : ''} ${
                        v === null ? 'null' : ''
                      } ${inSel ? 'selected' : ''} ${isFocus ? 'focus' : ''} ${changed ? 'changed' : ''} ${
                        editing && !editing.writable[vc.index] ? 'readonly' : ''
                      }`}
                      style={{ left: rowNumW + vc.start, width: vc.size }}
                      title={text.length > 40 ? text.slice(0, 1000) : undefined}
                      onMouseDown={(e) => cellDown(e, { r: vr.index, c: vc.index })}
                      onMouseEnter={() => dragging.current && setFocus({ r: vr.index, c: vc.index })}
                      onDoubleClick={() =>
                        editing && canEdit({ r: vr.index, c: vc.index })
                          ? startEdit({ r: vr.index, c: vc.index })
                          : showValue({ r: vr.index, c: vc.index })
                      }
                    >
                      {isDefault ? '(default)' : v === null ? '(null)' : text}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
        {view.length === 0 && (
          <div className="grid-empty muted">{rows.length ? 'No fetched rows match the filter.' : 'No rows.'}</div>
        )}
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  )
}

/** The inline editor over a cell. Enter commits and moves down, Tab moves right, Escape cancels. */
function CellEditor({
  left,
  width,
  text,
  error,
  onChange,
  onCommit,
  onCancel
}: {
  left: number
  width: number
  text: string
  error?: string
  onChange: (text: string) => void
  onCommit: (move?: 'down' | 'right') => void
  onCancel: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  /** Set once Escape cancelled: the blur that follows must not commit. */
  const cancelled = useRef(false)
  useEffect(() => {
    const input = ref.current
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [])
  return (
    <div className="grid-cell editing" style={{ left, width }} onMouseDown={(e) => e.stopPropagation()}>
      <input
        ref={ref}
        value={text}
        aria-label="Cell value"
        aria-invalid={Boolean(error)}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => !cancelled.current && onCommit()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') {
            e.preventDefault()
            onCommit('down')
          } else if (e.key === 'Tab') {
            e.preventDefault()
            onCommit('right')
          } else if (e.key === 'Escape') {
            e.preventDefault()
            cancelled.current = true
            onCancel()
          }
        }}
      />
      {error && (
        <div className="cell-error" role="alert">
          {error}
        </div>
      )}
    </div>
  )
}
