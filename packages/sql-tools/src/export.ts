import type { Cell, EngineId, QueryColumn } from '@meridian/core'

function cellText(v: Cell): string {
  if (v === null) return ''
  return typeof v === 'string' ? v : String(v)
}

/** Tab-separated text, as pasted into a spreadsheet. Fields with tabs, line breaks or quotes are quoted. */
export function toTsv(columns: QueryColumn[], rows: Cell[][], header = false): string {
  const field = (s: string): string => (/[\t\r\n"]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s)
  const lines = rows.map((r) => r.map((v) => field(cellText(v))).join('\t'))
  if (header) lines.unshift(columns.map((c) => field(c.name)).join('\t'))
  return lines.join('\n')
}

/** RFC 4180 CSV with a header row. NULL becomes an empty field. */
export function toCsv(columns: QueryColumn[], rows: Cell[][], separator = ','): string {
  const field = (s: string): string =>
    s.includes(separator) || /[\r\n"]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  const lines = [columns.map((c) => field(c.name)).join(separator)]
  for (const r of rows) lines.push(r.map((v) => field(cellText(v))).join(separator))
  return lines.join('\r\n')
}

/** An array of objects keyed by column name; duplicate names get a numeric suffix. */
export function toJson(columns: QueryColumn[], rows: Cell[][]): string {
  const keys = uniqueNames(columns.map((c) => c.name))
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null]))),
    null,
    2
  )
}

function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>()
  return names.map((n) => {
    const count = seen.get(n) ?? 0
    seen.set(n, count + 1)
    return count ? `${n}_${count + 1}` : n
  })
}

const SIMPLE_IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/

/** Quotes an identifier only when the engine would need it. */
export function quoteIdent(name: string, engine: EngineId): string {
  const upper = engine === 'oracle'
  const lower = engine === 'postgres'
  const plain =
    SIMPLE_IDENT.test(name) && (!upper || name === name.toUpperCase()) && (!lower || name === name.toLowerCase())
  if (plain) return name
  if (engine === 'mysql') return `\`${name.replaceAll('`', '``')}\``
  if (engine === 'mssql') return `[${name.replaceAll(']', ']]')}]`
  return `"${name.replaceAll('"', '""')}"`
}

/** A SQL literal for a cell, using the column's kind to decide whether to quote it. */
export function sqlLiteral(v: Cell, column: QueryColumn, engine: EngineId): string {
  if (v === null) return 'NULL'
  if (typeof v === 'boolean') {
    return engine === 'postgres' || engine === 'mysql' ? String(v).toUpperCase() : v ? '1' : '0'
  }
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : `'${String(v)}'`
  if (column.kind === 'number' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return v
  if (column.kind === 'binary' && /^0x[0-9a-fA-F]*$/.test(v)) {
    const hex = v.slice(2)
    if (engine === 'mssql') return v
    if (engine === 'postgres') return `'\\x${hex}'::bytea`
    if (engine === 'oracle') return `HEXTORAW('${hex}')`
    return `X'${hex}'`
  }
  const quoted = `'${v.replaceAll("'", "''")}'`
  // Non-ASCII text needs an N'' literal on SQL Server to survive non-Unicode collations.
  return engine === 'mssql' && [...v].some((ch) => ch.charCodeAt(0) > 127) ? `N${quoted}` : quoted
}

/** One INSERT statement per row. */
export function toInsert(table: string, columns: QueryColumn[], rows: Cell[][], engine: EngineId): string {
  const cols = columns.map((c) => quoteIdent(c.name, engine)).join(', ')
  return rows
    .map((r) => {
      const values = columns.map((c, i) => sqlLiteral(r[i] ?? null, c, engine)).join(', ')
      return `INSERT INTO ${table} (${cols}) VALUES (${values});`
    })
    .join('\n')
}
