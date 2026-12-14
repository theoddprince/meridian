/** Reading files to import and writing exports, page by page. Runs in the DB worker. */
import { open, readFile, stat, type FileHandle } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { Cell, EngineId, QueryColumn } from '@meridian/core'
import type { ExportFormat, ImportFormat } from '@meridian/ipc-contract'
import { parseCsv, sqlLiteral, quoteIdent } from '@meridian/sql-tools'
import { createXlsx, readXlsx } from './xlsx'

const MAX_IMPORT_BYTES = 512 * 1024 * 1024

export function formatOf(path: string): ImportFormat {
  const ext = extname(path).toLowerCase()
  if (ext === '.xlsx') return 'xlsx'
  if (ext === '.json') return 'json'
  return 'csv'
}

/** The rows of a file as text: CSV as written, JSON objects by key, the first Excel sheet. */
export async function readRows(
  path: string,
  format: ImportFormat,
  delimiter?: string
): Promise<{ headers: string[] | null; rows: string[][] }> {
  if ((await stat(path)).size > MAX_IMPORT_BYTES) throw new Error(`${basename(path)} is larger than 512 MB.`)
  if (format === 'xlsx') return { headers: null, rows: await readXlsx(path) }
  const text = await readFile(path, 'utf8')
  if (format === 'csv') return { headers: null, rows: parseCsv(text, delimiter || undefined) }
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (e) {
    throw new Error(`${basename(path)} is not valid JSON: ${(e as Error).message}`, { cause: e })
  }
  // An array of objects, or an object holding one (e.g. { "rows": [...] }).
  if (!Array.isArray(data) && data && typeof data === 'object') {
    data = Object.values(data as Record<string, unknown>).find(Array.isArray) ?? [data]
  }
  if (!Array.isArray(data)) throw new Error('The JSON must be an array of objects.')
  if (data.every((x) => Array.isArray(x))) {
    return { headers: null, rows: (data as unknown[][]).map((r) => r.map(jsonText)) }
  }
  const headers: string[] = []
  const seen = new Set<string>()
  for (const o of data) {
    if (!o || typeof o !== 'object') continue
    for (const k of Object.keys(o as object)) {
      if (seen.has(k)) continue
      seen.add(k)
      headers.push(k)
    }
  }
  const rows = data.map((o) => headers.map((h) => jsonText((o as Record<string, unknown> | null)?.[h])))
  return { headers, rows }
}

/** JSON values as import text; objects and arrays as JSON. NULL becomes empty. */
function jsonText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

// ---------- Writers ----------

export interface RowWriter {
  write(rows: Cell[][]): Promise<void>
  close(): Promise<void>
  /** Stops writing and closes the file; the caller deletes it. */
  abort(): Promise<void>
}

const cellText = (v: Cell): string => (v === null ? '' : typeof v === 'string' ? v : String(v))

/** Writes text through a file handle with a small buffer. */
async function textWriter(
  path: string
): Promise<{ put(s: string): Promise<void>; close(): Promise<void>; fh: FileHandle }> {
  const fh = await open(path, 'w')
  let buf = ''
  const flush = async (): Promise<void> => {
    if (buf) await fh.write(buf)
    buf = ''
  }
  return {
    fh,
    async put(s) {
      buf += s
      if (buf.length > 1 << 20) await flush()
    },
    async close() {
      await flush()
      await fh.close()
    }
  }
}

export async function createWriter(
  path: string,
  format: ExportFormat,
  columns: QueryColumn[],
  opts: { engine: EngineId; table?: { schema: string; name: string }; delimiter?: string }
): Promise<RowWriter> {
  if (format === 'xlsx') {
    return createXlsx(
      path,
      opts.table?.name ?? 'Data',
      columns.map((c) => c.name),
      columns.map((c) => c.kind === 'number')
    )
  }
  const w = await textWriter(path)
  const abort = async (): Promise<void> => void (await w.fh.close().catch(() => undefined))
  if (format === 'csv') {
    const sep = opts.delimiter || ','
    const field = (s: string): string =>
      s.includes(sep) || /[\r\n"]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
    // A byte-order mark lets Excel open UTF-8 CSV with the right characters.
    await w.put(`\uFEFF${columns.map((c) => field(c.name)).join(sep)}\r\n`)
    return {
      write: async (rows) => {
        for (const r of rows) await w.put(`${r.map((v) => field(cellText(v))).join(sep)}\r\n`)
      },
      close: () => w.close(),
      abort
    }
  }
  if (format === 'json') {
    const keys = columns.map((c) => c.name)
    let first = true
    await w.put('[\n')
    return {
      write: async (rows) => {
        for (const r of rows) {
          await w.put(
            `${first ? '' : ',\n'}  ${JSON.stringify(Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null])))}`
          )
          first = false
        }
      },
      close: async () => {
        await w.put('\n]\n')
        await w.close()
      },
      abort
    }
  }
  // SQL INSERT statements.
  const table = opts.table
    ? `${quoteIdent(opts.table.schema, opts.engine)}.${quoteIdent(opts.table.name, opts.engine)}`
    : 'table_name'
  const names = columns.map((c) => quoteIdent(c.name, opts.engine)).join(', ')
  return {
    write: async (rows) => {
      for (const r of rows) {
        const values = columns.map((c, i) => sqlLiteral(r[i] ?? null, c, opts.engine)).join(', ')
        await w.put(`INSERT INTO ${table} (${names}) VALUES (${values});\n`)
      }
    },
    close: () => w.close(),
    abort
  }
}
