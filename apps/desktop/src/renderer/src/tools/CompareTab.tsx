import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import {
  ArrowLeftRight,
  Check,
  Equal,
  GitCompareArrows,
  LoaderCircle,
  Minus,
  Pencil,
  Plus,
  TriangleAlert
} from 'lucide-react'
import { ENGINES, type Cell, type QueryColumn } from '@meridian/core'
import {
  compareData,
  compareSchemas,
  dataSyncScript,
  diffLines,
  scriptText,
  syncScript,
  type DataDiff,
  type DiffStatus,
  type ObjectDiff,
  type SchemaSnapshot
} from '@meridian/sql-tools'
import { call, message } from '../api'
import { useEditors } from '../editor/editors'
import { useStore } from '../store'
import { TaskProgressBar } from './ExportDialog'
import { clearTask, newTaskId } from './tasks'

interface Side {
  connectionId: string
  schema: string
}

interface DataResult {
  status: 'running' | 'ready' | 'error'
  error?: string
  taskIds?: [string, string]
  columns?: QueryColumn[]
  keyColumns?: number[]
  identity?: number[]
  diff?: DataDiff
  truncated?: boolean
}

interface CompareState {
  source: Side
  target: Side
  status: 'idle' | 'running' | 'ready' | 'error'
  error?: string
  taskIds?: [string, string]
  snapshots?: { source: SchemaSnapshot; target: SchemaSnapshot }
  diffs: ObjectDiff[]
  show: Record<DiffStatus, boolean>
  /** Objects checked for the sync script, by key. */
  checked: Record<string, boolean>
  focused?: string
  dropExtra: boolean
  data: Record<string, DataResult>
}

const useCompare = create<{ tabs: Record<string, CompareState> }>()(() => ({ tabs: {} }))
const patch = (id: string, p: Partial<CompareState> | ((s: CompareState) => Partial<CompareState>)): void =>
  useCompare.setState((s) => {
    const t = s.tabs[id]
    return t ? { tabs: { ...s.tabs, [id]: { ...t, ...(typeof p === 'function' ? p(t) : p) } } } : s
  })

const keyOf = (d: ObjectDiff): string => `${d.kind}\u0001${d.name}\u0001${d.signature ?? ''}`

const STATUS: Record<DiffStatus, { label: string; icon: typeof Plus; cls: string }> = {
  missing: { label: 'Missing in target', icon: Plus, cls: 'status-good' },
  extra: { label: 'Only in target', icon: Minus, cls: 'status-critical' },
  changed: { label: 'Different', icon: Pencil, cls: 'status-warning' },
  same: { label: 'Same', icon: Equal, cls: 'muted' }
}

async function withSession<T>(connectionId: string, fn: (sessionId: string) => Promise<T>): Promise<T> {
  const { sessionId } = await call('session:open', connectionId)
  try {
    return await fn(sessionId)
  } finally {
    void call('session:close', sessionId).catch(() => undefined)
  }
}

async function runCompare(id: string): Promise<void> {
  const t = useCompare.getState().tabs[id]
  if (!t || t.status === 'running') return
  const taskIds: [string, string] = [newTaskId(), newTaskId()]
  patch(id, { status: 'running', error: undefined, taskIds, diffs: [], data: {}, focused: undefined })
  try {
    const [source, target] = await Promise.all([
      withSession(t.source.connectionId, (sid) => call('tools:snapshot', sid, t.source.schema, taskIds[0])),
      withSession(t.target.connectionId, (sid) => call('tools:snapshot', sid, t.target.schema, taskIds[1]))
    ])
    const diffs = compareSchemas(source, target)
    patch(id, {
      status: 'ready',
      snapshots: { source, target },
      diffs,
      checked: Object.fromEntries(
        diffs.filter((d) => d.status === 'missing' || d.status === 'changed').map((d) => [keyOf(d), true])
      ),
      focused: diffs.find((d) => d.status !== 'same')
        ? keyOf(diffs.find((d) => d.status !== 'same') as ObjectDiff)
        : undefined
    })
  } catch (e) {
    patch(id, { status: 'error', error: message(e) })
  } finally {
    taskIds.forEach(clearTask)
  }
}

async function runDataCompare(id: string, d: ObjectDiff): Promise<void> {
  const t = useCompare.getState().tabs[id]
  const snaps = t?.snapshots
  if (!t || !snaps) return
  const k = keyOf(d)
  const a = snaps.source.tables.find((x) => x.name === d.name)
  const b = snaps.target.tables.find((x) => x.name.toLowerCase() === d.name.toLowerCase())
  const setData = (r: DataResult): void => patch(id, (s) => ({ data: { ...s.data, [k]: r } }))
  if (!a || !b) return
  const pk = a.details.constraints.find((c) => c.type === 'primary')
  const common = a.details.columns.filter((c) =>
    b.details.columns.some((x) => x.name.toLowerCase() === c.name.toLowerCase())
  )
  const keyColumns = (pk?.columns ?? []).map((n) => common.findIndex((c) => c.name === n))
  if (!pk || keyColumns.some((i) => i < 0)) {
    setData({ status: 'error', error: 'Data compare matches rows on the primary key; this table has none in common.' })
    return
  }
  const targetNames = common.map(
    (c) => b.details.columns.find((x) => x.name.toLowerCase() === c.name.toLowerCase())?.name ?? c.name
  )
  const taskIds: [string, string] = [newTaskId(), newTaskId()]
  setData({ status: 'running', taskIds })
  const LIMIT = 200_000
  try {
    const [src, tgt] = await Promise.all([
      withSession(t.source.connectionId, (sid) =>
        call(
          'tools:read-table',
          sid,
          t.source.schema,
          a.name,
          common.map((c) => c.name),
          pk.columns,
          LIMIT,
          taskIds[0]
        )
      ),
      withSession(t.target.connectionId, (sid) =>
        call(
          'tools:read-table',
          sid,
          t.target.schema,
          b.name,
          targetNames,
          keyColumns.map((i) => targetNames[i] as string),
          LIMIT,
          taskIds[1]
        )
      )
    ])
    setData({
      status: 'ready',
      columns: src.columns.map((c, i) => ({ ...c, name: targetNames[i] ?? c.name })),
      keyColumns,
      identity: common
        .map((_c, i) => (b.details.columns.find((x) => x.name === targetNames[i])?.identity ? i : -1))
        .filter((i) => i >= 0),
      diff: compareData(keyColumns, src.rows, tgt.rows),
      truncated: src.truncated || tgt.truncated
    })
  } catch (e) {
    setData({ status: 'error', error: message(e) })
  } finally {
    taskIds.forEach(clearTask)
  }
}

function openScript(connectionId: string, title: string, header: string[], statements: string[]): void {
  const c = useStore.getState().connections.find((x) => x.id === connectionId)
  if (!c) return
  const text = `${header.map((l) => `-- ${l}`).join('\n')}\n\n${scriptText(c.engine, statements)}`
  useEditors.getState().newEditor(connectionId, { text, title })
}

export function CompareTab({ tabId }: { tabId: string }): React.JSX.Element {
  const tab = useStore((s) => s.tabs.find((t) => t.id === tabId))
  const t = useCompare((s) => s.tabs[tabId])

  useEffect(() => {
    if (t || tab?.kind !== 'compare') return
    const side = { connectionId: tab.connectionId, schema: tab.schema }
    useCompare.setState((s) => ({
      tabs: {
        ...s.tabs,
        [tabId]: {
          source: side,
          target: side,
          status: 'idle',
          diffs: [],
          show: { missing: true, extra: true, changed: true, same: false },
          checked: {},
          dropExtra: false,
          data: {}
        }
      }
    }))
  }, [t, tab, tabId])

  if (!t) return <p className="muted pad">Loading…</p>
  const counts = { missing: 0, extra: 0, changed: 0, same: 0 }
  for (const d of t.diffs) counts[d.status]++
  const shown = t.diffs.filter((d) => t.show[d.status])
  const focused = t.diffs.find((d) => keyOf(d) === t.focused)
  const chosen = t.diffs.filter((d) => t.checked[keyOf(d)])
  const sameEngine = t.snapshots && t.snapshots.source.engine === t.snapshots.target.engine

  return (
    <div className="object-tab compare-tab">
      <header className="object-header">
        <GitCompareArrows size={22} className="muted" />
        <div>
          <h1>Compare schemas</h1>
          <div className="object-meta">
            <span>Find what the target lacks or has differently, and generate the script that brings it in line.</span>
          </div>
        </div>
      </header>
      <div className="compare-bar">
        <SidePicker label="Source" side={t.source} onChange={(source) => patch(tabId, { source })} />
        <button
          className="icon-button"
          title="Swap source and target"
          aria-label="Swap source and target"
          onClick={() => patch(tabId, { source: t.target, target: t.source })}
        >
          <ArrowLeftRight size={15} />
        </button>
        <SidePicker label="Target" side={t.target} onChange={(target) => patch(tabId, { target })} />
        <button className="primary" disabled={t.status === 'running'} onClick={() => void runCompare(tabId)}>
          {t.status === 'running' ? <LoaderCircle size={13} className="spin" /> : <GitCompareArrows size={13} />}{' '}
          Compare
        </button>
      </div>
      {t.status === 'running' && t.taskIds && (
        <div className="compare-progress">
          <TaskProgressBar taskId={t.taskIds[0]} unit="objects" />
          <TaskProgressBar taskId={t.taskIds[1]} unit="objects" />
        </div>
      )}
      {t.status === 'error' && (
        <p className="error-text pad" role="alert">
          <TriangleAlert size={13} /> {t.error}
        </p>
      )}
      {t.status === 'ready' && (
        <div className="compare-body">
          <div className="compare-list">
            <div className="compare-filters" role="group" aria-label="Show">
              {(Object.keys(STATUS) as DiffStatus[]).map((s) => {
                const Icon = STATUS[s].icon
                return (
                  <label key={s} className="toggle">
                    <input
                      type="checkbox"
                      checked={t.show[s]}
                      onChange={(e) => patch(tabId, { show: { ...t.show, [s]: e.target.checked } })}
                    />
                    <span className={STATUS[s].cls}>
                      <Icon size={12} aria-hidden="true" />
                    </span>
                    {STATUS[s].label} ({counts[s]})
                  </label>
                )
              })}
            </div>
            {[...t.snapshots!.source.errors, ...t.snapshots!.target.errors].map((e) => (
              <p key={e} className="error-text small">
                <TriangleAlert size={12} /> {e}
              </p>
            ))}
            <table className="grid compare-grid" aria-label="Differences">
              <thead>
                <tr>
                  <th>
                    <span className="sr-only">Include</span>
                  </th>
                  <th>Object</th>
                  <th>Type</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((d) => {
                  const k = keyOf(d)
                  const S = STATUS[d.status]
                  return (
                    <tr
                      key={k}
                      className={k === t.focused ? 'focused' : ''}
                      onClick={() => patch(tabId, { focused: k })}
                      data-object={d.name}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        {d.status !== 'same' && (
                          <input
                            type="checkbox"
                            aria-label={`Include ${d.name} in the sync script`}
                            checked={Boolean(t.checked[k])}
                            onChange={(e) => patch(tabId, { checked: { ...t.checked, [k]: e.target.checked } })}
                          />
                        )}
                      </td>
                      <td>
                        {d.name}
                        {d.signature ? <span className="muted"> ({d.signature})</span> : null}
                      </td>
                      <td className="muted">{d.kind.replace('_', ' ')}</td>
                      <td>
                        <span className={S.cls}>
                          <S.icon size={12} aria-hidden="true" />
                        </span>{' '}
                        {S.label}
                      </td>
                    </tr>
                  )
                })}
                {!shown.length && (
                  <tr>
                    <td colSpan={4} className="muted">
                      {t.diffs.length ? 'Nothing to show with these filters.' : 'Both schemas are empty.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <div className="compare-actions">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={t.dropExtra}
                  onChange={(e) => patch(tabId, { dropExtra: e.target.checked })}
                />
                Drop checked objects that exist only in the target
              </label>
              <button
                className="primary"
                disabled={!chosen.length || !sameEngine}
                title={
                  sameEngine
                    ? 'Open the script in a SQL editor on the target, to review and run'
                    : 'Both sides must be the same kind of database'
                }
                onClick={() => {
                  const snaps = t.snapshots!
                  const r = syncScript(snaps.source, snaps.target, chosen, { dropExtra: t.dropExtra })
                  const conn = (id: string): string =>
                    useStore.getState().connections.find((c) => c.id === id)?.name ?? ''
                  openScript(
                    t.target.connectionId,
                    `Sync ${t.target.schema}`,
                    [
                      `Makes ${conn(t.target.connectionId)} / ${t.target.schema} match ${conn(t.source.connectionId)} / ${t.source.schema}.`,
                      `${chosen.length} objects. Review the script before you run it.`
                    ],
                    r.statements
                  )
                }}
              >
                Generate sync script ({chosen.length})
              </button>
            </div>
          </div>
          <div className="compare-detail">
            {focused ? (
              <ObjectDetail tabId={tabId} d={focused} state={t} />
            ) : (
              <p className="muted pad">
                <Check size={13} /> Choose an object to see its differences.
              </p>
            )}
          </div>
        </div>
      )}
      {t.status === 'idle' && <p className="muted pad">Choose the two schemas and press Compare.</p>}
    </div>
  )
}

function SidePicker({
  label,
  side,
  onChange
}: {
  label: string
  side: Side
  onChange: (s: Side) => void
}): React.JSX.Element {
  const st = useStore()
  const connected = st.connections.filter((c) => st.sessions[c.id])
  const schemas = st.schemas[side.connectionId]
  useEffect(() => {
    if (st.sessions[side.connectionId] && !schemas) void st.loadSchemas(side.connectionId)
  }, [side.connectionId, schemas]) // eslint-disable-line react-hooks/exhaustive-deps
  const engine = st.connections.find((c) => c.id === side.connectionId)?.engine
  return (
    <fieldset className="side-picker">
      <legend>{label}</legend>
      <select
        aria-label={`${label} connection`}
        value={side.connectionId}
        onChange={(e) => onChange({ connectionId: e.target.value, schema: '' })}
      >
        {connected.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <select
        aria-label={`${label} ${engine ? ENGINES[engine].schemaNoun.toLowerCase() : 'schema'}`}
        value={side.schema}
        onChange={(e) => onChange({ ...side, schema: e.target.value })}
      >
        <option value="">Choose…</option>
        {(schemas?.status === 'ready' ? schemas.items : [])
          .filter((s) => !s.isSystem || s.name === side.schema)
          .map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
      </select>
    </fieldset>
  )
}

const cellText = (v: Cell | undefined): string => (v === null || v === undefined ? 'NULL' : String(v))

function ObjectDetail({ tabId, d, state }: { tabId: string; d: ObjectDiff; state: CompareState }): React.JSX.Element {
  const lines = useMemo(() => diffLines(d.targetDdl ?? '', d.sourceDdl ?? ''), [d])
  const data = state.data[keyOf(d)]
  const canCompareData = d.kind === 'table' && (d.status === 'changed' || d.status === 'same')
  return (
    <div className="object-detail">
      <h2>
        {d.kind.replace('_', ' ')} {d.name}
      </h2>
      {d.changes.length > 0 && d.kind === 'table' && (
        <ul className="change-list">
          {d.changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {canCompareData && (
        <div className="data-compare">
          <button onClick={() => void runDataCompare(tabId, d)} disabled={data?.status === 'running'}>
            Compare data
          </button>
          {data?.status === 'running' && data.taskIds && (
            <>
              <TaskProgressBar taskId={data.taskIds[0]} />
              <TaskProgressBar taskId={data.taskIds[1]} />
            </>
          )}
          {data?.status === 'error' && <p className="error-text">{data.error}</p>}
          {data?.status === 'ready' && data.diff && <DataSummary d={d} r={data} state={state} />}
        </div>
      )}
      <div className="ddl-diff" aria-label="Definition differences">
        <div className="muted small diff-legend">
          <span className="diff-remove">− target</span> <span className="diff-add">+ source</span>
        </div>
        <pre className="ddl" data-testid="ddl-diff">
          {lines.map((l, i) => (
            <div key={i} className={`diff-${l.kind}`}>
              {l.kind === 'add' ? '+ ' : l.kind === 'remove' ? '− ' : '  '}
              {l.text}
            </div>
          ))}
        </pre>
      </div>
    </div>
  )
}

function DataSummary({ d, r, state }: { d: ObjectDiff; r: DataResult; state: CompareState }): React.JSX.Element {
  const diff = r.diff as DataDiff
  const columns = r.columns ?? []
  const keys = r.keyColumns ?? []
  const changes = diff.missing.length + diff.extra.length + diff.changed.length
  const sample = [
    ...diff.missing
      .slice(0, 50)
      .map((row) => ({ kind: 'Missing in target', row, other: undefined as Cell[] | undefined, cols: [] as number[] })),
    ...diff.extra.slice(0, 50).map((row) => ({ kind: 'Only in target', row, other: undefined, cols: [] })),
    ...diff.changed.slice(0, 50).map((c) => ({ kind: 'Different', row: c.source, other: c.target, cols: c.columns }))
  ]
  return (
    <>
      <p role="status" data-testid="data-summary">
        {diff.same.toLocaleString()} identical, {diff.missing.length.toLocaleString()} missing in the target,{' '}
        {diff.extra.length.toLocaleString()} only in the target, {diff.changed.length.toLocaleString()} different.
        {r.truncated && ' Only the first 200,000 rows were compared.'}
      </p>
      {changes > 0 && (
        <>
          <div className="preview-scroll">
            <table className="grid" aria-label="Row differences">
              <thead>
                <tr>
                  <th>Row</th>
                  {columns.map((c) => (
                    <th key={c.name}>{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sample.map((s, i) => (
                  <tr key={i}>
                    <td className="muted">{s.kind}</td>
                    {columns.map((_, j) => (
                      <td key={j} className={s.cols.includes(j) ? 'cell-changed' : keys.includes(j) ? 'strong' : ''}>
                        {s.cols.includes(j) ? `${cellText(s.other?.[j])} → ${cellText(s.row[j])}` : cellText(s.row[j])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            onClick={() => {
              const target = state.snapshots!.target
              const name = target.tables.find((x) => x.name.toLowerCase() === d.name.toLowerCase())?.name ?? d.name
              const statements = dataSyncScript(target.engine, { schema: target.schema, name }, columns, keys, diff, {
                deleteExtra: true,
                identityColumns: r.identity
              })
              openScript(
                state.target.connectionId,
                `Sync rows of ${name}`,
                [`Makes the rows of ${target.schema}.${name} match the source. Review before you run it.`],
                statements
              )
            }}
          >
            Generate data sync script
          </button>
        </>
      )}
    </>
  )
}
