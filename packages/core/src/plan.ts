/**
 * Execution plans from every engine, turned into one tree shape the UI can show. Pure TypeScript:
 * each parser takes the engine's own output (JSON, text, XML or plan-table rows).
 */

export interface PlanNode {
  operation: string
  /** The table, index or other object the step reads. */
  object?: string
  /** Conditions, sort keys and other detail lines. */
  details: string[]
  /** The engine's cost estimate for this step and everything under it. */
  cost?: number
  /** Estimated rows. */
  rows?: number
  /** Rows actually produced, summed over all loops. */
  actualRows?: number
  /** Time actually spent in this step and its children, summed over all loops (ms). */
  actualMs?: number
  loops?: number
  children: PlanNode[]
}

export interface ExplainResult {
  plans: PlanNode[]
  /** The engine's own output, for the Raw view. */
  raw: string
  analyzed: boolean
  note?: string
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

// ---------- PostgreSQL: EXPLAIN (FORMAT JSON) ----------

type PgNode = Record<string, unknown> & { Plans?: PgNode[] }

const PG_DETAILS = [
  'Index Cond',
  'Recheck Cond',
  'Hash Cond',
  'Merge Cond',
  'Join Filter',
  'Filter',
  'Sort Key',
  'Group Key',
  'Rows Removed by Filter',
  'Rows Removed by Join Filter',
  'Sort Method',
  'Subplan Name',
  'CTE Name',
  'Function Name'
]

function pgNode(n: PgNode): PlanNode {
  // ModifyTable is shown as PostgreSQL's text format does: "Insert", "Update", "Delete", "Merge".
  const type =
    n['Node Type'] === 'ModifyTable' && n['Operation'] ? String(n['Operation']) : String(n['Node Type'] ?? '?')
  const join = n['Join Type'] && n['Join Type'] !== 'Inner' ? ` (${String(n['Join Type'])})` : ''
  const strategy =
    type === 'Aggregate' && n['Strategy'] && n['Strategy'] !== 'Plain' ? ` (${String(n['Strategy'])})` : ''
  const relation = n['Relation Name']
    ? `${n['Schema'] ? `${String(n['Schema'])}.` : ''}${String(n['Relation Name'])}${
        n['Alias'] && n['Alias'] !== n['Relation Name'] ? ` ${String(n['Alias'])}` : ''
      }`
    : undefined
  const index = n['Index Name'] ? String(n['Index Name']) : undefined
  const loops = num(n['Actual Loops'])
  const perLoopRows = num(n['Actual Rows'])
  const perLoopMs = num(n['Actual Total Time'])
  return {
    operation: `${type}${join}${strategy}`,
    object: relation && index ? `${relation} using ${index}` : (relation ?? index),
    details: PG_DETAILS.filter((k) => n[k] !== undefined).map((k) => {
      const v = n[k]
      return `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`
    }),
    cost: num(n['Total Cost']),
    rows: num(n['Plan Rows']),
    // PostgreSQL reports actual rows and time per loop.
    actualRows: perLoopRows !== undefined ? perLoopRows * (loops ?? 1) : undefined,
    actualMs: perLoopMs !== undefined ? perLoopMs * (loops ?? 1) : undefined,
    loops,
    children: (n.Plans ?? []).map(pgNode)
  }
}

export function postgresPlan(json: unknown): PlanNode[] {
  const top = (typeof json === 'string' ? JSON.parse(json) : json) as { Plan: PgNode }[]
  return top.map((t) => pgNode(t.Plan))
}

// ---------- MySQL: EXPLAIN FORMAT=TREE and EXPLAIN ANALYZE ----------

const TREE_LINE =
  /^(\s*)-> (.*?)(?:\s+\(cost=([\d.e+-]+)(?:\.\.([\d.e+-]+))?\s+rows=([\d.e+-]+)\))?(?:\s+\(actual time=([\d.e+-]+)\.\.([\d.e+-]+) rows=([\d.e+-]+) loops=(\d+)\))?(?:\s+\(never executed\))?\s*$/

export function mysqlTreePlan(text: string): PlanNode[] {
  const roots: PlanNode[] = []
  const stack: { indent: number; node: PlanNode }[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = TREE_LINE.exec(line)
    if (!m) {
      // A wrapped condition: it belongs to the step above.
      stack[stack.length - 1]?.node.details.push(line.trim())
      continue
    }
    const [, ws, op, c1, c2, rows, , tLast, aRows, loops] = m
    const indent = (ws ?? '').length
    const operation = (op ?? '').trim()
    const obj = /\bon (`?[\w$.]+`?)(?: using (`?[\w$]+`?))?/.exec(operation)
    const nLoops = num(loops)
    const node: PlanNode = {
      operation,
      object: obj ? `${obj[1]}${obj[2] ? ` using ${obj[2]}` : ''}`.replaceAll('`', '') : undefined,
      details: [],
      cost: num(c2 ?? c1),
      rows: num(rows),
      actualRows: num(aRows) !== undefined ? (num(aRows) as number) * (nLoops ?? 1) : undefined,
      actualMs: num(tLast) !== undefined ? (num(tLast) as number) * (nLoops ?? 1) : undefined,
      loops: nLoops,
      children: []
    }
    while (stack.length && (stack[stack.length - 1] as { indent: number }).indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) parent.node.children.push(node)
    else roots.push(node)
    stack.push({ indent, node })
  }
  return roots
}

// ---------- MySQL / MariaDB: EXPLAIN FORMAT=JSON (fallback where TREE is missing) ----------

const MYSQL_SCALARS = ['access_type', 'key', 'possible_keys', 'used_key_parts', 'ref', 'attached_condition', 'filtered']

function mysqlJsonNode(name: string, v: Record<string, unknown>): PlanNode {
  const children: PlanNode[] = []
  const details: string[] = []
  for (const [k, x] of Object.entries(v)) {
    if (Array.isArray(x) && x.some((e) => e && typeof e === 'object')) {
      for (const e of x) {
        if (!e || typeof e !== 'object') continue
        // nested_loop: [{ table: {…} }, …]
        const entries = Object.entries(e as Record<string, unknown>)
        if (
          entries.length === 1 &&
          entries[0]?.[1] &&
          typeof entries[0][1] === 'object' &&
          !Array.isArray(entries[0][1])
        ) {
          children.push(mysqlJsonNode(entries[0][0], entries[0][1] as Record<string, unknown>))
        } else children.push(mysqlJsonNode(k, e as Record<string, unknown>))
      }
    } else if (x && typeof x === 'object' && !Array.isArray(x) && k !== 'cost_info') {
      children.push(mysqlJsonNode(k, x as Record<string, unknown>))
    } else if (MYSQL_SCALARS.includes(k) && x !== null && x !== undefined) {
      details.push(`${k}: ${Array.isArray(x) ? x.join(', ') : String(x)}`)
    }
  }
  const costInfo = (v['cost_info'] ?? {}) as Record<string, unknown>
  const table = v['table_name'] ? String(v['table_name']) : undefined
  return {
    operation: table ? `${String(v['access_type'] ?? 'access')} on ${table}` : name.replaceAll('_', ' '),
    object: table,
    details,
    cost: num(costInfo['query_cost'] ?? costInfo['prefix_cost'] ?? v['cost']),
    rows: num(v['rows_produced_per_join'] ?? v['rows_examined_per_scan'] ?? v['rows']),
    children
  }
}

export function mysqlJsonPlan(json: unknown): PlanNode[] {
  const top = (typeof json === 'string' ? JSON.parse(json) : json) as Record<string, unknown>
  return Object.entries(top)
    .filter(([, v]) => v && typeof v === 'object')
    .map(([k, v]) => mysqlJsonNode(k, v as Record<string, unknown>))
}

// ---------- SQL Server: showplan XML ----------

export interface XmlElement {
  name: string
  attrs: Record<string, string>
  children: XmlElement[]
}

const decode = (s: string): string =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => {
    const l = e.toLowerCase()
    if (l === 'lt') return '<'
    if (l === 'gt') return '>'
    if (l === 'amp') return '&'
    if (l === 'quot') return '"'
    if (l === 'apos') return "'"
    const code = l.startsWith('#x') ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : m
  })

/** A small XML reader for elements and attributes; text content is not needed for showplans. */
export function parseXml(xml: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [] }
  const stack = [root]
  const tag = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    if (!m[2]) continue
    const [, closing, name, attrText, selfClosing] = m
    if (closing) {
      while (stack.length > 1 && stack.pop()?.name !== name) {
        // unwind to the matching element
      }
      continue
    }
    const attrs: Record<string, string> = {}
    const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    for (let a = attr.exec(attrText ?? ''); a; a = attr.exec(attrText ?? '')) {
      attrs[a[1] as string] = decode(a[2] ?? a[3] ?? '')
    }
    const el: XmlElement = { name: (name as string).replace(/^\w+:/, ''), attrs, children: [] }
    ;(stack[stack.length - 1] as XmlElement).children.push(el)
    if (!selfClosing) stack.push(el)
  }
  return root
}

/** Descendants of `el` matching `pick`, not looking inside elements that `stop` matches. */
function within(el: XmlElement, pick: (e: XmlElement) => boolean, stop: (e: XmlElement) => boolean): XmlElement[] {
  const out: XmlElement[] = []
  const walk = (e: XmlElement): void => {
    for (const c of e.children) {
      if (pick(c)) out.push(c)
      if (!stop(c)) walk(c)
    }
  }
  walk(el)
  return out
}

const unbracket = (s: string | undefined): string | undefined => s?.replace(/^\[|\]$/g, '')
const isRelOp = (e: XmlElement): boolean => e.name === 'RelOp'

function mssqlRelOp(op: XmlElement): PlanNode {
  const physical = op.attrs['PhysicalOp'] ?? '?'
  const logical = op.attrs['LogicalOp']
  const obj = within(op, (e) => e.name === 'Object', isRelOp)[0]
  const object = obj
    ? [unbracket(obj.attrs['Schema']), unbracket(obj.attrs['Table'])].filter(Boolean).join('.') +
      (obj.attrs['Index'] ? ` (${unbracket(obj.attrs['Index'])})` : '')
    : undefined
  const details: string[] = []
  for (const p of within(op, (e) => e.name === 'Predicate' || e.name === 'SeekPredicates', isRelOp)) {
    const scalars = within(
      p,
      (e) => e.name === 'ScalarOperator' && Boolean(e.attrs['ScalarString']),
      () => false
    )
    const first = scalars[0]?.attrs['ScalarString']
    if (first) details.push(`${p.name === 'Predicate' ? 'Predicate' : 'Seek'}: ${first}`)
  }
  const counters = within(op, (e) => e.name === 'RunTimeCountersPerThread', isRelOp)
  const sum = (k: string): number | undefined =>
    counters.length ? counters.reduce((a, c) => a + (num(c.attrs[k]) ?? 0), 0) : undefined
  const elapsed = counters.length
    ? Math.max(...counters.map((c) => num(c.attrs['ActualElapsedms']) ?? NaN).filter(Number.isFinite))
    : undefined
  return {
    operation: logical && logical !== physical ? `${physical} (${logical})` : physical,
    object: object || undefined,
    details,
    cost: num(op.attrs['EstimatedTotalSubtreeCost']),
    rows: num(op.attrs['EstimateRows']),
    actualRows: sum('ActualRows'),
    actualMs: elapsed !== undefined && Number.isFinite(elapsed) ? elapsed : undefined,
    loops: sum('ActualExecutions'),
    children: within(op, isRelOp, isRelOp).map(mssqlRelOp)
  }
}

export function mssqlPlan(xml: string): PlanNode[] {
  const doc = parseXml(xml)
  const statements = within(
    doc,
    (e) => e.name.startsWith('Stmt') && e.name !== 'Statements',
    (e) => e.name.startsWith('Stmt') && e.name !== 'Statements'
  )
  return statements.map((s) => ({
    operation: s.attrs['StatementType'] ?? 'Statement',
    details: s.attrs['StatementText'] ? [s.attrs['StatementText'].trim()] : [],
    cost: num(s.attrs['StatementSubTreeCost']),
    rows: num(s.attrs['StatementEstRows']),
    children: within(s, isRelOp, isRelOp).map(mssqlRelOp)
  }))
}

// ---------- Oracle: PLAN_TABLE rows ----------

export interface OraclePlanRow {
  id: number
  parentId: number | null
  operation: string
  options?: string | null
  objectOwner?: string | null
  objectName?: string | null
  cost?: number | null
  cardinality?: number | null
  accessPredicates?: string | null
  filterPredicates?: string | null
}

export function oraclePlan(rows: OraclePlanRow[]): PlanNode[] {
  const nodes = new Map<number, PlanNode>()
  const roots: PlanNode[] = []
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    const details: string[] = []
    if (r.accessPredicates) details.push(`Access: ${r.accessPredicates}`)
    if (r.filterPredicates) details.push(`Filter: ${r.filterPredicates}`)
    const node: PlanNode = {
      operation: [r.operation, r.options].filter(Boolean).join(' '),
      object: r.objectName ? `${r.objectOwner ? `${r.objectOwner}.` : ''}${r.objectName}` : undefined,
      details,
      cost: r.cost ?? undefined,
      rows: r.cardinality ?? undefined,
      children: []
    }
    nodes.set(r.id, node)
    const parent = r.parentId === null ? undefined : nodes.get(r.parentId)
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

// ---------- SQLite: EXPLAIN QUERY PLAN rows ----------

export function sqlitePlan(rows: { id: number; parent: number; detail: string }[]): PlanNode[] {
  const nodes = new Map<number, PlanNode>()
  const roots: PlanNode[] = []
  for (const r of rows) {
    const obj = /\b(?:SCAN|SEARCH)\s+(\S+)(?:\s+USING\s+(?:COVERING\s+)?INDEX\s+(\S+))?/.exec(r.detail)
    const node: PlanNode = {
      operation: r.detail,
      object: obj ? `${obj[1]}${obj[2] ? ` using ${obj[2]}` : ''}` : undefined,
      details: [],
      children: []
    }
    nodes.set(r.id, node)
    const parent = nodes.get(r.parent)
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}
