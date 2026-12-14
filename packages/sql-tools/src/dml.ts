import { qualifiedName, quoteIdent, type Cell, type EngineId, type QueryColumn } from '@meridian/core'
import { sqlLiteral } from './export'

/**
 * A pending change to a table's rows, as made in the data grid. `values` is aligned with the columns:
 * undefined means "not set" (an INSERT leaves it to the column default; an UPDATE leaves it unchanged).
 * `key` holds the original values of the key columns, aligned with `keyColumns`.
 */
export type RowEdit =
  | { kind: 'insert'; values: (Cell | undefined)[] }
  | { kind: 'update'; key: Cell[]; values: (Cell | undefined)[] }
  | { kind: 'delete'; key: Cell[] }

export interface DmlStatement {
  sql: string
  /** Rows the statement must touch; anything else means the row changed underneath and the script is undone. */
  expectRows?: number
}

const ISO_DATE = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?)?$/

/** A literal for a value written to a column: dates get the engine's explicit form where it needs one. */
export function valueLiteral(v: Cell, column: QueryColumn, engine: EngineId): string {
  if (typeof v === 'string' && column.kind === 'datetime') {
    const m = ISO_DATE.exec(v.trim())
    if (m) {
      const [, date, time, frac] = m
      const type = (column.type ?? '').toUpperCase()
      if (engine === 'oracle' && !type.includes('TIME ZONE') && !type.includes('_TZ') && !type.includes('LTZ')) {
        const seconds = time && time.length === 5 ? `${time}:00` : time
        if (frac) return `TO_TIMESTAMP('${date} ${seconds}${frac}', 'YYYY-MM-DD HH24:MI:SS.FF')`
        return time ? `TO_DATE('${date} ${seconds}', 'YYYY-MM-DD HH24:MI:SS')` : `TO_DATE('${date}', 'YYYY-MM-DD')`
      }
      // SQL Server reads "YYYY-MM-DD hh:mm" by the session's DATEFORMAT; the T form and YYYYMMDD never vary.
      if (engine === 'mssql') return time ? `'${date}T${time}${frac ?? ''}'` : `'${(date ?? '').replaceAll('-', '')}'`
    }
  }
  return sqlLiteral(v, column, engine)
}

/** Turns text typed into a cell into the value to store, by the column's kind. Throws when it cannot. */
export function parseCellInput(text: string, column: QueryColumn): Cell {
  const t = text.trim()
  switch (column.kind) {
    case 'number':
      if (!/^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(t)) throw new Error(`"${text}" is not a number`)
      return t
        .replace(/^\+/, '')
        .replace(/^(-?)\./, (_m, sign: string) => `${sign}0.`)
        .replace(/\.(?=$|[eE])/, '')
    case 'boolean': {
      const l = t.toLowerCase()
      if (['true', 't', 'yes', 'y', '1'].includes(l)) return true
      if (['false', 'f', 'no', 'n', '0'].includes(l)) return false
      throw new Error(`"${text}" is not true or false`)
    }
    case 'binary':
      if (!/^0x[0-9a-fA-F]*$/.test(t)) throw new Error('Enter binary values as hexadecimal, e.g. 0x0A1B')
      return t
    case 'json':
      try {
        JSON.parse(t)
      } catch {
        throw new Error('The value is not valid JSON')
      }
      return t
    default:
      return text
  }
}

function where(engine: EngineId, columns: QueryColumn[], keyColumns: number[], key: Cell[]): string {
  return keyColumns
    .map((ci, i) => {
      const col = columns[ci] as QueryColumn
      const v = key[i] ?? null
      const name = quoteIdent(col.name, engine)
      return v === null ? `${name} IS NULL` : `${name} = ${valueLiteral(v, col, engine)}`
    })
    .join(' AND ')
}

/** The statements that apply the edits, in order: deletes, then updates, then inserts. */
export function dmlScript(
  engine: EngineId,
  table: { schema: string; name: string },
  columns: QueryColumn[],
  keyColumns: number[],
  edits: RowEdit[]
): DmlStatement[] {
  const T = qualifiedName(engine, table.schema, table.name)
  const out: DmlStatement[] = []
  const order = { delete: 0, update: 1, insert: 2 }
  for (const e of [...edits].sort((a, b) => order[a.kind] - order[b.kind])) {
    if (e.kind === 'delete') {
      out.push({ sql: `DELETE FROM ${T} WHERE ${where(engine, columns, keyColumns, e.key)}`, expectRows: 1 })
    } else if (e.kind === 'update') {
      const sets = columns
        .map((c, i) => {
          const v = e.values[i]
          return v === undefined ? null : `${quoteIdent(c.name, engine)} = ${valueLiteral(v, c, engine)}`
        })
        .filter((x): x is string => x !== null)
      if (!sets.length) continue
      out.push({
        sql: `UPDATE ${T} SET ${sets.join(', ')} WHERE ${where(engine, columns, keyColumns, e.key)}`,
        expectRows: 1
      })
    } else {
      const set = columns.map((c, i) => ({ c, v: e.values[i] })).filter((x) => x.v !== undefined)
      if (!set.length) {
        const first = columns[0]
        out.push({
          sql:
            engine === 'mysql'
              ? `INSERT INTO ${T} () VALUES ()`
              : engine === 'oracle' && first
                ? `INSERT INTO ${T} (${quoteIdent(first.name, engine)}) VALUES (DEFAULT)`
                : `INSERT INTO ${T} DEFAULT VALUES`
        })
        continue
      }
      const names = set.map((x) => quoteIdent(x.c.name, engine)).join(', ')
      const values = set.map((x) => valueLiteral(x.v as Cell, x.c, engine)).join(', ')
      out.push({ sql: `INSERT INTO ${T} (${names}) VALUES (${values})` })
    }
  }
  return out
}
