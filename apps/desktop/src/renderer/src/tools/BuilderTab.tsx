import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { FileCode2, Link2, Play, Plus, Search, Trash2, X } from 'lucide-react'
import type { TableDetails } from '@meridian/core'
import {
  aliasFor,
  buildQuery,
  OPS_WITHOUT_VALUE,
  type Aggregate,
  type FilterOp,
  type JoinType,
  type QueryModel
} from '@meridian/sql-tools'
import { call, message } from '../api'
import { useEditors } from '../editor/editors'
import { key, useStore } from '../store'

interface BuilderState {
  model: QueryModel
  details: Record<string, TableDetails>
  error?: string
}

const empty = (): BuilderState => ({
  model: { tables: [], joins: [], columns: [], filters: [], sorts: [], distinct: false, limit: 100 },
  details: {}
})

export const useBuilder = create<{ tabs: Record<string, BuilderState> }>()(() => ({ tabs: {} }))
const update = (id: string, fn: (s: BuilderState) => BuilderState): void =>
  useBuilder.setState((s) => ({ tabs: { ...s.tabs, [id]: fn(s.tabs[id] ?? empty()) } }))
const updateModel = (id: string, fn: (m: QueryModel) => QueryModel): void =>
  update(id, (s) => ({ ...s, model: fn(s.model) }))

const OPS: FilterOp[] = ['=', '<>', '<', '<=', '>', '>=', 'LIKE', 'NOT LIKE', 'IN', 'IS NULL', 'IS NOT NULL']
const AGGREGATES: Aggregate[] = ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']
let seq = 0

/** Adds a table, joined through a foreign key to a table already in the query when there is one. */
async function addTable(tabId: string, connectionId: string, schema: string, name: string): Promise<void> {
  const st = useStore.getState()
  const session = st.sessions[connectionId]
  const engine = st.connections.find((c) => c.id === connectionId)?.engine
  if (!session || !engine) return
  let details = useBuilder.getState().tabs[tabId]?.details[name]
  try {
    details ??= await call('meta:table', session.sessionId, schema, name)
  } catch (e) {
    update(tabId, (s) => ({ ...s, error: message(e) }))
    return
  }
  const d = details
  update(tabId, (s) => {
    const m = s.model
    const id = `t${++seq}`
    let alias = aliasFor(
      name,
      m.tables.map((t) => t.alias)
    )
    if (engine === 'oracle') alias = alias.toUpperCase()
    const tables = [...m.tables, { id, schema, name, alias }]
    // A foreign key from the new table to one already there, or from one already there to it.
    const joins = [...m.joins]
    for (const t of m.tables) {
      const other = s.details[t.name]
      const out = d.constraints.find((k) => k.type === 'foreign' && k.refTable === t.name)
      const into = other?.constraints.find((k) => k.type === 'foreign' && k.refTable === name)
      if (out) {
        joins.push({
          left: t.id,
          right: id,
          type: 'INNER',
          on: out.columns.map((c, i) => ({ left: out.refColumns?.[i] ?? c, right: c }))
        })
        break
      }
      if (into) {
        joins.push({
          left: t.id,
          right: id,
          type: 'INNER',
          on: into.columns.map((c, i) => ({ left: c, right: into.refColumns?.[i] ?? c }))
        })
        break
      }
    }
    return { ...s, error: undefined, details: { ...s.details, [name]: d }, model: { ...m, tables, joins } }
  })
}

export function BuilderTab({ tabId }: { tabId: string }): React.JSX.Element {
  const tab = useStore((s) => s.tabs.find((t) => t.id === tabId))
  const connectionId = tab && tab.kind === 'builder' ? tab.connectionId : ''
  const schema = tab && tab.kind === 'builder' ? tab.schema : ''
  const st = useStore()
  const engine = st.connections.find((c) => c.id === connectionId)?.engine ?? 'sqlite'
  const state = useBuilder((s) => s.tabs[tabId]) ?? empty()
  const m = state.model
  const [filter, setFilter] = useState('')
  const tables = st.objects[key(connectionId, schema, 'table')]
  const views = st.objects[key(connectionId, schema, 'view')]

  useEffect(() => {
    if (!tables) void st.loadObjects(connectionId, schema, 'table')
    if (!views && st.connections.find((c) => c.id === connectionId)) void st.loadObjects(connectionId, schema, 'view')
  }, [tables, views, connectionId, schema]) // eslint-disable-line react-hooks/exhaustive-deps

  const sql = useMemo(() => buildQuery(engine, m), [engine, m])
  const available = [
    ...(tables?.status === 'ready' ? tables.items : []),
    ...(views?.status === 'ready' ? views.items : [])
  ].filter((o) => !filter || o.name.toLowerCase().includes(filter.toLowerCase()))
  const columnsOf = (tableId: string): string[] => {
    const t = m.tables.find((x) => x.id === tableId)
    return t ? (state.details[t.name]?.columns.map((c) => c.name) ?? []) : []
  }
  const allColumns = m.tables.flatMap((t) =>
    columnsOf(t.id).map((c) => ({ table: t.id, column: c, label: `${t.alias}.${c}` }))
  )
  const isChecked = (table: string, column: string): boolean =>
    m.columns.some((c) => c.table === table && c.column === column)
  const toggleColumn = (table: string, column: string): void =>
    updateModel(tabId, (mm) => ({
      ...mm,
      columns: isChecked(table, column)
        ? mm.columns.filter((c) => !(c.table === table && c.column === column))
        : [...mm.columns, { table, column }]
    }))
  const removeTable = (id: string): void =>
    updateModel(tabId, (mm) => ({
      ...mm,
      tables: mm.tables.filter((t) => t.id !== id),
      joins: mm.joins.filter((j) => j.left !== id && j.right !== id),
      columns: mm.columns.filter((c) => c.table !== id),
      filters: mm.filters.filter((f) => f.table !== id),
      sorts: mm.sorts.filter((s) => s.table !== id)
    }))
  const ref = (v: string): { table: string; column: string } => {
    const [table, column] = v.split('\u0001')
    return { table: table ?? '', column: column ?? '' }
  }
  const alias = (id: string): string => m.tables.find((t) => t.id === id)?.alias ?? '?'

  const open = (run: boolean): void => {
    const id = useEditors.getState().newEditor(connectionId, { text: `${sql}\n`, title: 'Query' })
    if (run) void useEditors.getState().run(id, 'script')
  }

  return (
    <div className="builder">
      <aside className="builder-tables" aria-label="Tables">
        <div className="grid-filter">
          <Search size={12} className="muted" />
          <input
            value={filter}
            placeholder={`Tables in ${schema}`}
            aria-label="Filter tables"
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        <ul>
          {available.map((o) => (
            <li key={`${o.kind}${o.name}`}>
              <button
                className="link"
                onClick={() => void addTable(tabId, connectionId, schema, o.name)}
                title={`Add ${o.name} to the query`}
              >
                <Plus size={12} /> {o.name}
                {o.kind === 'view' && <span className="tag">view</span>}
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <div className="builder-main">
        {state.error && <p className="error-text">{state.error}</p>}
        {!m.tables.length && (
          <p className="muted pad">Add tables from the list. Tables related by foreign keys are joined for you.</p>
        )}
        <div className="builder-cards">
          {m.tables.map((t) => (
            <section key={t.id} className="builder-card" aria-label={`Table ${t.name}`}>
              <header>
                <strong>{t.name}</strong> <span className="muted">{t.alias}</span>
                <span className="spacer" />
                <button className="icon-button" aria-label={`Remove ${t.name}`} onClick={() => removeTable(t.id)}>
                  <X size={12} />
                </button>
              </header>
              <label className="toggle">
                <input type="checkbox" checked={isChecked(t.id, '*')} onChange={() => toggleColumn(t.id, '*')} />
                <em>all columns</em>
              </label>
              {columnsOf(t.id).map((c) => (
                <label key={c} className="toggle">
                  <input
                    type="checkbox"
                    checked={isChecked(t.id, c)}
                    onChange={() => toggleColumn(t.id, c)}
                    aria-label={`${t.name}.${c}`}
                  />
                  {c}
                </label>
              ))}
            </section>
          ))}
        </div>

        {m.joins.length > 0 && (
          <section className="builder-section" aria-label="Joins">
            <h2>Joins</h2>
            {m.joins.map((j, i) => (
              <div key={i} className="builder-row">
                <Link2 size={13} className="muted" />
                <span className="mono">{alias(j.left)}</span>
                <select
                  value={j.type}
                  aria-label="Join type"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      joins: mm.joins.map((x, k) => (k === i ? { ...x, type: e.target.value as JoinType } : x))
                    }))
                  }
                >
                  {(['INNER', 'LEFT', 'RIGHT', 'FULL'] as JoinType[]).map((x) => (
                    <option key={x} value={x}>
                      {x} JOIN
                    </option>
                  ))}
                </select>
                <span className="mono">{alias(j.right)}</span>
                <span className="muted">on</span>
                <span className="mono">
                  {j.on.map((p) => `${alias(j.left)}.${p.left} = ${alias(j.right)}.${p.right}`).join(' AND ')}
                </span>
                <button
                  className="icon-button"
                  aria-label="Remove join"
                  onClick={() => updateModel(tabId, (mm) => ({ ...mm, joins: mm.joins.filter((_, k) => k !== i) }))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </section>
        )}

        {m.columns.length > 0 && (
          <section className="builder-section" aria-label="Selected columns">
            <h2>Columns</h2>
            {m.columns.map((c, i) => (
              <div key={`${c.table}${c.column}`} className="builder-row">
                <span className="mono">
                  {alias(c.table)}.{c.column}
                </span>
                {c.column !== '*' && (
                  <>
                    <select
                      value={c.aggregate ?? ''}
                      aria-label={`Aggregate of ${c.column}`}
                      onChange={(e) =>
                        updateModel(tabId, (mm) => ({
                          ...mm,
                          columns: mm.columns.map((x, k) =>
                            k === i ? { ...x, aggregate: (e.target.value || undefined) as Aggregate | undefined } : x
                          )
                        }))
                      }
                    >
                      <option value="">value</option>
                      {AGGREGATES.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                    <input
                      placeholder="alias"
                      value={c.alias ?? ''}
                      aria-label={`Alias of ${c.column}`}
                      onChange={(e) =>
                        updateModel(tabId, (mm) => ({
                          ...mm,
                          columns: mm.columns.map((x, k) => (k === i ? { ...x, alias: e.target.value } : x))
                        }))
                      }
                    />
                  </>
                )}
              </div>
            ))}
          </section>
        )}

        {m.tables.length > 0 && (
          <section className="builder-section" aria-label="Filters">
            <h2>
              Filters
              <button
                className="icon-button"
                aria-label="Add filter"
                disabled={!allColumns.length}
                onClick={() =>
                  updateModel(tabId, (mm) => ({
                    ...mm,
                    filters: [
                      ...mm.filters,
                      { table: allColumns[0]?.table ?? '', column: allColumns[0]?.column ?? '', op: '=', value: '' }
                    ]
                  }))
                }
              >
                <Plus size={13} />
              </button>
            </h2>
            {m.filters.map((f, i) => (
              <div key={i} className="builder-row">
                <select
                  value={`${f.table}\u0001${f.column}`}
                  aria-label="Filter column"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      filters: mm.filters.map((x, k) => (k === i ? { ...x, ...ref(e.target.value) } : x))
                    }))
                  }
                >
                  {allColumns.map((c) => (
                    <option key={c.label} value={`${c.table}\u0001${c.column}`}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <select
                  value={f.op}
                  aria-label="Filter operator"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      filters: mm.filters.map((x, k) => (k === i ? { ...x, op: e.target.value as FilterOp } : x))
                    }))
                  }
                >
                  {OPS.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
                {!OPS_WITHOUT_VALUE.includes(f.op) && (
                  <input
                    value={f.value}
                    aria-label="Filter value"
                    placeholder={f.op === 'IN' ? 'a, b, c' : f.op.includes('LIKE') ? '%text%' : 'value'}
                    onChange={(e) =>
                      updateModel(tabId, (mm) => ({
                        ...mm,
                        filters: mm.filters.map((x, k) => (k === i ? { ...x, value: e.target.value } : x))
                      }))
                    }
                  />
                )}
                <button
                  className="icon-button"
                  aria-label="Remove filter"
                  onClick={() => updateModel(tabId, (mm) => ({ ...mm, filters: mm.filters.filter((_, k) => k !== i) }))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </section>
        )}

        {m.tables.length > 0 && (
          <section className="builder-section" aria-label="Sort and limit">
            <h2>
              Sort
              <button
                className="icon-button"
                aria-label="Add sort"
                disabled={!allColumns.length}
                onClick={() =>
                  updateModel(tabId, (mm) => ({
                    ...mm,
                    sorts: [
                      ...mm.sorts,
                      { table: allColumns[0]?.table ?? '', column: allColumns[0]?.column ?? '', dir: 'ASC' }
                    ]
                  }))
                }
              >
                <Plus size={13} />
              </button>
            </h2>
            {m.sorts.map((s, i) => (
              <div key={i} className="builder-row">
                <select
                  value={`${s.table}\u0001${s.column}`}
                  aria-label="Sort column"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      sorts: mm.sorts.map((x, k) => (k === i ? { ...x, ...ref(e.target.value) } : x))
                    }))
                  }
                >
                  {allColumns.map((c) => (
                    <option key={c.label} value={`${c.table}\u0001${c.column}`}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <select
                  value={s.dir}
                  aria-label="Sort direction"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      sorts: mm.sorts.map((x, k) => (k === i ? { ...x, dir: e.target.value as 'ASC' | 'DESC' } : x))
                    }))
                  }
                >
                  <option value="ASC">ascending</option>
                  <option value="DESC">descending</option>
                </select>
                <button
                  className="icon-button"
                  aria-label="Remove sort"
                  onClick={() => updateModel(tabId, (mm) => ({ ...mm, sorts: mm.sorts.filter((_, k) => k !== i) }))}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            <div className="builder-row">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={m.distinct}
                  onChange={(e) => updateModel(tabId, (mm) => ({ ...mm, distinct: e.target.checked }))}
                />
                Distinct rows
              </label>
              <label className="toggle">
                Limit
                <input
                  type="number"
                  min={0}
                  value={m.limit ?? ''}
                  aria-label="Row limit"
                  className="limit-input"
                  onChange={(e) =>
                    updateModel(tabId, (mm) => ({
                      ...mm,
                      limit: e.target.value ? Math.max(0, Number(e.target.value)) || undefined : undefined
                    }))
                  }
                />
              </label>
            </div>
          </section>
        )}
      </div>
      <section className="builder-sql" aria-label="SQL">
        <div className="view-toolbar">
          <strong>SQL</strong>
          <span className="spacer" />
          <button disabled={!sql} onClick={() => open(false)} title="Open the query in a new SQL editor">
            <FileCode2 size={13} /> Open in editor
          </button>
          <button
            className="primary"
            disabled={!sql}
            onClick={() => open(true)}
            title="Open the query in a new SQL editor and run it"
          >
            <Play size={13} /> Run
          </button>
        </div>
        <pre className="ddl" data-testid="builder-sql">
          {sql || '-- add a table to start'}
        </pre>
      </section>
    </div>
  )
}
