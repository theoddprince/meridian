/**
 * Long tasks of the DB worker: schema snapshots, table reads, exports and imports.
 * Each reports progress through `report` and stops at its next step once cancelled.
 */
import { rm } from 'node:fs/promises'
import { ENGINES, qualifiedName, quoteIdent, type Cell, type ObjectKind, type QueryColumn } from '@meridian/core'
import { errorMessage, type DbSession } from '@meridian/core/drivers'
import type { ExportRequest, ImportPreview, ImportRequest, TaskProgress } from '@meridian/ipc-contract'
import { placeholder, type SchemaSnapshot, type SnapshotObject } from '@meridian/sql-tools'
import { createWriter, readRows } from './files'

export type Report = (p: Omit<TaskProgress, 'taskId'>) => void

const cancelled = new Set<string>()
export const cancelTask = (taskId: string): void => void cancelled.add(taskId)

function check(taskId: string): void {
  if (cancelled.has(taskId)) throw Object.assign(new Error('Cancelled.'), { code: 'E_CANCELLED' })
}

/** Forgets a finished task's cancellation. */
export function finished(taskId: string): void {
  cancelled.delete(taskId)
}

/** Runs a statement and throws away whatever it returns. */
async function run(
  session: DbSession,
  sql: string,
  binds: { name: string; value: string | number | null }[] = []
): Promise<number | null> {
  const exec = await session.execute(sql, binds)
  let count: number | null = null
  try {
    for (let r = await exec.next(); r; r = await exec.next()) if (r.rowsAffected !== undefined) count = r.rowsAffected
  } finally {
    await exec.close().catch(() => undefined)
  }
  return count
}

const CODE_KINDS: ObjectKind[] = [
  'view',
  'materialized_view',
  'procedure',
  'function',
  'package',
  'trigger',
  'sequence'
]
const HAS_SOURCE: ObjectKind[] = ['view', 'materialized_view', 'procedure', 'function', 'package', 'trigger']

/** Everything schema compare needs from one schema. */
export async function snapshot(
  session: DbSession,
  schema: string,
  taskId: string,
  report: Report
): Promise<SchemaSnapshot> {
  const engine = session.engine
  const kinds = CODE_KINDS.filter((k) => ENGINES[engine].kinds.includes(k))
  report({ done: 0, phase: 'Listing objects' })
  const tables = await session.listObjects(schema, 'table')
  const objects = (await Promise.all(kinds.map((k) => session.listObjects(schema, k)))).flat()
  const total = tables.length + objects.length
  const snap: SchemaSnapshot = { engine, schema, tables: [], objects: [], errors: [] }
  let done = 0
  for (const t of tables) {
    check(taskId)
    try {
      snap.tables.push({ name: t.name, details: await session.describeTable(schema, t.name) })
    } catch (e) {
      snap.errors.push(`table ${t.name}: ${errorMessage(e)}`)
    }
    report({ done: ++done, total, phase: `Reading ${schema}` })
  }
  for (const o of objects) {
    check(taskId)
    try {
      const entry: SnapshotObject = {
        kind: o.kind,
        name: o.name,
        signature: o.signature,
        table: o.table,
        ddl: await session.objectDdl(o)
      }
      if (HAS_SOURCE.includes(o.kind)) {
        const src = await session.objectSource(o).catch(() => null)
        if (src) entry.source = src.parts.map((p) => p.text.trim()).join('\n\n')
      }
      snap.objects.push(entry)
    } catch (e) {
      snap.errors.push(`${o.kind} ${o.name}: ${errorMessage(e)}`)
    }
    report({ done: ++done, total, phase: `Reading ${schema}` })
  }
  return snap
}

/** Reads a whole table (up to `limit` rows) in key order, for data compare. */
export async function readTable(
  session: DbSession,
  p: { schema: string; table: string; columns: string[]; orderBy: string[]; limit: number },
  taskId: string,
  report: Report
): Promise<{ columns: QueryColumn[]; rows: Cell[][]; truncated: boolean }> {
  const e = session.engine
  const cols = p.columns.map((c) => quoteIdent(c, e)).join(', ')
  let sql = `SELECT ${cols} FROM ${qualifiedName(e, p.schema, p.table)}`
  if (p.orderBy.length) sql += ` ORDER BY ${p.orderBy.map((c) => quoteIdent(c, e)).join(', ')}`
  const exec = await session.execute(sql, [])
  try {
    const r = await exec.next()
    if (!r?.fetch) return { columns: [], rows: [], truncated: false }
    const rows: Cell[][] = []
    for (;;) {
      check(taskId)
      const page = await r.fetch(5000)
      rows.push(...page)
      report({ done: rows.length, phase: `Reading ${p.table}` })
      if (page.length < 5000) return { columns: r.columns ?? [], rows, truncated: false }
      if (rows.length >= p.limit) return { columns: r.columns ?? [], rows: rows.slice(0, p.limit), truncated: true }
    }
  } finally {
    await exec.close().catch(() => undefined)
  }
}

/** Writes a query's rows to a file. A cancelled or failed export leaves no partial file behind. */
export async function exportData(session: DbSession, p: ExportRequest, report: Report): Promise<{ rows: number }> {
  let total: number | undefined
  if (p.countSql) {
    const c = await session.query(p.countSql).catch(() => null)
    const n = Number(c?.rows[0]?.[0])
    if (Number.isFinite(n)) total = n
  }
  report({ done: 0, total, phase: 'Starting' })
  const exec = await session.execute(p.sql, [])
  let written = 0
  let writer: Awaited<ReturnType<typeof createWriter>> | null = null
  try {
    const r = await exec.next()
    if (!r?.fetch) throw new Error('The statement returned no rows to export.')
    writer = await createWriter(p.path, p.format, r.columns ?? [], {
      engine: session.engine,
      table: p.table,
      delimiter: p.delimiter
    })
    for (;;) {
      check(p.taskId)
      const page = await r.fetch(2000)
      await writer.write(page)
      written += page.length
      report({ done: written, total, phase: 'Writing' })
      if (page.length < 2000) break
    }
    await writer.close()
    return { rows: written }
  } catch (e) {
    await writer?.abort()
    await rm(p.path, { force: true }).catch(() => undefined)
    throw e
  } finally {
    await exec.close().catch(() => undefined)
  }
}

const PREVIEW_ROWS = 200

export async function previewImport(
  path: string,
  format: ImportRequest['format'],
  delimiter?: string
): Promise<ImportPreview> {
  const { headers, rows } = await readRows(path, format, delimiter)
  const all = headers ? [headers, ...rows] : rows
  return { rows: all.slice(0, PREVIEW_ROWS + 1), total: all.length }
}

/** Inserts a file's rows into a table in one transaction; any failure undoes the whole import. */
export async function importData(session: DbSession, p: ImportRequest, report: Report): Promise<{ rows: number }> {
  report({ done: 0, phase: 'Reading the file' })
  const { headers, rows: data } = await readRows(p.path, p.format, p.delimiter)
  const rows = headers || !p.header ? data : data.slice(1)
  const body = rows.filter((r) => r.some((v) => v !== ''))
  const e = session.engine
  const T = qualifiedName(e, p.schema, p.table)
  if (!p.mapping.length) throw new Error('Choose at least one column to import.')

  // DDL first: Oracle and MySQL commit it at once anyway.
  for (const sql of p.create ?? []) await run(session, sql)
  const cols = p.mapping.map((m) => quoteIdent(m.column, e)).join(', ')
  const values = p.mapping.map((_, i) => placeholder(e, i + 1).sql).join(', ')
  const insert = `INSERT INTO ${T} (${cols}) VALUES (${values})`
  const names = p.mapping.map((_, i) => placeholder(e, i + 1).name)

  await session.setAutoCommit(false)
  let n = 0
  try {
    if (p.truncate) await run(session, `DELETE FROM ${T}`)
    for (const row of body) {
      if (n % 200 === 0) {
        check(p.taskId)
        report({ done: n, total: body.length, phase: 'Importing' })
      }
      const binds = p.mapping.map((m, i) => {
        const v = row[m.source] ?? ''
        return { name: names[i] as string, value: p.emptyAsNull && v === '' ? null : v }
      })
      try {
        await run(session, insert, binds)
      } catch (err) {
        const line = n + 1 + (p.header && !headers ? 1 : 0)
        throw new Error(`Row ${line} of the file: ${errorMessage(err)}`, { cause: err })
      }
      n++
    }
    await session.commit()
    report({ done: n, total: body.length, phase: 'Done' })
    return { rows: n }
  } catch (err) {
    await session.rollback().catch(() => undefined)
    throw err
  } finally {
    await session.setAutoCommit(true).catch(() => undefined)
  }
}
