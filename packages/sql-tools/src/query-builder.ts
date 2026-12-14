import { qualifiedName, quoteIdent, type EngineId } from '@meridian/core'

/** A table in the query, with the alias its columns are qualified with. */
export interface QbTable {
  id: string
  schema: string
  name: string
  alias: string
}

export type JoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL'

/** Joins `right` to a table already in the FROM clause. */
export interface QbJoin {
  left: string
  right: string
  type: JoinType
  on: { left: string; right: string }[]
}

export type Aggregate = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'

export interface QbColumn {
  table: string
  /** "*" selects every column of the table. */
  column: string
  aggregate?: Aggregate
  alias?: string
}

export type FilterOp = '=' | '<>' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'NOT LIKE' | 'IN' | 'IS NULL' | 'IS NOT NULL'

export interface QbFilter {
  table: string
  column: string
  op: FilterOp
  /** As typed: numbers stay numbers, other text is quoted; IN takes a comma-separated list; binds (:x, ?, $1, @x) stay as they are. */
  value: string
}

export interface QbSort {
  table: string
  column: string
  dir: 'ASC' | 'DESC'
}

export interface QueryModel {
  tables: QbTable[]
  joins: QbJoin[]
  columns: QbColumn[]
  filters: QbFilter[]
  sorts: QbSort[]
  distinct: boolean
  limit?: number
}

export const OPS_WITHOUT_VALUE: FilterOp[] = ['IS NULL', 'IS NOT NULL']

const BIND = /^(:[A-Za-z_]\w*|:\d+|\?\d*|\$\d+|@[A-Za-z_]\w*)$/

/** A value typed into a filter, as SQL. */
export function filterValue(text: string, engine: EngineId): string {
  const t = text.trim()
  if (BIND.test(t)) return t
  if (/^-?\d+(\.\d+)?$/.test(t)) return t
  if (/^'.*'$/s.test(t)) return t
  const quoted = `'${t.replaceAll("'", "''")}'`
  return engine === 'mssql' && [...t].some((ch) => ch.charCodeAt(0) > 127) ? `N${quoted}` : quoted
}

/** Splits an IN list on commas outside quotes. */
function listItems(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (const ch of text) {
    if (ch === "'") quoted = !quoted
    if (ch === ',' && !quoted) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter(Boolean)
}

/** SELECT text for the model, in the engine's dialect. Returns an empty string when no table is chosen. */
export function buildQuery(engine: EngineId, m: QueryModel): string {
  if (!m.tables.length) return ''
  const q = (n: string): string => quoteIdent(n, engine)
  const tableById = new Map(m.tables.map((t) => [t.id, t]))
  const ref = (table: string, column: string): string => {
    const t = tableById.get(table)
    const prefix = t ? `${q(t.alias)}.` : ''
    return column === '*' ? `${prefix}*` : `${prefix}${q(column)}`
  }
  const from = (t: QbTable): string => `${qualifiedName(engine, t.schema, t.name)} ${q(t.alias)}`

  const select = m.columns.length
    ? m.columns.map((c) => {
        const expr = c.aggregate ? `${c.aggregate}(${ref(c.table, c.column)})` : ref(c.table, c.column)
        return c.alias?.trim() ? `${expr} AS ${q(c.alias.trim())}` : expr
      })
    : ['*']
  const top = engine === 'mssql' && m.limit ? `TOP (${m.limit}) ` : ''
  let sql = `SELECT ${m.distinct ? 'DISTINCT ' : ''}${top}${select.join(',\n       ')}`

  // FROM the first table, then each table joined to one placed before it (or cross-joined).
  const placed = new Set<string>()
  const first = m.tables[0] as QbTable
  sql += `\nFROM ${from(first)}`
  placed.add(first.id)
  let pending = m.tables.slice(1)
  while (pending.length) {
    const next = pending.find((t) =>
      m.joins.some((j) => (j.right === t.id && placed.has(j.left)) || (j.left === t.id && placed.has(j.right)))
    )
    if (!next) {
      for (const t of pending) sql += `\nCROSS JOIN ${from(t)}`
      break
    }
    const join = m.joins.find(
      (j) => (j.right === next.id && placed.has(j.left)) || (j.left === next.id && placed.has(j.right))
    ) as QbJoin
    // Written from the side already placed; a reversed LEFT join becomes RIGHT.
    const flipped = join.left === next.id
    const type = flipped && join.type === 'LEFT' ? 'RIGHT' : flipped && join.type === 'RIGHT' ? 'LEFT' : join.type
    const on = join.on.length
      ? join.on.map((p) => `${ref(join.left, p.left)} = ${ref(join.right, p.right)}`).join(' AND ')
      : '1 = 1'
    sql += `\n${type === 'INNER' ? 'INNER' : `${type} OUTER`} JOIN ${from(next)} ON ${on}`
    placed.add(next.id)
    pending = pending.filter((t) => t !== next)
  }

  const where = m.filters.map((f) => {
    const col = ref(f.table, f.column)
    if (OPS_WITHOUT_VALUE.includes(f.op)) return `${col} ${f.op}`
    if (f.op === 'IN')
      return `${col} IN (${listItems(f.value)
        .map((v) => filterValue(v, engine))
        .join(', ')})`
    return `${col} ${f.op} ${filterValue(f.value, engine)}`
  })
  if (where.length) sql += `\nWHERE ${where.join('\n  AND ')}`

  if (m.columns.some((c) => c.aggregate)) {
    const groups = m.columns.filter((c) => !c.aggregate && c.column !== '*').map((c) => ref(c.table, c.column))
    if (groups.length) sql += `\nGROUP BY ${groups.join(', ')}`
  }
  if (m.sorts.length) sql += `\nORDER BY ${m.sorts.map((s) => `${ref(s.table, s.column)} ${s.dir}`).join(', ')}`
  if (m.limit && engine !== 'mssql') {
    sql += engine === 'oracle' ? `\nFETCH FIRST ${m.limit} ROWS ONLY` : `\nLIMIT ${m.limit}`
  }
  return sql
}

/** A short alias for a table: its initials, made unique among `taken`. */
export function aliasFor(name: string, taken: string[]): string {
  const words = name.split(/[_\s]+/).filter(Boolean)
  let base = (words.length > 1 ? words.map((w) => w[0]).join('') : name.slice(0, 1)).toLowerCase()
  if (!/^[a-z_]/.test(base)) base = `t${base}`
  let alias = base
  for (let i = 2; taken.includes(alias); i++) alias = `${base}${i}`
  return alias
}
