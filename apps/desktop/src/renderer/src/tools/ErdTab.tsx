import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { Download, KeyRound, LoaderCircle, Maximize, Network, RefreshCw, ZoomIn, ZoomOut } from 'lucide-react'
import type { TableDetails } from '@meridian/core'
import { call, message } from '../api'
import { useStore } from '../store'
import { openObjectAt } from '../objects/objects'

interface Box {
  name: string
  details: TableDetails
  x: number
  y: number
  w: number
  h: number
}

interface ErdState {
  status: 'loading' | 'ready' | 'error'
  error?: string
  done: number
  total: number
  boxes: Box[]
  view: { x: number; y: number; scale: number }
}

const useErd = create<{ tabs: Record<string, ErdState> }>()(() => ({ tabs: {} }))
const patch = (id: string, p: Partial<ErdState>): void =>
  useErd.setState((s) => (s.tabs[id] ? { tabs: { ...s.tabs, [id]: { ...(s.tabs[id] as ErdState), ...p } } } : s))

const HEADER = 28
const ROW = 20
const MAX_ROWS = 24
const CHAR = 7
const GAP_X = 80
const GAP_Y = 60

function boxSize(name: string, d: TableDetails): { w: number; h: number } {
  const shown = Math.min(d.columns.length, MAX_ROWS) + (d.columns.length > MAX_ROWS ? 1 : 0)
  const longest = Math.max(
    name.length + 2,
    ...d.columns.slice(0, MAX_ROWS).map((c) => c.name.length + Math.min(c.dataType.length, 22) + 5)
  )
  return { w: Math.min(340, Math.max(170, longest * CHAR + 28)), h: HEADER + shown * ROW + 6 }
}

/** Places related tables near each other: breadth-first from the most connected, row by row. */
function layout(tables: { name: string; details: TableDetails }[]): Box[] {
  const names = new Set(tables.map((t) => t.name))
  const links = new Map<string, Set<string>>(tables.map((t) => [t.name, new Set<string>()]))
  for (const t of tables) {
    for (const k of t.details.constraints) {
      if (k.type !== 'foreign' || !k.refTable || !names.has(k.refTable) || k.refTable === t.name) continue
      links.get(t.name)?.add(k.refTable)
      links.get(k.refTable)?.add(t.name)
    }
  }
  const order: string[] = []
  const seen = new Set<string>()
  const byDegree = [...tables].sort(
    (a, b) => (links.get(b.name)?.size ?? 0) - (links.get(a.name)?.size ?? 0) || a.name.localeCompare(b.name)
  )
  for (const start of byDegree) {
    if (seen.has(start.name)) continue
    const queue = [start.name]
    seen.add(start.name)
    while (queue.length) {
      const n = queue.shift() as string
      order.push(n)
      for (const m of [...(links.get(n) ?? [])].sort()) {
        if (!seen.has(m)) {
          seen.add(m)
          queue.push(m)
        }
      }
    }
  }
  const perRow = Math.max(1, Math.ceil(Math.sqrt(order.length * 1.6)))
  const boxes: Box[] = []
  let x = 40
  let y = 40
  let rowH = 0
  order.forEach((name, i) => {
    const t = tables.find((x2) => x2.name === name) as { name: string; details: TableDetails }
    const { w, h } = boxSize(name, t.details)
    if (i > 0 && i % perRow === 0) {
      x = 40
      y += rowH + GAP_Y
      rowH = 0
    }
    boxes.push({ name, details: t.details, x, y, w, h })
    x += w + GAP_X
    rowH = Math.max(rowH, h)
  })
  return boxes
}

async function load(tabId: string, connectionId: string, schema: string): Promise<void> {
  useErd.setState((s) => ({
    tabs: { ...s.tabs, [tabId]: { status: 'loading', done: 0, total: 0, boxes: [], view: { x: 0, y: 0, scale: 1 } } }
  }))
  try {
    const session = useStore.getState().sessions[connectionId]
    if (!session) throw new Error('Connect first.')
    const list = await call('meta:objects', session.sessionId, schema, 'table')
    patch(tabId, { total: list.length })
    const tables: { name: string; details: TableDetails }[] = []
    for (const t of list) {
      tables.push({ name: t.name, details: await call('meta:table', session.sessionId, schema, t.name) })
      patch(tabId, { done: tables.length })
    }
    patch(tabId, { status: 'ready', boxes: layout(tables) })
  } catch (e) {
    patch(tabId, { status: 'error', error: message(e) })
  }
}

/** Where an edge leaves or enters a box: the side facing the other box, at a column's row. */
function anchor(b: Box, row: number | null, towardsX: number): { x: number; y: number; dir: 1 | -1 } {
  const right = towardsX > b.x + b.w / 2
  const y = row === null || row >= MAX_ROWS ? b.y + HEADER / 2 : b.y + HEADER + row * ROW + ROW / 2
  return { x: right ? b.x + b.w : b.x, y, dir: right ? 1 : -1 }
}

export function ErdTab({ tabId }: { tabId: string }): React.JSX.Element {
  const tab = useStore((s) => s.tabs.find((t) => t.id === tabId))
  const t = useErd((s) => s.tabs[tabId])
  const svgRef = useRef<SVGSVGElement>(null)
  const drag = useRef<{ kind: 'pan' | 'box'; name?: string; x: number; y: number; ox: number; oy: number } | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const notify = useStore((s) => s.notify)
  const connectionId = tab && tab.kind === 'erd' ? tab.connectionId : ''
  const schema = tab && tab.kind === 'erd' ? tab.schema : ''

  useEffect(() => {
    if (!t && connectionId) void load(tabId, connectionId, schema)
  }, [t, tabId, connectionId, schema])

  const boxes = useMemo(() => t?.boxes ?? [], [t?.boxes])
  const byName = useMemo(() => new Map(boxes.map((b) => [b.name, b])), [boxes])
  const edges = useMemo(
    () =>
      boxes.flatMap((b) =>
        b.details.constraints
          .filter((k) => k.type === 'foreign' && k.refTable && byName.has(k.refTable))
          .map((k) => ({ from: b, to: byName.get(k.refTable as string) as Box, k }))
      ),
    [boxes, byName]
  )

  const fit = useCallback(() => {
    const svg = svgRef.current
    if (!svg || !boxes.length) return
    const minX = Math.min(...boxes.map((b) => b.x)) - 20
    const minY = Math.min(...boxes.map((b) => b.y)) - 20
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 20
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 20
    const { width, height } = svg.getBoundingClientRect()
    const scale = Math.min(1.5, Math.max(0.15, Math.min(width / (maxX - minX), height / (maxY - minY))))
    patch(tabId, { view: { scale, x: -minX * scale + (width - (maxX - minX) * scale) / 2, y: -minY * scale + 10 } })
  }, [boxes, tabId])

  useEffect(() => {
    if (t?.status === 'ready') fit()
    // Fit once, when the diagram is first laid out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t?.status])

  if (!t || t.status === 'loading') {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Reading tables{t?.total ? ` (${t.done} of ${t.total})` : ''}…
      </p>
    )
  }
  if (t.status === 'error') return <p className="error-text pad">{t.error}</p>
  const view = t.view

  const zoom = (factor: number, cx?: number, cy?: number): void => {
    const rect = svgRef.current?.getBoundingClientRect()
    const px = cx ?? (rect ? rect.width / 2 : 0)
    const py = cy ?? (rect ? rect.height / 2 : 0)
    const scale = Math.min(3, Math.max(0.1, view.scale * factor))
    const k = scale / view.scale
    patch(tabId, { view: { scale, x: px - (px - view.x) * k, y: py - (py - view.y) * k } })
  }

  const onPointerDown = (e: React.PointerEvent, name?: string): void => {
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture?.(e.pointerId)
    const b = name ? byName.get(name) : undefined
    drag.current = {
      kind: b ? 'box' : 'pan',
      name,
      x: e.clientX,
      y: e.clientY,
      ox: b ? b.x : view.x,
      oy: b ? b.y : view.y
    }
  }
  const onPointerMove = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (d.kind === 'pan') patch(tabId, { view: { ...view, x: d.ox + dx, y: d.oy + dy } })
    else {
      patch(tabId, {
        boxes: boxes.map((b) =>
          b.name === d.name ? { ...b, x: d.ox + dx / view.scale, y: d.oy + dy / view.scale } : b
        )
      })
    }
  }

  /** The diagram as a standalone SVG, with the theme's colours written in. */
  const exportSvg = (): string => {
    const svg = svgRef.current
    if (!svg) return ''
    const css = getComputedStyle(document.body)
    const minX = Math.min(...boxes.map((b) => b.x)) - 20
    const minY = Math.min(...boxes.map((b) => b.y)) - 20
    const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 20
    const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 20
    const content = (svg.querySelector('g.erd-content') as SVGGElement).innerHTML.replace(
      /var\((--[\w-]+)\)/g,
      (_m, v: string) => css.getPropertyValue(v).trim()
    )
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${maxX - minX} ${maxY - minY}" width="${maxX - minX}" height="${maxY - minY}" ` +
      `font-family="${css.getPropertyValue('--font').replaceAll('"', "'")}" font-size="12">` +
      `<rect x="${minX}" y="${minY}" width="${maxX - minX}" height="${maxY - minY}" fill="${css.getPropertyValue('--bg').trim()}"/>${content}</svg>`
    )
  }

  const save = async (format: 'svg' | 'png'): Promise<void> => {
    const path = await call('dialog:saveFile', {
      title: 'Export diagram',
      defaultPath: `${schema}-diagram.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }]
    })
    if (!path) return
    const svg = exportSvg()
    try {
      if (format === 'svg') await call('file:write', path, svg, 'utf8')
      else {
        const img = new Image()
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error('Could not render the diagram.'))
          img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
        })
        const canvas = document.createElement('canvas')
        canvas.width = img.width * 2
        canvas.height = img.height * 2
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
        ctx.scale(2, 2)
        ctx.drawImage(img, 0, 0)
        await call('file:write', path, canvas.toDataURL('image/png').split(',')[1] ?? '', 'base64')
      }
      notify('info', `Saved the diagram to ${path}.`)
    } catch (e) {
      notify('error', message(e))
    }
  }

  return (
    <div className="object-tab erd-tab">
      <div className="view-toolbar erd-toolbar">
        <Network size={15} className="muted" />
        <strong>{schema}</strong>
        <span className="muted">
          {boxes.length} tables, {edges.length} relationships · drag tables to arrange, drag the background to pan,
          scroll to zoom
        </span>
        <span className="spacer" />
        <button className="icon-button" aria-label="Zoom out" onClick={() => zoom(1 / 1.2)}>
          <ZoomOut size={14} />
        </button>
        <span className="muted small">{Math.round(view.scale * 100)}%</span>
        <button className="icon-button" aria-label="Zoom in" onClick={() => zoom(1.2)}>
          <ZoomIn size={14} />
        </button>
        <button onClick={fit} title="Fit the diagram to the window">
          <Maximize size={13} /> Fit
        </button>
        <button
          onClick={() => void load(tabId, connectionId, schema)}
          title="Read the tables again and lay them out afresh"
        >
          <RefreshCw size={13} /> Reload
        </button>
        <button onClick={() => void save('svg')}>
          <Download size={13} /> SVG
        </button>
        <button onClick={() => void save('png')}>
          <Download size={13} /> PNG
        </button>
      </div>
      <svg
        ref={svgRef}
        className="erd-canvas"
        role="img"
        aria-label={`Entity-relationship diagram of ${schema}`}
        onPointerDown={(e) => onPointerDown(e)}
        onPointerMove={onPointerMove}
        onPointerUp={() => (drag.current = null)}
        onWheel={(e) => {
          const rect = svgRef.current?.getBoundingClientRect()
          zoom(
            e.deltaY < 0 ? 1.1 : 1 / 1.1,
            rect ? e.clientX - rect.left : undefined,
            rect ? e.clientY - rect.top : undefined
          )
        }}
      >
        <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`} className="erd-content">
          {edges.map(({ from, to, k }, i) => {
            const col = from.details.columns.findIndex((c) => c.name === k.columns[0])
            const toCol = to.details.columns.findIndex((c) => c.name === k.refColumns?.[0])
            const a = anchor(from, col < 0 ? null : col, to.x + to.w / 2)
            const b = anchor(to, toCol < 0 ? null : toCol, from.x + from.w / 2)
            const bend = Math.max(40, Math.abs(b.x - a.x) / 2)
            const active = hover === from.name || hover === to.name
            const stroke = active ? 'var(--accent)' : 'var(--muted)'
            // Crow's foot (many) at the referencing table, a bar (one) at the referenced one.
            const fx = a.x + a.dir * 12
            return (
              <g key={i} className="erd-edge">
                <path
                  d={`M${a.x},${a.y} C${a.x + a.dir * bend},${a.y} ${b.x + b.dir * bend},${b.y} ${b.x},${b.y}`}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={active ? 2 : 1.25}
                >
                  <title>{`${from.name} (${k.columns.join(', ')}) → ${to.name} (${(k.refColumns ?? []).join(', ')})`}</title>
                </path>
                <path
                  d={`M${fx},${a.y} L${a.x},${a.y - 6} M${fx},${a.y} L${a.x},${a.y + 6} M${fx},${a.y} L${a.x},${a.y}`}
                  stroke={stroke}
                  strokeWidth={1.25}
                  fill="none"
                />
                <path
                  d={`M${b.x + b.dir * 8},${b.y - 6} L${b.x + b.dir * 8},${b.y + 6}`}
                  stroke={stroke}
                  strokeWidth={1.25}
                />
              </g>
            )
          })}
          {boxes.map((b) => {
            const fkCols = new Set(b.details.constraints.filter((k) => k.type === 'foreign').flatMap((k) => k.columns))
            const pkCols = new Set(b.details.constraints.filter((k) => k.type === 'primary').flatMap((k) => k.columns))
            return (
              <g
                key={b.name}
                className="erd-box"
                data-table={b.name}
                transform={`translate(${b.x} ${b.y})`}
                onPointerDown={(e) => onPointerDown(e, b.name)}
                onPointerEnter={() => setHover(b.name)}
                onPointerLeave={() => setHover(null)}
                onDoubleClick={() => openObjectAt(connectionId, { schema, name: b.name, kind: 'table' }, 'columns')}
              >
                <rect
                  width={b.w}
                  height={b.h}
                  rx={6}
                  fill="var(--panel)"
                  stroke={hover === b.name ? 'var(--accent)' : 'var(--border)'}
                  strokeWidth={hover === b.name ? 2 : 1}
                />
                <path
                  d={`M0,6 a6,6 0 0 1 6,-6 h${b.w - 12} a6,6 0 0 1 6,6 v${HEADER - 6} h-${b.w} z`}
                  fill="var(--accent-soft)"
                />
                <text x={10} y={18} fontWeight={600} fill="var(--text)">
                  {b.name}
                </text>
                {b.details.columns.slice(0, MAX_ROWS).map((c, i) => (
                  <g key={c.name} transform={`translate(0 ${HEADER + i * ROW})`}>
                    <text x={10} y={14} fill="var(--text)" fontWeight={pkCols.has(c.name) ? 600 : 400}>
                      {pkCols.has(c.name) ? '🔑 ' : fkCols.has(c.name) ? '↗ ' : ''}
                      {c.name}
                    </text>
                    <text x={b.w - 10} y={14} textAnchor="end" fill="var(--muted)" fontSize={11}>
                      {c.dataType.length > 22 ? `${c.dataType.slice(0, 21)}…` : c.dataType}
                      {c.nullable ? '' : ' *'}
                    </text>
                  </g>
                ))}
                {b.details.columns.length > MAX_ROWS && (
                  <text x={10} y={HEADER + MAX_ROWS * ROW + 14} fill="var(--muted)" fontSize={11}>
                    + {b.details.columns.length - MAX_ROWS} more columns
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
      <div className="erd-legend muted small">
        <KeyRound size={11} /> primary key · ↗ foreign key · * NOT NULL · double-click a table to open it
      </div>
    </div>
  )
}
