import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  CircleCheck,
  CircleX,
  FileCode2,
  Hourglass,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  Search,
  Table2,
  TriangleAlert,
  X
} from 'lucide-react'
import { ENVIRONMENTS, type EngineId, type ServerMetric, type ServerSession } from '@meridian/core'
import { EngineBadge } from '../components/icons'
import { useEditors } from '../editor/editors'
import { useStore, type Load } from '../store'
import { POLL_MS, seriesOf, useMonitor, WINDOW_MS, type MonitorView } from './monitor'

const VIEWS: [MonitorView, string][] = [
  ['dashboard', 'Dashboard'],
  ['sessions', 'Sessions'],
  ['locks', 'Locks'],
  ['top', 'Top SQL']
]

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toLocaleString(undefined, { maximumFractionDigits: n < 10 && i ? 1 : 0 })} ${units[i]}`
}

/** A metric value for display: rates get "/s", sizes their unit, large numbers a compact form. */
export function formatMetric(v: number, m: Pick<ServerMetric, 'unit' | 'kind'>): string {
  const rate = m.kind === 'counter' ? '/s' : ''
  if (m.unit === 'bytes') return `${bytes(v)}${rate}`
  if (Math.abs(v) < 10 && !Number.isInteger(v))
    return `${v.toLocaleString(undefined, { maximumFractionDigits: 1 })}${rate}`
  return `${compact.format(v)}${rate}`
}

function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

export function MonitorTab({ tabId }: { tabId: string }): React.JSX.Element {
  const t = useMonitor((s) => s.tabs[tabId])
  const connection = useStore((s) => s.connections.find((c) => c.id === t?.connectionId))
  useEffect(() => useMonitor.getState().init(tabId), [tabId])

  if (!t || !connection) {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading…
      </p>
    )
  }
  return (
    <div className="object-tab monitor-tab">
      <header className="object-header">
        <Activity size={22} className="muted" />
        <div>
          <h1>Server monitor</h1>
          <div className="object-meta">
            <span className="conn-chip">
              <span className="env-dot" style={{ background: ENVIRONMENTS[connection.environment].color }} />
              <EngineBadge engine={connection.engine} /> {connection.name}
            </span>
            {t.session.status === 'error' && (
              <span className="error-text">
                <CircleX size={13} /> {t.session.error}
              </span>
            )}
          </div>
        </div>
      </header>
      <div className="subtabs" role="tablist" aria-label="Monitor views">
        {VIEWS.map(([v, label]) => (
          <button
            key={v}
            role="tab"
            aria-selected={t.view === v}
            className={t.view === v ? 'active' : ''}
            onClick={() => useMonitor.getState().setView(tabId, v)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="object-body">
        {t.view === 'dashboard' && <Dashboard tabId={tabId} />}
        {t.view === 'sessions' && <SessionsView tabId={tabId} engine={connection.engine} />}
        {t.view === 'locks' && <LocksView tabId={tabId} />}
        {t.view === 'top' && <TopView tabId={tabId} connectionId={connection.id} />}
      </div>
    </div>
  )
}

// ---------- Dashboard ----------

function Dashboard({ tabId }: { tabId: string }): React.JSX.Element {
  const t = useMonitor((s) => s.tabs[tabId])
  const [table, setTable] = useState(false)
  // Poll while the dashboard is on screen.
  useEffect(() => {
    void useMonitor.getState().poll(tabId)
    const timer = setInterval(() => void useMonitor.getState().poll(tabId), POLL_MS)
    return () => clearInterval(timer)
  }, [tabId])
  if (!t) return <></>
  const series = t.metrics.map((m) => ({ m, points: seriesOf(t.samples, m) }))
  const now = t.samples[t.samples.length - 1]?.at ?? 0

  return (
    <div className="object-scroll dashboard">
      <div className="view-toolbar">
        <span className={`live-dot ${t.paused ? 'paused' : ''}`} aria-hidden="true" />
        <span className="muted">
          {t.paused ? 'Paused' : `Live · every ${POLL_MS / 1000} s`} · last {WINDOW_MS / 60_000} minutes · rates per
          second
        </span>
        <span className="spacer" />
        <button onClick={() => setTable(!table)} aria-pressed={table} title="Show the values as a table">
          <Table2 size={13} /> {table ? 'Charts' : 'Table'}
        </button>
        <button onClick={() => useMonitor.getState().setPaused(tabId, !t.paused)}>
          {t.paused ? <Play size={13} /> : <Pause size={13} />} {t.paused ? 'Resume' : 'Pause'}
        </button>
      </div>
      {t.metricsError && (
        <p className="error-text" role="alert">
          <TriangleAlert size={13} /> {t.metricsError}
        </p>
      )}
      {!t.metrics.length && !t.metricsError && (
        <p className="muted">
          <LoaderCircle size={13} className="spin" /> Reading server statistics…
        </p>
      )}
      {table ? (
        <table className="grid" aria-label="Server statistics">
          <thead>
            <tr>
              <th>Statistic</th>
              <th className="num">Now</th>
              <th className="num">Min</th>
              <th className="num">Max</th>
            </tr>
          </thead>
          <tbody>
            {series.map(({ m, points }) => {
              const values = points.map((p) => p.value)
              const last = values[values.length - 1]
              return (
                <tr key={m.key}>
                  <td>{m.label}</td>
                  <td className="num">{last === undefined ? '' : formatMetric(last, m)}</td>
                  <td className="num">{values.length ? formatMetric(Math.min(...values), m) : ''}</td>
                  <td className="num">{values.length ? formatMetric(Math.max(...values), m) : ''}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <div className="chart-grid">
          {series.map(({ m, points }) => (
            <MetricChart key={m.key} metric={m} points={points} now={now} />
          ))}
        </div>
      )}
    </div>
  )
}

const CHART_H = 92

/** "Nice" top of the y-axis: 1, 2 or 5 times a power of ten. */
function niceMax(v: number): number {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  return ([1, 2, 5, 10].find((f) => f * p >= v) ?? 10) * p
}

/** One statistic: its current value, and a line of the last minutes with a crosshair readout. */
function MetricChart({
  metric,
  points,
  now
}: {
  metric: ServerMetric
  points: { at: number; value: number }[]
  now: number
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(280)
  const [hover, setHover] = useState<number | null>(null)
  useEffect(() => {
    const el = host.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => e && setWidth(Math.max(120, Math.floor(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const last = points[points.length - 1]
  const max = niceMax(Math.max(0, ...points.map((p) => p.value)))
  const x0 = now - WINDOW_MS
  const x = (at: number): number => ((at - x0) / WINDOW_MS) * width
  const top = 14
  const y = (v: number): number => CHART_H - 1 - (v / max) * (CHART_H - 1 - top)
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.at).toFixed(1)},${y(p.value).toFixed(1)}`).join('')
  const first = points[0]
  const area =
    first && last ? `${line}L${x(last.at).toFixed(1)},${CHART_H - 1}L${x(first.at).toFixed(1)},${CHART_H - 1}Z` : ''
  const h = hover !== null ? points[hover] : undefined

  const nearest = (clientX: number): void => {
    const rect = host.current?.getBoundingClientRect()
    if (!rect || !points.length) return
    const at = x0 + ((clientX - rect.left) / width) * WINDOW_MS
    let best = 0
    points.forEach((p, i) => {
      if (Math.abs(p.at - at) < Math.abs((points[best] as { at: number }).at - at)) best = i
    })
    setHover(best)
  }

  return (
    <section className="chart-card" aria-label={metric.label}>
      <div className="stat">
        <span className="stat-label">{metric.label}</span>
        <span className="stat-value" data-testid={`metric-${metric.key}`}>
          {last ? formatMetric(last.value, metric) : '—'}
        </span>
      </div>
      <div
        ref={host}
        className="chart"
        tabIndex={0}
        role="img"
        aria-label={`${metric.label} over the last ${WINDOW_MS / 60_000} minutes${last ? `, now ${formatMetric(last.value, metric)}` : ''}`}
        onPointerMove={(e) => nearest(e.clientX)}
        onPointerLeave={() => setHover(null)}
        onBlur={() => setHover(null)}
        onKeyDown={(e) => {
          if (!points.length) return
          if (e.key === 'ArrowLeft') setHover((i) => Math.max(0, (i ?? points.length) - 1))
          else if (e.key === 'ArrowRight') setHover((i) => Math.min(points.length - 1, (i ?? points.length - 2) + 1))
          else return
          e.preventDefault()
        }}
      >
        <svg width={width} height={CHART_H} aria-hidden="true">
          <line className="chart-grid-line" x1={0} x2={width} y1={top + 0.5} y2={top + 0.5} />
          <line className="chart-axis" x1={0} x2={width} y1={CHART_H - 0.5} y2={CHART_H - 0.5} />
          <text className="chart-tick" x={2} y={top - 3}>
            {formatMetric(max, metric)}
          </text>
          {points.length > 1 && (
            <>
              <path className="chart-area" d={area} />
              <path className="chart-line" d={line} />
            </>
          )}
          {h && (
            <>
              <line className="chart-crosshair" x1={x(h.at)} x2={x(h.at)} y1={top} y2={CHART_H} />
              <circle className="chart-marker" cx={x(h.at)} cy={y(h.value)} r={4} />
            </>
          )}
        </svg>
        {h && (
          <div className="chart-tip" role="status" style={{ left: Math.min(Math.max(0, x(h.at) - 60), width - 120) }}>
            <strong>{formatMetric(h.value, metric)}</strong>
            <span>{new Date(h.at).toLocaleTimeString()}</span>
          </div>
        )}
      </div>
    </section>
  )
}

// ---------- Lists ----------

function ListLoad<T>({
  load,
  children
}: {
  load: Load<T> | null
  children: (items: T) => React.ReactNode
}): React.JSX.Element {
  if (!load || load.status === 'loading') {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading…
      </p>
    )
  }
  if (load.status === 'error') {
    return (
      <p className="error-text pad" role="alert">
        <TriangleAlert size={13} /> {load.error}
      </p>
    )
  }
  return <>{children(load.items)}</>
}

/** Refreshes a list every few seconds while it is shown, when auto-refresh is on. */
function useAutoRefresh(tabId: string, what: 'sessions' | 'locks'): void {
  const auto = useMonitor((s) => s.tabs[tabId]?.autoRefresh)
  useEffect(() => {
    if (!auto) return
    const timer = setInterval(() => void useMonitor.getState().refresh(tabId, what), 5000)
    return () => clearInterval(timer)
  }, [tabId, what, auto])
}

function ListToolbar({
  tabId,
  what,
  count,
  children
}: {
  tabId: string
  what: 'sessions' | 'locks' | 'top'
  count?: string
  children?: React.ReactNode
}): React.JSX.Element {
  const auto = useMonitor((s) => s.tabs[tabId]?.autoRefresh)
  return (
    <div className="view-toolbar">
      {children}
      {count && <span className="muted">{count}</span>}
      <span className="spacer" />
      {what !== 'top' && (
        <label className="toggle" title="Refresh every 5 seconds">
          <input
            type="checkbox"
            checked={Boolean(auto)}
            onChange={(e) => useMonitor.getState().setAutoRefresh(tabId, e.target.checked)}
          />
          Auto-refresh
        </label>
      )}
      <button onClick={() => void useMonitor.getState().refresh(tabId, what)}>
        <RefreshCw size={13} /> Refresh
      </button>
    </div>
  )
}

function SessionsView({ tabId, engine }: { tabId: string; engine: EngineId }): React.JSX.Element {
  const load = useMonitor((s) => s.tabs[tabId]?.sessions ?? null)
  const [filter, setFilter] = useState('')
  const [hideIdle, setHideIdle] = useState(false)
  const openDialog = useStore((s) => s.openDialog)
  useAutoRefresh(tabId, 'sessions')

  const all = useMemo(() => (load?.status === 'ready' ? load.items : []), [load])
  const blocking = useMemo(() => new Set(all.flatMap((s) => s.blockedBy)), [all])
  const shown = all.filter((s) => {
    if (hideIdle && /^(idle|sleeping|inactive)$/i.test(s.state ?? '') && !blocking.has(s.id)) return false
    const f = filter.trim().toLowerCase()
    return (
      !f || [s.id, s.user, s.database, s.program, s.client, s.state, s.sql].some((v) => v?.toLowerCase().includes(f))
    )
  })
  const kill = (s: ServerSession, what: 'query' | 'session'): void => void useMonitor.getState().kill(tabId, s, what)

  return (
    <div className="object-scroll">
      <ListToolbar
        tabId={tabId}
        what="sessions"
        count={load?.status === 'ready' ? `${shown.length} of ${all.length} sessions` : undefined}
      >
        <div className="grid-filter">
          <Search size={12} className="muted" />
          <input
            value={filter}
            placeholder="Filter sessions"
            aria-label="Filter sessions"
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button className="icon-button" aria-label="Clear filter" onClick={() => setFilter('')}>
              <X size={11} />
            </button>
          )}
        </div>
        <label className="toggle">
          <input type="checkbox" checked={hideIdle} onChange={(e) => setHideIdle(e.target.checked)} />
          Hide idle
        </label>
      </ListToolbar>
      <ListLoad load={load}>
        {() => (
          <table className="grid monitor-grid" aria-label="Sessions">
            <thead>
              <tr>
                <th>Session</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
                <th>User</th>
                <th>Database</th>
                <th>Program</th>
                <th>Client</th>
                <th>State</th>
                <th>Wait</th>
                <th className="num">For</th>
                <th>Blocked by</th>
                <th>SQL</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr
                  key={s.id}
                  data-session={s.id}
                  className={`${s.blockedBy.length ? 'blocked' : ''} ${blocking.has(s.id) ? 'blocker' : ''} ${s.current ? 'current' : ''}`}
                >
                  <td className="mono">
                    {s.id}
                    {s.current && <span className="tag">this monitor</span>}
                    {blocking.has(s.id) && <span className="tag status-serious">blocking</span>}
                  </td>
                  <td className="actions">
                    {!s.current && (
                      <>
                        {engine !== 'mssql' && (
                          <button onClick={() => kill(s, 'query')} title="Cancel the running statement">
                            Cancel
                          </button>
                        )}
                        <button className="danger-outline" onClick={() => kill(s, 'session')} title="End the session">
                          Kill
                        </button>
                      </>
                    )}
                  </td>
                  <td>{s.user}</td>
                  <td>{s.database}</td>
                  <td className="clip" title={s.program}>
                    {s.program}
                  </td>
                  <td>{s.client}</td>
                  <td>{s.state}</td>
                  <td className="clip" title={s.wait}>
                    {s.wait}
                  </td>
                  <td className="num">{duration(s.durationMs)}</td>
                  <td className="mono">
                    {s.blockedBy.length > 0 && (
                      <span className="status-warning">
                        <Hourglass size={12} aria-hidden="true" /> {s.blockedBy.join(', ')}
                      </span>
                    )}
                  </td>
                  <td className="mono clip sql-cell">
                    {s.sql && (
                      <button
                        className="link"
                        title={s.sql}
                        onClick={() => openDialog({ kind: 'value', title: `Session ${s.id}`, value: s.sql ?? '' })}
                      >
                        {s.sql.replace(/\s+/g, ' ').slice(0, 120)}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ListLoad>
    </div>
  )
}

function LocksView({ tabId }: { tabId: string }): React.JSX.Element {
  const load = useMonitor((s) => s.tabs[tabId]?.locks ?? null)
  useAutoRefresh(tabId, 'locks')
  const items = load?.status === 'ready' ? load.items : []
  const waiting = items.filter((l) => !l.granted).length
  return (
    <div className="object-scroll">
      <ListToolbar
        tabId={tabId}
        what="locks"
        count={
          load?.status === 'ready' ? `${items.length} locks held by other sessions, ${waiting} waiting` : undefined
        }
      />
      <ListLoad load={load}>
        {(locks) =>
          locks.length === 0 ? (
            <p className="muted">No other session holds a lock.</p>
          ) : (
            <table className="grid monitor-grid" aria-label="Locks">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Status</th>
                  <th>Object</th>
                  <th>Type</th>
                  <th>Mode</th>
                </tr>
              </thead>
              <tbody>
                {locks.map((l, i) => (
                  <tr key={i} className={l.granted ? '' : 'blocked'}>
                    <td className="mono">{l.sessionId}</td>
                    <td>
                      {l.granted ? (
                        <span className="status-good">
                          <CircleCheck size={12} aria-hidden="true" /> Granted
                        </span>
                      ) : (
                        <span className="status-warning">
                          <Hourglass size={12} aria-hidden="true" /> Waiting
                        </span>
                      )}
                    </td>
                    <td className="mono">{l.object}</td>
                    <td>{l.type}</td>
                    <td>{l.mode}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </ListLoad>
    </div>
  )
}

function TopView({ tabId, connectionId }: { tabId: string; connectionId: string }): React.JSX.Element {
  const load = useMonitor((s) => s.tabs[tabId]?.top ?? null)
  const fmt = (n: number | null, digits = 0): string =>
    n === null || !Number.isFinite(n) ? '' : n.toLocaleString(undefined, { maximumFractionDigits: digits })
  return (
    <div className="object-scroll">
      <ListToolbar tabId={tabId} what="top" count="Statements by total time since the server's statistics were reset" />
      <ListLoad load={load}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="muted">No statement statistics yet.</p>
          ) : (
            <table className="grid monitor-grid" aria-label="Top SQL">
              <thead>
                <tr>
                  <th>SQL</th>
                  <th className="num">Calls</th>
                  <th className="num">Total (ms)</th>
                  <th className="num">Mean (ms)</th>
                  <th className="num">Rows</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td className="mono clip sql-cell" title={r.sql}>
                      {r.sql.replace(/\s+/g, ' ').slice(0, 200)}
                    </td>
                    <td className="num">{fmt(r.calls)}</td>
                    <td className="num">{fmt(r.totalMs, 1)}</td>
                    <td className="num">{fmt(r.meanMs, 2)}</td>
                    <td className="num">{fmt(r.rows)}</td>
                    <td className="actions">
                      <button
                        title="Open in a new SQL editor"
                        aria-label="Open in SQL editor"
                        onClick={() => useEditors.getState().newEditor(connectionId, { text: r.sql })}
                      >
                        <FileCode2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </ListLoad>
    </div>
  )
}
