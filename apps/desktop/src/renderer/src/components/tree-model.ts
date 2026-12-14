import {
  ENGINES,
  KIND_LABELS,
  type ColumnInfo,
  type ConnectionSummary,
  type ObjectKind,
  type SchemaObject
} from '@meridian/core'
import { key, type Load } from '../store'

export type TreeRow =
  | { type: 'group'; id: string; depth: number; label: string; expanded: boolean }
  | {
      type: 'connection'
      id: string
      depth: number
      connection: ConnectionSummary
      expanded: boolean
      connected: boolean
      connecting: boolean
      error?: string
    }
  | {
      type: 'schema'
      id: string
      depth: number
      connectionId: string
      schema: string
      isDefault: boolean
      expanded: boolean
    }
  | {
      type: 'folder'
      id: string
      depth: number
      connectionId: string
      schema: string
      kind: ObjectKind
      expanded: boolean
      count?: string
    }
  | {
      type: 'object'
      id: string
      depth: number
      connectionId: string
      object: SchemaObject
      expandable: boolean
      expanded: boolean
    }
  | { type: 'column'; id: string; depth: number; column: ColumnInfo }
  | { type: 'status'; id: string; depth: number; status: 'loading' | 'error' | 'empty'; text: string }

export interface TreeInput {
  connections: ConnectionSummary[]
  sessions: Record<string, unknown>
  connecting: Record<string, boolean>
  connectErrors: Record<string, string>
  expanded: Record<string, boolean>
  schemas: Record<string, Load<{ name: string; isDefault: boolean; isSystem: boolean }[]>>
  objects: Record<string, Load<SchemaObject[]>>
  columns: Record<string, Load<ColumnInfo[]>>
  filter: string
  showSystem: boolean
}

const HAS_COLUMNS: ObjectKind[] = ['table', 'view', 'materialized_view']
const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)

/** Flattens the visible part of the explorer tree into rows for the virtualized list. */
export function buildTree(s: TreeInput): TreeRow[] {
  const rows: TreeRow[] = []
  const f = s.filter.trim().toLowerCase()
  const matches = (text: string): boolean => !f || text.toLowerCase().includes(f)

  // Status row for a lazily loaded child list; returns the items when ready.
  function loaded<T>(state: Load<T> | undefined, id: string, depth: number): T | undefined {
    if (!state || state.status === 'loading') {
      rows.push({ type: 'status', id: `${id}:loading`, depth, status: 'loading', text: 'Loading…' })
      return undefined
    }
    if (state.status === 'error') {
      rows.push({ type: 'status', id: `${id}:error`, depth, status: 'error', text: state.error })
      return undefined
    }
    return state.items
  }

  function addConnection(c: ConnectionSummary, depth: number): void {
    const id = key('c', c.id)
    const connected = Boolean(s.sessions[c.id])
    const expanded = connected && Boolean(s.expanded[id])
    rows.push({
      type: 'connection',
      id,
      depth,
      connection: c,
      expanded,
      connected,
      connecting: Boolean(s.connecting[c.id]),
      error: s.connectErrors[c.id]
    })
    if (!expanded) return

    const schemas = loaded(s.schemas[c.id], id, depth + 1)
    if (!schemas) return
    const visible = schemas.filter((x) => s.showSystem || !x.isSystem || x.isDefault)
    // The current/default schema first, like most DB tools.
    visible.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
    if (!visible.length)
      rows.push({ type: 'status', id: `${id}:empty`, depth: depth + 1, status: 'empty', text: 'No schemas' })

    for (const schema of visible) {
      const sid = key('s', c.id, schema.name)
      const sOpen = Boolean(s.expanded[sid])
      rows.push({
        type: 'schema',
        id: sid,
        depth: depth + 1,
        connectionId: c.id,
        schema: schema.name,
        isDefault: schema.isDefault,
        expanded: sOpen
      })
      if (!sOpen) continue
      for (const kind of ENGINES[c.engine].kinds) addFolder(c.id, schema.name, kind, depth + 2)
    }
  }

  function addFolder(connectionId: string, schema: string, kind: ObjectKind, depth: number): void {
    const id = key('k', connectionId, schema, kind)
    const state = s.objects[key(connectionId, schema, kind)]
    const open = Boolean(s.expanded[id])
    let count: string | undefined
    let items: SchemaObject[] | undefined
    if (state?.status === 'ready') {
      items = state.items.filter((o) => matches(o.name) || (o.table !== undefined && matches(o.table)))
      count = f ? `${items.length}/${state.items.length}` : String(state.items.length)
    }
    rows.push({ type: 'folder', id, depth, connectionId, schema, kind, expanded: open, count })
    if (!open) return
    if (!items) {
      loaded(state, id, depth + 1)
      return
    }
    if (!items.length) {
      rows.push({
        type: 'status',
        id: `${id}:empty`,
        depth: depth + 1,
        status: 'empty',
        text: f ? 'No matches' : 'None'
      })
    }
    for (const object of items) {
      const oid = key('o', connectionId, schema, kind, object.name, object.signature ?? '', object.table ?? '')
      const expandable = HAS_COLUMNS.includes(kind)
      const oOpen = expandable && Boolean(s.expanded[oid])
      rows.push({ type: 'object', id: oid, depth: depth + 1, connectionId, object, expandable, expanded: oOpen })
      if (!oOpen) continue
      const cols = loaded(s.columns[key(connectionId, schema, object.name)], oid, depth + 2)
      for (const column of cols ?? []) {
        rows.push({ type: 'column', id: key(oid, column.name), depth: depth + 2, column })
      }
    }
  }

  const groups = new Map<string, ConnectionSummary[]>()
  const ungrouped: ConnectionSummary[] = []
  for (const c of [...s.connections].sort(byName)) {
    // While filtering, keep connected connections so their objects can be searched.
    if (!matches(c.name) && !s.sessions[c.id]) continue
    if (c.group) groups.set(c.group, [...(groups.get(c.group) ?? []), c])
    else ungrouped.push(c)
  }
  for (const group of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    const id = key('g', group)
    // Groups start expanded; collapsing stores an explicit false.
    const open = s.expanded[id] !== false || Boolean(f)
    rows.push({ type: 'group', id, depth: 0, label: group, expanded: open })
    if (open) for (const c of groups.get(group) ?? []) addConnection(c, 1)
  }
  for (const c of ungrouped) addConnection(c, 0)
  return rows
}

export function rowLabel(row: TreeRow): string {
  switch (row.type) {
    case 'group':
      return row.label
    case 'connection':
      return row.connection.name
    case 'schema':
      return row.schema
    case 'folder':
      return KIND_LABELS[row.kind]
    case 'object':
      return row.object.name
    case 'column':
      return row.column.name
    case 'status':
      return row.text
  }
}
