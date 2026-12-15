import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Activity,
  Blocks,
  ChevronDown,
  Download,
  GitCompareArrows,
  Upload,
  Workflow,
  ChevronRight,
  Code,
  Copy,
  Database,
  FileCode2,
  FolderOpen,
  Layers,
  LoaderCircle,
  Pencil,
  PencilRuler,
  Plug,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
  TriangleAlert,
  Unplug
} from 'lucide-react'
import { ENGINES, ENVIRONMENTS } from '@meridian/core'
import { quoteIdent } from '@meridian/sql-tools'
import { useEditors } from '../editor/editors'
import { hasSource, openObjectAt } from '../objects/objects'
import { key, useStore } from '../store'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { ColumnIcon, EngineBadge, FolderIcon, KeyIcon as KEY_ICON, KIND_ICONS, SchemaIcon } from './icons'
import { buildTree, rowLabel, type TreeRow } from './tree-model'

const ROW_HEIGHT = 24
const INDENT = 14

export function ConnectionTree(): React.JSX.Element {
  const st = useStore()
  const rows = useMemo(
    () => buildTree(st),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      st.connections,
      st.sessions,
      st.connecting,
      st.connectErrors,
      st.expanded,
      st.databases,
      st.schemas,
      st.objects,
      st.columns,
      st.filter,
      st.showSystem
    ]
  )
  const scrollRef = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)

  // TanStack Virtual is not React-Compiler compatible; this app does not use the compiler.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20
  })

  const selectedIndex = rows.findIndex((r) => r.id === st.selectedId)

  useEffect(() => {
    if (selectedIndex >= 0) virtualizer.scrollToIndex(selectedIndex, { align: 'auto' })
  }, [selectedIndex, virtualizer])

  /** Expands or collapses a row, loading its children on first expand. */
  const toggle = useCallback((row: TreeRow, open?: boolean) => {
    const s = useStore.getState()
    switch (row.type) {
      case 'group':
        s.setExpanded(row.id, open ?? !row.expanded)
        break
      case 'connection':
        if (!row.connected) {
          if (open !== false) void s.connect(row.connection.id)
          return
        }
        s.setExpanded(row.id, open ?? !row.expanded)
        if (s.schemas[row.connection.id]?.status !== 'ready') void s.loadSchemas(row.connection.id)
        break
      case 'database':
        if (!row.connected) {
          if (open !== false) void s.connect(row.connectionId)
          return
        }
        s.setExpanded(row.id, open ?? !row.expanded)
        if (s.schemas[row.connectionId]?.status !== 'ready') void s.loadSchemas(row.connectionId)
        break
      case 'schema':
        s.setExpanded(row.id, open ?? !row.expanded)
        break
      case 'folder': {
        const next = open ?? !row.expanded
        s.setExpanded(row.id, next)
        if (next && s.objects[key(row.connectionId, row.schema, row.kind)]?.status !== 'ready') {
          void s.loadObjects(row.connectionId, row.schema, row.kind)
        }
        break
      }
      case 'object': {
        if (!row.expandable) return
        const next = open ?? !row.expanded
        s.setExpanded(row.id, next)
        const k = key(row.connectionId, row.object.schema, row.object.name)
        if (next && s.columns[k]?.status !== 'ready')
          void s.loadColumns(row.connectionId, row.object.schema, row.object.name)
        break
      }
    }
  }, [])

  const activate = useCallback(
    (row: TreeRow) => {
      if (row.type === 'object') useStore.getState().openObject(row.connectionId, row.object)
      else toggle(row)
    },
    [toggle]
  )

  function isOpen(row: TreeRow): boolean {
    return 'expanded' in row && row.expanded
  }

  function onKeyDown(e: React.KeyboardEvent): void {
    if (!rows.length) return
    const i = selectedIndex < 0 ? 0 : selectedIndex
    const row = rows[i]
    if (!row) return
    const selectAt = (j: number): void => {
      const target = rows[Math.max(0, Math.min(rows.length - 1, j))]
      if (target) st.select(target.id)
    }
    switch (e.key) {
      case 'ArrowDown':
        selectAt(selectedIndex < 0 ? 0 : i + 1)
        break
      case 'ArrowUp':
        selectAt(i - 1)
        break
      case 'Home':
        selectAt(0)
        break
      case 'End':
        selectAt(rows.length - 1)
        break
      case 'ArrowRight':
        if (isOpen(row)) selectAt(i + 1)
        else toggle(row, true)
        break
      case 'ArrowLeft': {
        if (isOpen(row)) toggle(row, false)
        else {
          // Move to the parent row.
          for (let j = i - 1; j >= 0; j--) {
            if ((rows[j]?.depth ?? 0) < row.depth) return selectAt(j)
          }
        }
        break
      }
      case 'Enter':
        activate(row)
        break
      case 'ContextMenu':
      case 'F10': {
        if (e.key === 'F10' && !e.shiftKey) return
        // The keyboard's menu key or Shift+F10: the row's menu, next to the row.
        const items = menuFor(row)
        const el = scrollRef.current?.querySelector<HTMLElement>('.tree-row.selected')
        const r = el?.getBoundingClientRect()
        if (items.length && r) setMenu({ x: r.left + 24, y: r.bottom, items })
        break
      }
      default:
        return
    }
    e.preventDefault()
  }

  function menuFor(row: TreeRow): MenuItem[] {
    const s = useStore.getState()
    if (row.type === 'connection') {
      const c = row.connection
      return [
        row.connected
          ? { label: 'Disconnect', icon: Unplug, onSelect: () => void s.disconnect(c.id) }
          : { label: 'Connect', icon: Plug, onSelect: () => void s.connect(c.id), disabled: row.connecting },
        { label: 'Refresh', icon: RefreshCw, onSelect: () => s.refreshConnection(c.id), disabled: !row.connected },
        { label: 'New SQL Editor', icon: FileCode2, onSelect: () => s.openEditor(c.id), disabled: row.connecting },
        ...(ENGINES[c.engine].monitor
          ? [{ label: 'Server Monitor', icon: Activity, onSelect: () => s.openMonitor(c.id), disabled: !row.connected }]
          : []),
        {
          label: 'Edit Connection…',
          icon: Pencil,
          onSelect: () => s.openDialog({ kind: 'connection', editing: c }),
          separatorBefore: true
        },
        { label: 'Duplicate', icon: Copy, onSelect: () => void s.duplicateConnection(c.id) },
        { label: 'Delete', icon: Trash2, danger: true, onSelect: () => s.deleteConnection(c), separatorBefore: true }
      ]
    }
    if (row.type === 'database') {
      const id = row.connectionId
      return [
        // The connection's own database closes with the connection.
        ...(row.isDefault
          ? []
          : [
              row.connected
                ? { label: 'Disconnect', icon: Unplug, onSelect: () => void s.disconnect(id) }
                : { label: 'Connect', icon: Plug, onSelect: () => void s.connect(id), disabled: row.connecting }
            ]),
        { label: 'Refresh', icon: RefreshCw, onSelect: () => s.refreshConnection(id), disabled: !row.connected },
        { label: 'New SQL Editor', icon: FileCode2, onSelect: () => s.openEditor(id), disabled: row.connecting },
        {
          label: 'Copy Name',
          icon: Copy,
          onSelect: () => void navigator.clipboard.writeText(row.database),
          separatorBefore: true
        }
      ]
    }
    if (row.type === 'folder') {
      return [
        ...(row.kind === 'table'
          ? [
              { label: 'New Table…', icon: Plus, onSelect: () => s.newTable(row.connectionId, row.schema) },
              {
                label: 'Import Data…',
                icon: Upload,
                onSelect: () => s.openDialog({ kind: 'import', connectionId: row.connectionId, schema: row.schema })
              }
            ]
          : []),
        {
          label: 'Refresh',
          icon: RefreshCw,
          onSelect: () => void s.loadObjects(row.connectionId, row.schema, row.kind)
        }
      ]
    }
    if (row.type === 'object') {
      const o = row.object
      const queryable = o.kind === 'table' || o.kind === 'view' || o.kind === 'materialized_view'
      const engine = s.connections.find((c) => c.id === row.connectionId)?.engine
      const at = (view: Parameters<typeof openObjectAt>[2]) => () => openObjectAt(row.connectionId, o, view)
      return [
        { label: 'Open', icon: FolderOpen, onSelect: () => s.openObject(row.connectionId, row.object) },
        ...(o.kind === 'table'
          ? [
              { label: 'Edit Data', icon: Table2, onSelect: at('data') },
              { label: 'Design Table', icon: PencilRuler, onSelect: at('design') }
            ]
          : queryable
            ? [{ label: 'View Data', icon: Table2, onSelect: at('data') }]
            : []),
        ...(queryable
          ? [
              {
                label: 'Export Data…',
                icon: Download,
                onSelect: () =>
                  s.openDialog({
                    kind: 'export',
                    connectionId: row.connectionId,
                    source: { kind: 'table', schema: o.schema, name: o.name }
                  })
              }
            ]
          : []),
        ...(o.kind === 'table'
          ? [
              {
                label: 'Import Data…',
                icon: Upload,
                onSelect: () =>
                  s.openDialog({ kind: 'import', connectionId: row.connectionId, schema: o.schema, table: o.name })
              }
            ]
          : []),
        ...(hasSource(o) ? [{ label: 'Edit Source', icon: Code, onSelect: at('source') }] : []),
        ...(queryable && engine
          ? [
              {
                label: 'Query in SQL Editor',
                icon: FileCode2,
                onSelect: () => {
                  const name = `${quoteIdent(o.schema, engine)}.${quoteIdent(o.name, engine)}`
                  const id = useEditors.getState().newEditor(row.connectionId, { text: `SELECT *\nFROM ${name}` })
                  void useEditors.getState().run(id, 'script')
                }
              }
            ]
          : []),
        {
          label: 'Copy Name',
          icon: Copy,
          onSelect: () => void navigator.clipboard.writeText(`${row.object.schema}.${row.object.name}`)
        }
      ]
    }
    if (row.type === 'schema') {
      const c = row.connectionId
      return [
        { label: 'New Table…', icon: Plus, onSelect: () => s.newTable(c, row.schema) },
        {
          label: 'Query Builder',
          icon: Blocks,
          onSelect: () => s.openTool('builder', c, row.schema),
          separatorBefore: true
        },
        { label: 'ER Diagram', icon: Workflow, onSelect: () => s.openTool('erd', c, row.schema) },
        { label: 'Compare Schema…', icon: GitCompareArrows, onSelect: () => s.openTool('compare', c, row.schema) },
        {
          label: 'Import Data…',
          icon: Upload,
          onSelect: () => s.openDialog({ kind: 'import', connectionId: c, schema: row.schema })
        },
        {
          label: 'Copy Name',
          icon: Copy,
          onSelect: () => void navigator.clipboard.writeText(row.schema),
          separatorBefore: true
        }
      ]
    }
    return []
  }

  if (!st.connections.length) {
    return (
      <div className="empty">
        <p>No connections yet.</p>
        <button className="primary" onClick={() => st.openDialog({ kind: 'connection' })}>
          + New Connection
        </button>
      </div>
    )
  }

  return (
    <div ref={scrollRef} className="tree" role="tree" aria-label="Database objects" tabIndex={0} onKeyDown={onKeyDown}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((v) => {
          const row = rows[v.index]
          if (!row) return null
          return (
            <TreeRowView
              key={row.id}
              row={row}
              top={v.start}
              selected={row.id === st.selectedId}
              onSelect={() => st.select(row.id)}
              onToggle={() => toggle(row)}
              onActivate={() => activate(row)}
              onMenu={(e) => {
                e.preventDefault()
                st.select(row.id)
                const items = menuFor(row)
                if (items.length) setMenu({ x: e.clientX, y: e.clientY, items })
              }}
            />
          )
        })}
      </div>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  )
}

function TreeRowView({
  row,
  top,
  selected,
  onSelect,
  onToggle,
  onActivate,
  onMenu
}: {
  row: TreeRow
  top: number
  selected: boolean
  onSelect: () => void
  onToggle: () => void
  onActivate: () => void
  onMenu: (e: React.MouseEvent) => void
}): React.JSX.Element {
  const expandable =
    row.type === 'group' ||
    row.type === 'connection' ||
    row.type === 'database' ||
    row.type === 'schema' ||
    row.type === 'folder' ||
    (row.type === 'object' && row.expandable)
  const expanded = 'expanded' in row && row.expanded

  return (
    <div
      className={`tree-row ${selected ? 'selected' : ''} ${row.type}`}
      role="treeitem"
      aria-selected={selected}
      aria-expanded={expandable ? expanded : undefined}
      aria-level={row.depth + 1}
      data-label={rowLabel(row)}
      style={{ top, height: ROW_HEIGHT, paddingLeft: 6 + row.depth * INDENT }}
      onClick={onSelect}
      onDoubleClick={onActivate}
      onContextMenu={onMenu}
    >
      <span
        className="twisty"
        onClick={(e) => {
          e.stopPropagation()
          onSelect()
          onToggle()
        }}
      >
        {expandable && (expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
      </span>
      <RowContent row={row} />
    </div>
  )
}

function RowContent({ row }: { row: TreeRow }): React.JSX.Element {
  switch (row.type) {
    case 'group':
      return (
        <>
          <FolderIcon size={14} className="icon muted" />
          <span className="label group-label">{row.label}</span>
        </>
      )
    case 'connection': {
      const c = row.connection
      const env = ENVIRONMENTS[c.environment]
      return (
        <>
          <span className="env-stripe" style={{ background: env.color }} title={env.label} />
          <EngineBadge engine={c.engine} />
          <span className={`label ${row.connected ? 'connected' : ''}`}>{c.name}</span>
          {row.connecting && <LoaderCircle size={13} className="spin muted" />}
          {row.error && !row.connected && (
            <span title={row.error} className="row-error">
              <TriangleAlert size={13} />
            </span>
          )}
          {c.environment === 'prod' && <span className="prod-tag">PROD</span>}
        </>
      )
    }
    case 'database':
      return (
        <>
          <Database size={14} className="icon" />
          <span className={`label ${row.isDefault ? 'strong' : ''} ${row.connected ? 'connected' : ''}`}>
            {row.database}
          </span>
          {row.connecting && <LoaderCircle size={13} className="spin muted" />}
          {row.error && !row.connected && (
            <span title={row.error} className="row-error">
              <TriangleAlert size={13} />
            </span>
          )}
        </>
      )
    case 'schema':
      return (
        <>
          {/* MySQL and SQLite call their schemas databases; elsewhere a schema sits inside a database. */}
          {ENGINES[row.engine].schemaNoun === 'Database' ? (
            <SchemaIcon size={14} className="icon" />
          ) : (
            <Layers size={14} className="icon" />
          )}
          <span className={`label ${row.isDefault ? 'strong' : ''}`}>{row.schema}</span>
        </>
      )
    case 'folder':
      return (
        <>
          <FolderIcon size={14} className="icon muted" />
          <span className="label">{rowLabel(row)}</span>
          {row.count !== undefined && <span className="suffix">{row.count}</span>}
        </>
      )
    case 'object': {
      const Icon = KIND_ICONS[row.object.kind]
      const o = row.object
      return (
        <>
          <Icon size={14} className={`icon kind-${o.kind}`} />
          <span
            className={`label ${o.status === 'invalid' ? 'invalid' : ''} ${o.status === 'disabled' ? 'disabled' : ''}`}
          >
            {o.name}
          </span>
          {o.signature !== undefined && <span className="suffix">({o.signature})</span>}
          {o.table && <span className="suffix">on {o.table}</span>}
          {o.status === 'invalid' && <span className="suffix invalid">invalid</span>}
          {o.status === 'disabled' && <span className="suffix">disabled</span>}
        </>
      )
    }
    case 'column':
      return (
        <>
          {row.column.primaryKey ? (
            <KEY_ICON size={13} className="icon pk" />
          ) : (
            <ColumnIcon size={13} className="icon muted" />
          )}
          <span className="label">{row.column.name}</span>
          <span className="suffix">
            {row.column.dataType}
            {row.column.nullable ? '' : ' not null'}
          </span>
        </>
      )
    case 'status':
      return (
        <span className={`status-text ${row.status}`}>
          {row.status === 'loading' && <LoaderCircle size={12} className="spin" />}
          {row.status === 'error' && <TriangleAlert size={12} />}
          {row.text}
        </span>
      )
  }
}
