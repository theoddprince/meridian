import {
  constraintSql,
  createIndexSql,
  createTableSql,
  qualifiedName,
  quoteIdent,
  tableDdl,
  type Cell,
  type ConstraintInfo,
  type EngineId,
  type IndexInfo,
  type ObjectKind,
  type QueryColumn,
  type TableDesign,
  type TableDetails
} from '@meridian/core'
import { alterScript, type DesignColumn } from './design'
import { dmlScript, type RowEdit } from './dml'

// ---------- Line diff ----------

export type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string }

/** Line diff of two texts (longest common subsequence); `add` lines are only in `b`. */
export function diffLines(a: string, b: string): DiffLine[] {
  const x = a.split(/\r?\n/)
  const y = b.split(/\r?\n/)
  // Trim the common head and tail so the quadratic part only sees what changed.
  let head = 0
  while (head < x.length && head < y.length && x[head] === y[head]) head++
  let tail = 0
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++
  const xs = x.slice(head, x.length - tail)
  const ys = y.slice(head, y.length - tail)
  const out: DiffLine[] = x.slice(0, head).map((text) => ({ kind: 'same' as const, text }))
  if (xs.length * ys.length > 4_000_000) {
    // Too large to align: show the middle as replaced.
    out.push(
      ...xs.map((text) => ({ kind: 'remove' as const, text })),
      ...ys.map((text) => ({ kind: 'add' as const, text }))
    )
  } else {
    const lcs: number[][] = Array.from({ length: xs.length + 1 }, () => new Array<number>(ys.length + 1).fill(0))
    for (let i = xs.length - 1; i >= 0; i--) {
      for (let j = ys.length - 1; j >= 0; j--) {
        const row = lcs[i] as number[]
        row[j] =
          xs[i] === ys[j] ? (lcs[i + 1] as number[])[j + 1]! + 1 : Math.max((lcs[i + 1] as number[])[j]!, row[j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < xs.length || j < ys.length) {
      if (i < xs.length && j < ys.length && xs[i] === ys[j]) {
        out.push({ kind: 'same', text: xs[i] as string })
        i++
        j++
      } else if (j < ys.length && (i >= xs.length || (lcs[i] as number[])[j + 1]! >= (lcs[i + 1] as number[])[j]!)) {
        out.push({ kind: 'add', text: ys[j++] as string })
      } else out.push({ kind: 'remove', text: xs[i++] as string })
    }
  }
  out.push(...x.slice(x.length - tail).map((text) => ({ kind: 'same' as const, text })))
  return out
}

// ---------- Schema snapshots ----------

/** A view, routine, package, trigger or sequence, with the text that defines it. */
export interface SnapshotObject {
  kind: ObjectKind
  name: string
  signature?: string
  table?: string
  /** The object's DDL, as the DDL view shows it. */
  ddl: string
  /** Statements that create or replace it (the source editor's text); falls back to the DDL. */
  source?: string
}

export interface SchemaSnapshot {
  engine: EngineId
  schema: string
  tables: { name: string; details: TableDetails }[]
  objects: SnapshotObject[]
  /** Objects that could not be read, with the reason. */
  errors: string[]
}

export type DiffStatus = 'missing' | 'extra' | 'changed' | 'same'

/** One object compared: "missing" exists only in the source, "extra" only in the target. */
export interface ObjectDiff {
  kind: ObjectKind
  name: string
  signature?: string
  status: DiffStatus
  /** Readable differences, e.g. "column qty: integer → bigint". */
  changes: string[]
  /** DDL on each side, written for the target schema, for the side-by-side view. */
  sourceDdl?: string
  targetDdl?: string
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Rewrites references to one schema as references to another: `src.x`, `"src".x`, `[src].x`, `` `src`.x ``. */
export function retarget(text: string, engine: EngineId, from: string, to: string): string {
  if (from === to) return text
  const target = quoteIdent(to, engine)
  const forms = [`"${esc(from)}"`, `\\[${esc(from)}\\]`, `\`${esc(from)}\``, `\\b${esc(from)}\\b`]
  return text.replace(new RegExp(`(?<![\\w$#".\\]\`])(?:${forms.join('|')})(?=\\s*\\.)`, 'gi'), target)
}

const norm = (s: string | null | undefined): string => (s ?? '').trim().replace(/\s+/g, ' ')
/** Defaults as SQL Server stores them, "((0))", compare equal to "0". */
const normDefault = (s: string | null | undefined): string => {
  let t = norm(s)
  while (/^\(.*\)$/.test(t) && balanced(t.slice(1, -1))) t = t.slice(1, -1).trim()
  return t
}
function balanced(s: string): boolean {
  let d = 0
  for (const ch of s) {
    if (ch === '(') d++
    else if (ch === ')' && --d < 0) return false
  }
  return d === 0
}
const lower = (cols: string[]): string => cols.map((c) => c.toLowerCase()).join(', ')

function constraintKey(k: ConstraintInfo): string {
  switch (k.type) {
    case 'primary':
      return `primary key (${lower(k.columns)})`
    case 'unique':
      return `unique (${lower(k.columns)})`
    case 'check':
      return `check (${normDefault(k.definition).toLowerCase()})`
    case 'foreign':
      return (
        `foreign key (${lower(k.columns)}) → ${(k.refTable ?? '').toLowerCase()} (${lower(k.refColumns ?? [])})` +
        `${k.onDelete && k.onDelete !== 'NO ACTION' ? ` on delete ${k.onDelete.toLowerCase()}` : ''}`
      )
  }
}

/** Indexes that are not the primary key and not made for a constraint. */
function plainIndexes(d: TableDetails): IndexInfo[] {
  const names = new Set(d.constraints.map((k) => k.name))
  return d.indexes.filter((ix) => !ix.primary && !ix.constraint && !names.has(ix.name))
}
const indexKey = (ix: IndexInfo): string =>
  `${ix.unique ? 'unique ' : ''}index (${lower(ix.columns)})${ix.type ? ` ${ix.type.toLowerCase()}` : ''}`

/** Finds an object by name: exactly, else ignoring case (engines fold unquoted names differently). */
function byName<T extends { name: string }>(items: T[], name: string): T | undefined {
  return items.find((x) => x.name === name) ?? items.find((x) => x.name.toLowerCase() === name.toLowerCase())
}

/** Normalised DDL for equality: the schema rewritten, line ends trimmed, blank lines dropped. */
const canon = (s: string): string =>
  s
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .join('\n')
    .trim()

function compareTables(a: TableDetails, b: TableDetails): string[] {
  const changes: string[] = []
  for (const c of a.columns) {
    const t = byName(b.columns, c.name)
    if (!t) {
      changes.push(`column ${c.name} is missing`)
      continue
    }
    if (norm(c.dataType).toLowerCase() !== norm(t.dataType).toLowerCase()) {
      changes.push(`column ${c.name}: type ${t.dataType} → ${c.dataType}`)
    }
    if (c.nullable !== t.nullable) changes.push(`column ${c.name}: ${c.nullable ? 'allow' : 'disallow'} NULL`)
    if (normDefault(c.defaultValue) !== normDefault(t.defaultValue) && !c.identity) {
      changes.push(`column ${c.name}: default ${t.defaultValue ?? 'none'} → ${c.defaultValue ?? 'none'}`)
    }
    if (Boolean(c.identity) !== Boolean(t.identity))
      changes.push(`column ${c.name}: identity ${c.identity ? 'on' : 'off'}`)
  }
  for (const t of b.columns) if (!byName(a.columns, t.name)) changes.push(`column ${t.name} is extra`)
  const ka = new Set(a.constraints.map(constraintKey))
  const kb = new Set(b.constraints.map(constraintKey))
  for (const k of ka) if (!kb.has(k)) changes.push(`${k} is missing`)
  for (const k of kb) if (!ka.has(k)) changes.push(`${k} is extra`)
  const ia = new Set(plainIndexes(a).map(indexKey))
  const ib = new Set(plainIndexes(b).map(indexKey))
  for (const k of ia) if (!ib.has(k)) changes.push(`${k} is missing`)
  for (const k of ib) if (!ia.has(k)) changes.push(`${k} is extra`)
  return changes
}

/** Compares a source schema with a target: what the target lacks, has extra, or has differently. */
export function compareSchemas(source: SchemaSnapshot, target: SchemaSnapshot): ObjectDiff[] {
  const out: ObjectDiff[] = []
  const ddlOf = (s: SchemaSnapshot, name: string, d: TableDetails): string => tableDdl(s.engine, target.schema, name, d)
  for (const t of source.tables) {
    const other = byName(target.tables, t.name)
    const sourceDdl = ddlOf(source, t.name, t.details)
    if (!other) {
      out.push({ kind: 'table', name: t.name, status: 'missing', changes: [], sourceDdl })
      continue
    }
    const changes = compareTables(t.details, other.details)
    out.push({
      kind: 'table',
      name: t.name,
      status: changes.length ? 'changed' : 'same',
      changes,
      sourceDdl,
      targetDdl: ddlOf(target, other.name, other.details)
    })
  }
  for (const t of target.tables) {
    if (!byName(source.tables, t.name)) {
      out.push({
        kind: 'table',
        name: t.name,
        status: 'extra',
        changes: [],
        targetDdl: ddlOf(target, t.name, t.details)
      })
    }
  }
  const key = (o: SnapshotObject): string =>
    `${o.kind}\u0001${o.name.toLowerCase()}\u0001${(o.signature ?? '').toLowerCase()}`
  const targets = new Map(target.objects.map((o) => [key(o), o]))
  const sources = new Set(source.objects.map(key))
  for (const o of source.objects) {
    const t = targets.get(key(o))
    const sourceDdl = retarget(o.ddl, source.engine, source.schema, target.schema)
    if (!t) {
      out.push({ kind: o.kind, name: o.name, signature: o.signature, status: 'missing', changes: [], sourceDdl })
      continue
    }
    const same = canon(sourceDdl) === canon(t.ddl)
    out.push({
      kind: o.kind,
      name: o.name,
      signature: o.signature,
      status: same ? 'same' : 'changed',
      changes: same ? [] : ['definition differs'],
      sourceDdl,
      targetDdl: t.ddl
    })
  }
  for (const t of target.objects) {
    if (!sources.has(key(t))) {
      out.push({ kind: t.kind, name: t.name, signature: t.signature, status: 'extra', changes: [], targetDdl: t.ddl })
    }
  }
  return out
}

// ---------- Sync script ----------

export interface SyncOptions {
  /** Drop objects that exist only in the target. Off by default: dropping is never assumed. */
  dropExtra?: boolean
}

export interface SyncScript {
  /** Statements to run on the target, in order. */
  statements: string[]
  /** Things the script cannot do; each also appears in the script as a comment. */
  warnings: string[]
}

const DROP_ORDER: ObjectKind[] = [
  'trigger',
  'view',
  'materialized_view',
  'procedure',
  'function',
  'package',
  'sequence',
  'table'
]

function dropSql(engine: EngineId, schema: string, d: ObjectDiff): string {
  const name = qualifiedName(engine, schema, d.name)
  const word = d.kind === 'materialized_view' ? 'MATERIALIZED VIEW' : d.kind.toUpperCase()
  if (engine === 'postgres' && (d.kind === 'function' || d.kind === 'procedure'))
    return `DROP ${word} ${name}(${d.signature ?? ''})`
  if (engine === 'postgres' && d.kind === 'trigger') return `-- DROP TRIGGER ${quoteIdent(d.name, engine)} ON <table>`
  return `DROP ${word} ${name}`
}

/** MySQL drops constraints by kind; the others by name. */
function dropConstraintSql(engine: EngineId, table: string, k: ConstraintInfo): string | null {
  if (engine === 'sqlite') return null
  if (engine === 'mysql') {
    if (k.type === 'primary') return `ALTER TABLE ${table} DROP PRIMARY KEY`
    if (k.type === 'foreign') return `ALTER TABLE ${table} DROP FOREIGN KEY ${quoteIdent(k.name, engine)}`
    if (k.type === 'unique') return `ALTER TABLE ${table} DROP INDEX ${quoteIdent(k.name, engine)}`
    return `ALTER TABLE ${table} DROP CHECK ${quoteIdent(k.name, engine)}`
  }
  if (!k.name) return null
  return `ALTER TABLE ${table} DROP CONSTRAINT ${quoteIdent(k.name, engine)}`
}

function dropIndexSql(engine: EngineId, schema: string, table: string, ix: IndexInfo): string {
  if (engine === 'mysql' || engine === 'mssql') {
    return `DROP INDEX ${quoteIdent(ix.name, engine)} ON ${qualifiedName(engine, schema, table)}`
  }
  return `DROP INDEX ${qualifiedName(engine, schema, ix.name)}`
}

/** The statements that make `target` match `source` for the chosen objects. Both must be the same engine. */
export function syncScript(
  source: SchemaSnapshot,
  target: SchemaSnapshot,
  chosen: ObjectDiff[],
  opts: SyncOptions = {}
): SyncScript {
  const engine = target.engine
  if (source.engine !== engine) {
    return { statements: [], warnings: ['A sync script needs both schemas on the same kind of database.'] }
  }
  const S = target.schema
  const out: string[] = []
  const warnings: string[] = []
  const warn = (w: string): void => {
    warnings.push(w)
    out.push(`-- ${w}`)
  }
  const pick = (status: DiffStatus): ObjectDiff[] => chosen.filter((d) => d.status === status)

  // 1. Extra objects, dependants first.
  if (opts.dropExtra) {
    const extras = pick('extra').sort((a, b) => DROP_ORDER.indexOf(a.kind) - DROP_ORDER.indexOf(b.kind))
    for (const d of extras) if (d.kind !== 'index') out.push(dropSql(engine, S, d))
  }

  // 2. Missing tables, without foreign keys (added once every table exists), then their indexes.
  const foreignKeys: string[] = []
  for (const d of pick('missing').filter((x) => x.kind === 'table')) {
    const t = byName(source.tables, d.name)
    if (!t) continue
    const pk = t.details.constraints.find((k) => k.type === 'primary')
    const others = t.details.constraints.filter((k) => k.type !== 'primary')
    const inline = engine === 'sqlite' ? others : others.filter((k) => k.type !== 'foreign')
    const design: TableDesign = {
      schema: S,
      name: t.name,
      primaryKeyName: pk?.name,
      columns: t.details.columns.map((c) => ({ ...c, primaryKey: Boolean(pk?.columns.includes(c.name)) })),
      constraints: inline.map((k) => ({ ...k, refSchema: k.refSchema === source.schema ? S : k.refSchema })),
      comment: t.details.comment
    }
    out.push(...createTableSql(engine, design).map((s) => retarget(s, engine, source.schema, S)))
    for (const ix of plainIndexes(t.details)) {
      out.push(retarget(createIndexSql(engine, S, t.name, ix), engine, source.schema, S))
    }
    if (engine !== 'sqlite') {
      for (const k of others.filter((x) => x.type === 'foreign')) {
        const fk = { ...k, refSchema: k.refSchema === source.schema ? S : k.refSchema }
        foreignKeys.push(`ALTER TABLE ${qualifiedName(engine, S, t.name)} ADD ${constraintSql(engine, fk, S)}`)
      }
    }
  }

  // 3. Changed tables: columns through the designer's ALTER logic, then constraints and indexes.
  for (const d of pick('changed').filter((x) => x.kind === 'table')) {
    const a = byName(source.tables, d.name)
    const b = byName(target.tables, d.name)
    if (!a || !b) continue
    const T = qualifiedName(engine, S, b.name)
    const pkB = b.details.constraints.find((k) => k.type === 'primary')
    const pkA = a.details.constraints.find((k) => k.type === 'primary')
    const before: TableDesign = {
      schema: S,
      name: b.name,
      primaryKeyName: pkB?.name || undefined,
      columns: b.details.columns.map((c) => ({ ...c, primaryKey: Boolean(pkB?.columns.includes(c.name)) }))
    }
    const draftColumns: DesignColumn[] = a.details.columns.map((c, i) => {
      const existing = byName(b.details.columns, c.name)
      return {
        ...c,
        id: `c${i}`,
        // Matched by name: an existing column keeps the target's spelling of it.
        name: existing?.name ?? c.name,
        original: existing?.name,
        primaryKey: Boolean(pkA?.columns.some((n) => n.toLowerCase() === c.name.toLowerCase()))
      }
    })
    const alter = alterScript(engine, before, {
      schema: S,
      name: b.name,
      primaryKeyName: pkB?.name,
      columns: draftColumns
    })
    if (alter.problems.length) for (const p of alter.problems) warn(`${b.name}: ${p}`)
    else out.push(...alter.statements)

    const keysA = new Map(a.details.constraints.filter((k) => k.type !== 'primary').map((k) => [constraintKey(k), k]))
    const keysB = new Map(b.details.constraints.filter((k) => k.type !== 'primary').map((k) => [constraintKey(k), k]))
    for (const [k, c] of keysB) {
      if (keysA.has(k)) continue
      const sql = dropConstraintSql(engine, T, c)
      if (sql) out.push(sql)
      else warn(`${b.name}: cannot drop ${k} here; recreate the table to remove it.`)
    }
    for (const [k, c] of keysA) {
      if (keysB.has(k)) continue
      if (engine === 'sqlite') {
        warn(`${b.name}: SQLite cannot add ${k} to an existing table.`)
        continue
      }
      const add = { ...c, refSchema: c.refSchema === source.schema ? S : c.refSchema }
      const sql = `ALTER TABLE ${T} ADD ${constraintSql(engine, add, S)}`
      if (c.type === 'foreign') foreignKeys.push(sql)
      else out.push(sql)
    }
    const ixA = new Map(plainIndexes(a.details).map((ix) => [indexKey(ix), ix]))
    const ixB = new Map(plainIndexes(b.details).map((ix) => [indexKey(ix), ix]))
    for (const [k, ix] of ixB) if (!ixA.has(k)) out.push(dropIndexSql(engine, S, b.name, ix))
    for (const [k, ix] of ixA) {
      if (!ixB.has(k)) out.push(retarget(createIndexSql(engine, S, b.name, ix), engine, source.schema, S))
    }
  }
  out.push(...foreignKeys)

  // 4. Views, routines, packages, triggers and sequences: the source's own text.
  const order: ObjectKind[] = ['sequence', 'function', 'procedure', 'package', 'view', 'materialized_view', 'trigger']
  const code = [...pick('missing'), ...pick('changed')]
    .filter((d) => d.kind !== 'table' && d.kind !== 'index')
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
  // MySQL and Oracle routine text names objects without their schema: run it in the target's.
  if (code.length && engine === 'mysql') out.push(`USE ${quoteIdent(S, engine)}`)
  if (code.length && engine === 'oracle') out.push(`ALTER SESSION SET CURRENT_SCHEMA = "${S.replaceAll('"', '""')}"`)
  for (const d of code) {
    const o = source.objects.find(
      (x) => x.kind === d.kind && x.name === d.name && (x.signature ?? '') === (d.signature ?? '')
    )
    if (!o) continue
    if (d.status === 'changed' && d.kind === 'sequence') {
      warn(`Sequence ${d.name} differs; adjust it with ALTER SEQUENCE (its current value is kept).`)
      continue
    }
    out.push(retarget((o.source ?? o.ddl).trim(), engine, source.schema, S))
  }
  return { statements: out, warnings }
}

/** A runnable script: statements end with ";", SQL Server batches with GO, PL/SQL units with "/". */
export function scriptText(engine: EngineId, statements: string[]): string {
  return statements
    .map((s) => {
      const t = s.trim()
      if (t.startsWith('--')) return t
      if (engine === 'mssql') return `${t.replace(/;$/, '')}\nGO`
      if (/(^|\n)\/$/.test(t) || t.endsWith(';')) return t
      return `${t};`
    })
    .join('\n\n')
    .concat('\n')
}

// ---------- Data compare ----------

export interface DataDiff {
  /** Rows only in the source (to insert into the target). */
  missing: Cell[][]
  /** Rows only in the target (to delete from it). */
  extra: Cell[][]
  /** Rows whose key is in both but whose values differ. */
  changed: { source: Cell[]; target: Cell[]; columns: number[] }[]
  same: number
}

const NUMERIC = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/
/** Cells as compared: numbers by value ("1.50" equals 1.5), everything else as text. */
function cellKey(v: Cell | undefined): string {
  if (v === null || v === undefined) return '\u0000'
  if (typeof v === 'number') return `n${v}`
  if (typeof v === 'boolean') return `n${v ? 1 : 0}`
  return NUMERIC.test(v) ? `n${Number(v)}` : `s${v}`
}

/** Compares two row sets with the same columns, matching rows on the key columns. */
export function compareData(keyColumns: number[], source: Cell[][], target: Cell[][]): DataDiff {
  const rowKey = (r: Cell[]): string => keyColumns.map((i) => cellKey(r[i])).join('\u0001')
  const targets = new Map<string, Cell[]>()
  for (const r of target) targets.set(rowKey(r), r)
  const diff: DataDiff = { missing: [], extra: [], changed: [], same: 0 }
  const seen = new Set<string>()
  for (const r of source) {
    const k = rowKey(r)
    seen.add(k)
    const t = targets.get(k)
    if (!t) {
      diff.missing.push(r)
      continue
    }
    const columns = r.map((_, i) => i).filter((i) => cellKey(r[i]) !== cellKey(t[i]))
    if (columns.length) diff.changed.push({ source: r, target: t, columns })
    else diff.same++
  }
  for (const [k, r] of targets) if (!seen.has(k)) diff.extra.push(r)
  return diff
}

/** INSERT, UPDATE and DELETE statements that make the target table's rows match the source's. */
export function dataSyncScript(
  engine: EngineId,
  table: { schema: string; name: string },
  columns: QueryColumn[],
  keyColumns: number[],
  diff: DataDiff,
  opts: { deleteExtra?: boolean; identityColumns?: number[] } = {}
): string[] {
  const edits: RowEdit[] = []
  if (opts.deleteExtra)
    for (const r of diff.extra) edits.push({ kind: 'delete', key: keyColumns.map((i) => r[i] ?? null) })
  for (const c of diff.changed) {
    edits.push({
      kind: 'update',
      key: keyColumns.map((i) => c.target[i] ?? null),
      values: columns.map((_, i) =>
        c.columns.includes(i) && !keyColumns.includes(i) ? (c.source[i] ?? null) : undefined
      )
    })
  }
  for (const r of diff.missing) edits.push({ kind: 'insert', values: columns.map((_, i) => r[i] ?? null) })
  const statements = dmlScript(engine, table, columns, keyColumns, edits).map((s) => s.sql)
  // Inserting explicit values into an identity column needs IDENTITY_INSERT on SQL Server.
  if (engine === 'mssql' && opts.identityColumns?.length && diff.missing.length) {
    const T = qualifiedName(engine, table.schema, table.name)
    const first = statements.findIndex((s) => s.startsWith('INSERT'))
    statements.splice(first, 0, `SET IDENTITY_INSERT ${T} ON`)
    statements.push(`SET IDENTITY_INSERT ${T} OFF`)
  }
  return statements
}
