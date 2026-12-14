import type { ColumnDef, EngineId } from '@meridian/core'

/** The likeliest field separator of a CSV text: the one that gives the first records the same, largest field count. */
export function detectDelimiter(text: string): string {
  const sample = text.slice(0, 64 * 1024)
  let best = ','
  let bestScore = -1
  for (const d of [',', ';', '\t', '|']) {
    // Parse with each candidate, so quoted separators and line breaks do not count.
    const counts = parseCsv(sample, d)
      .slice(0, 6)
      .map((r) => r.length)
    if (!counts.length) continue
    const min = Math.min(...counts)
    const score = min > 1 && counts.every((c) => c === counts[0]) ? min * 10 : min - 1
    if (score > bestScore) {
      best = d
      bestScore = score
    }
  }
  return best
}

/** RFC 4180 CSV: quoted fields may hold separators, quotes ("") and line breaks. */
export function parseCsv(text: string, delimiter?: string): string[][] {
  if (delimiter === undefined) delimiter = detectDelimiter(text)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  for (; i < text.length; i++) {
    const ch = text[i] as string
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += ch
    } else if (ch === '"' && field === '') quoted = true
    else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += ch
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

type Inferred = 'integer' | 'bigint' | 'decimal' | 'boolean' | 'date' | 'timestamp' | 'text'

const INT = /^-?\d+$/
const DEC = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/
const BOOL = /^(true|false)$/i

function kindOf(values: string[]): Inferred {
  const v = values.filter((x) => x !== '')
  if (!v.length) return 'text'
  if (v.every((x) => INT.test(x))) return v.every((x) => Math.abs(Number(x)) < 2_147_483_648) ? 'integer' : 'bigint'
  if (v.every((x) => DEC.test(x))) return 'decimal'
  if (v.every((x) => BOOL.test(x))) return 'boolean'
  if (v.every((x) => DATE.test(x))) return 'date'
  if (v.every((x) => TS.test(x) || DATE.test(x))) return 'timestamp'
  return 'text'
}

const TYPES: Record<EngineId, Record<Exclude<Inferred, 'text'>, string>> = {
  postgres: {
    integer: 'integer',
    bigint: 'bigint',
    decimal: 'numeric',
    boolean: 'boolean',
    date: 'date',
    timestamp: 'timestamp'
  },
  mysql: {
    integer: 'int',
    bigint: 'bigint',
    decimal: 'decimal(38,10)',
    boolean: 'boolean',
    date: 'date',
    timestamp: 'datetime'
  },
  mssql: {
    integer: 'int',
    bigint: 'bigint',
    decimal: 'decimal(38,10)',
    boolean: 'bit',
    date: 'date',
    timestamp: 'datetime2'
  },
  oracle: {
    integer: 'NUMBER(10)',
    bigint: 'NUMBER(19)',
    decimal: 'NUMBER',
    boolean: 'NUMBER(1)',
    date: 'DATE',
    timestamp: 'TIMESTAMP'
  },
  sqlite: {
    integer: 'INTEGER',
    bigint: 'INTEGER',
    decimal: 'REAL',
    boolean: 'INTEGER',
    date: 'TEXT',
    timestamp: 'TEXT'
  }
}

function typeName(engine: EngineId, k: Inferred, maxLen: number): string {
  if (k !== 'text') return TYPES[engine][k]
  if (engine === 'sqlite') return 'TEXT'
  if (maxLen > 4000) return { postgres: 'text', mysql: 'longtext', mssql: 'nvarchar(max)', oracle: 'CLOB' }[engine]
  // Room to grow: one and a half times the longest value, in steps of 50.
  const len = Math.max(50, Math.ceil((maxLen * 1.5) / 50) * 50)
  return {
    postgres: `varchar(${len})`,
    mysql: `varchar(${len})`,
    mssql: `nvarchar(${len})`,
    oracle: `VARCHAR2(${len} CHAR)`
  }[engine]
}

/** A column name usable unquoted where possible: spaces and punctuation become underscores. */
export function columnNameFor(header: string, index: number): string {
  const n = header
    .trim()
    .replace(/[^\p{L}\p{N}_]+/gu, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
  return n || `column_${index + 1}`
}

/** Columns for a new table that will hold the rows: types inferred from the values, all nullable. */
export function inferColumns(engine: EngineId, headers: string[], rows: string[][]): ColumnDef[] {
  return headers.map((h, i) => {
    const values = rows.map((r) => (r[i] ?? '').trim())
    const maxLen = Math.max(1, ...values.map((v) => v.length))
    return {
      name: columnNameFor(h, i),
      dataType: typeName(engine, kindOf(values), maxLen),
      nullable: true,
      primaryKey: false
    }
  })
}

/** Bind placeholder number `i` (1-based) in the engine's style, and the name it binds by. */
export function placeholder(engine: EngineId, i: number): { sql: string; name: string } {
  switch (engine) {
    case 'postgres':
      return { sql: `$${i}`, name: `$${i}` }
    case 'mssql':
      return { sql: `@p${i}`, name: `@p${i}` }
    case 'oracle':
      return { sql: `:${i}`, name: `:${i}` }
    default:
      return { sql: '?', name: `?${i}` }
  }
}
