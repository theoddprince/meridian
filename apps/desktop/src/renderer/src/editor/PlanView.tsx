import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, ClipboardCopy, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { PlanNode } from '@meridian/core'
import { useStore } from '../store'
import type { PlanState } from './editors'

interface Row {
  key: string
  node: PlanNode
  depth: number
  hasChildren: boolean
  /** Share of the whole plan spent in this step alone (0–1), by time when measured, else by cost. */
  self: number | undefined
}

const fmt = (n: number | undefined, digits = 0): string =>
  n === undefined ? '' : n.toLocaleString(undefined, { maximumFractionDigits: digits })

/** The step's own share: its metric minus its children's (engines report totals including children). */
function selfShare(node: PlanNode, metric: (n: PlanNode) => number | undefined, total: number): number | undefined {
  const own = metric(node)
  if (own === undefined || total <= 0) return undefined
  const kids = node.children.reduce((a, c) => a + (metric(c) ?? 0), 0)
  return Math.max(0, Math.min(1, (own - kids) / total))
}

/** Actual rows 10× above or below the estimate (estimates are per loop) mislead the optimizer. */
function misestimated(n: PlanNode): boolean {
  if (n.actualRows === undefined || n.rows === undefined) return false
  const estimated = Math.max(n.rows * (n.loops ?? 1), 1)
  const actual = Math.max(n.actualRows, 1)
  return actual / estimated >= 10 || estimated / actual >= 10
}

export function PlanView({ plan }: { plan: PlanState }): React.JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [raw, setRaw] = useState(false)
  const notify = useStore((s) => s.notify)
  const result = plan.result

  const rows = useMemo((): Row[] => {
    if (!result) return []
    const timed = result.plans.some((p) => p.actualMs !== undefined)
    const metric = (n: PlanNode): number | undefined => (timed ? n.actualMs : n.cost)
    const total = result.plans.reduce((a, p) => a + (metric(p) ?? 0), 0)
    const out: Row[] = []
    const walk = (nodes: PlanNode[], depth: number, prefix: string): void =>
      nodes.forEach((node, i) => {
        const key = `${prefix}${i}`
        out.push({ key, node, depth, hasChildren: node.children.length > 0, self: selfShare(node, metric, total) })
        if (!collapsed.has(key)) walk(node.children, depth + 1, `${key}.`)
      })
    walk(result.plans, 0, '')
    return out
  }, [result, collapsed])

  if (plan.status === 'running') {
    return (
      <div className="plan-view">
        <p className="muted pad">
          <LoaderCircle size={13} className="spin" /> {plan.analyzed ? 'Running and measuring…' : 'Explaining…'}
        </p>
      </div>
    )
  }
  if (plan.status === 'error' || !result) {
    return (
      <div className="plan-view">
        <p className="error-text pad">
          <TriangleAlert size={13} /> {plan.error}
        </p>
      </div>
    )
  }

  const analyzed = result.analyzed
  const hasCost = rows.some((r) => r.node.cost !== undefined)
  const hasRows = rows.some((r) => r.node.rows !== undefined)
  const toggle = (key: string): void =>
    setCollapsed((c) => {
      const next = new Set(c)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  return (
    <div className="plan-view">
      <div className="grid-toolbar">
        <span className="plan-kind">{analyzed ? 'Actual plan' : 'Estimated plan'}</span>
        {result.note && <span className="muted small">{result.note}</span>}
        <span className="spacer" />
        <div className="segmented" role="group" aria-label="Plan view">
          <button aria-pressed={!raw} className={!raw ? 'active' : ''} onClick={() => setRaw(false)}>
            Tree
          </button>
          <button aria-pressed={raw} className={raw ? 'active' : ''} onClick={() => setRaw(true)}>
            Raw
          </button>
        </div>
        <button
          onClick={() => void navigator.clipboard.writeText(result.raw).then(() => notify('info', 'Copied the plan.'))}
          title="Copy the engine's own plan output"
        >
          <ClipboardCopy size={13} /> Copy
        </button>
      </div>
      {raw ? (
        <pre className="ddl plan-raw" data-testid="plan-raw">
          {result.raw}
        </pre>
      ) : (
        <div className="plan-scroll">
          <table className="plan-table" aria-label="Execution plan">
            <thead>
              <tr>
                <th>Operation</th>
                <th>Object</th>
                <th
                  className="num"
                  title={
                    analyzed
                      ? 'Share of the measured time spent in this step itself'
                      : 'Share of the estimated cost in this step itself'
                  }
                >
                  Self
                </th>
                {hasCost && <th className="num">Cost</th>}
                {hasRows && <th className="num">Est. rows</th>}
                {analyzed && (
                  <>
                    <th className="num" title="Rows produced, over all loops">
                      Actual rows
                    </th>
                    <th className="num">Loops</th>
                    <th className="num" title="Time in this step and its children, over all loops">
                      Time (ms)
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, node, depth, hasChildren, self }) => (
                <tr key={key} className={self !== undefined && self >= 0.3 ? 'hot' : ''}>
                  <td className="plan-op" style={{ paddingLeft: 6 + depth * 16 }}>
                    {hasChildren ? (
                      <button
                        className="icon-button twisty"
                        aria-label={collapsed.has(key) ? 'Expand' : 'Collapse'}
                        aria-expanded={!collapsed.has(key)}
                        onClick={() => toggle(key)}
                      >
                        {collapsed.has(key) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </button>
                    ) : (
                      <span className="twisty-space" />
                    )}
                    <div>
                      <span className="op-name">{node.operation}</span>
                      {node.details.map((d, i) => (
                        <div key={i} className="op-detail">
                          {d}
                        </div>
                      ))}
                    </div>
                  </td>
                  <td className="mono">{node.object ?? ''}</td>
                  <td className="num">
                    {self !== undefined && (
                      <span className="self-bar" title={`${(self * 100).toFixed(1)}%`}>
                        <span className="track">
                          <span className="fill" style={{ width: `${Math.max(2, self * 100)}%` }} />
                        </span>
                        <em>{(self * 100).toFixed(self < 0.1 ? 1 : 0)}%</em>
                      </span>
                    )}
                  </td>
                  {hasCost && <td className="num">{fmt(node.cost, 2)}</td>}
                  {hasRows && <td className="num">{fmt(node.rows, 1)}</td>}
                  {analyzed && (
                    <>
                      <td className="num">
                        {misestimated(node) && (
                          <TriangleAlert size={12} className="warn-icon" aria-label="Estimate off by 10× or more" />
                        )}{' '}
                        {fmt(node.actualRows)}
                      </td>
                      <td className="num">{fmt(node.loops)}</td>
                      <td className="num">{fmt(node.actualMs, 3)}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
