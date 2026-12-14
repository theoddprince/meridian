/**
 * Minimal Excel (.xlsx) support without dependencies: a streaming writer for exports and a reader for the
 * first sheet of a workbook for imports. An .xlsx file is a zip of XML parts.
 */
import { open, readFile, type FileHandle } from 'node:fs/promises'
import { createDeflateRaw, crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Cell } from '@meridian/core'

// ---------- Zip writing (deflate, data descriptors, no zip64: up to 4 GB) ----------

interface Entry {
  name: Buffer
  crc: number
  csize: number
  usize: number
  offset: number
}

const DOS_TIME = 0
const DOS_DATE = (1 << 5) | 1 // 1980-01-01
const FLAGS = 0x0808 // data descriptor follows, UTF-8 names

class ZipWriter {
  private offset = 0
  private entries: Entry[] = []
  private constructor(private readonly fh: FileHandle) {}

  static async create(path: string): Promise<ZipWriter> {
    return new ZipWriter(await open(path, 'w'))
  }

  private async write(buf: Buffer): Promise<void> {
    await this.fh.write(buf)
    this.offset += buf.length
  }

  private localHeader(name: Buffer): Buffer {
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(FLAGS, 6)
    h.writeUInt16LE(8, 8)
    h.writeUInt16LE(DOS_TIME, 10)
    h.writeUInt16LE(DOS_DATE, 12)
    h.writeUInt16LE(name.length, 26)
    return Buffer.concat([h, name])
  }

  private async finishEntry(e: Entry): Promise<void> {
    const d = Buffer.alloc(16)
    d.writeUInt32LE(0x08074b50, 0)
    d.writeUInt32LE(e.crc >>> 0, 4)
    d.writeUInt32LE(e.csize, 8)
    d.writeUInt32LE(e.usize, 12)
    await this.write(d)
    this.entries.push(e)
  }

  async addFile(path: string, text: string): Promise<void> {
    const name = Buffer.from(path, 'utf8')
    const data = Buffer.from(text, 'utf8')
    const entry: Entry = { name, crc: crc32(data), csize: 0, usize: data.length, offset: this.offset }
    await this.write(this.localHeader(name))
    const packed = deflateRawSync(data)
    entry.csize = packed.length
    await this.write(packed)
    await this.finishEntry(entry)
  }

  /** Starts an entry whose content is written piece by piece. */
  async begin(path: string): Promise<{ write(text: string): Promise<void>; end(): Promise<void> }> {
    const name = Buffer.from(path, 'utf8')
    const entry: Entry = { name, crc: 0, csize: 0, usize: 0, offset: this.offset }
    await this.write(this.localHeader(name))
    const deflate = createDeflateRaw()
    let chain = Promise.resolve()
    let failed: unknown = null
    deflate.on('data', (chunk: Buffer) => {
      entry.csize += chunk.length
      chain = chain.then(() => this.write(chunk)).catch((e: unknown) => void (failed = e))
    })
    const ended = new Promise<void>((resolve, reject) => {
      deflate.on('end', resolve)
      deflate.on('error', reject)
    })
    return {
      write: async (text) => {
        if (failed) throw failed
        const buf = Buffer.from(text, 'utf8')
        entry.crc = crc32(buf, entry.crc)
        entry.usize += buf.length
        await new Promise<void>((r) => deflate.write(buf, () => r()))
        // Keep the queue of compressed output short.
        await chain
      },
      end: async () => {
        deflate.end()
        await ended
        await chain
        if (failed) throw failed
        await this.finishEntry(entry)
      }
    }
  }

  async close(): Promise<void> {
    const start = this.offset
    for (const e of this.entries) {
      const h = Buffer.alloc(46)
      h.writeUInt32LE(0x02014b50, 0)
      h.writeUInt16LE(20, 4)
      h.writeUInt16LE(20, 6)
      h.writeUInt16LE(FLAGS, 8)
      h.writeUInt16LE(8, 10)
      h.writeUInt16LE(DOS_TIME, 12)
      h.writeUInt16LE(DOS_DATE, 14)
      h.writeUInt32LE(e.crc >>> 0, 16)
      h.writeUInt32LE(e.csize, 20)
      h.writeUInt32LE(e.usize, 24)
      h.writeUInt16LE(e.name.length, 28)
      h.writeUInt32LE(e.offset, 42)
      await this.write(Buffer.concat([h, e.name]))
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(this.entries.length, 8)
    end.writeUInt16LE(this.entries.length, 10)
    end.writeUInt32LE(this.offset - start, 12)
    end.writeUInt32LE(start, 16)
    await this.write(end)
    await this.fh.close()
  }

  async abort(): Promise<void> {
    await this.fh.close().catch(() => undefined)
  }
}

// ---------- Workbook writing ----------

/** Code points XML 1.0 cannot carry: most control characters, and U+FFFE / U+FFFF. */
const xmlInvalid = (code: number): boolean =>
  (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0xfffe || code === 0xffff

const xmlText = (s: string): string =>
  [...s]
    .filter((ch) => !xmlInvalid(ch.codePointAt(0) ?? 0))
    .join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

export function columnLetters(i: number): string {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

const MAX_CELL = 32767
const NUM = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/

function cellXml(v: Cell, ref: string, numeric: boolean, style = 0): string {
  const s = style ? ` s="${style}"` : ''
  if (v === null) return ''
  if (typeof v === 'boolean') return `<c r="${ref}" t="b"${s}><v>${v ? 1 : 0}</v></c>`
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${v}</v></c>`
  const text = String(v)
  // Numbers that fit a double without losing digits are written as numbers; longer ones stay text.
  if (numeric && NUM.test(text) && text.replace(/^-|\.|e.*$/gi, '').length <= 15)
    return `<c r="${ref}"${s}><v>${text}</v></c>`
  return `<c r="${ref}" t="inlineStr"${s}><is><t xml:space="preserve">${xmlText(text.slice(0, MAX_CELL))}</t></is></c>`
}

const PARTS: Record<string, string> = {
  '[Content_Types].xml':
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>',
  '_rels/.rels':
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>',
  'xl/_rels/workbook.xml.rels':
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>',
  'xl/styles.xml':
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>' +
    '<cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>'
}

export interface XlsxWriter {
  /** Adds rows; numeric columns are written as numbers. */
  write(rows: Cell[][]): Promise<void>
  close(): Promise<void>
  abort(): Promise<void>
}

/** Starts a one-sheet workbook with a bold header row. */
export async function createXlsx(
  path: string,
  sheetName: string,
  headers: string[],
  numeric: boolean[]
): Promise<XlsxWriter> {
  const zip = await ZipWriter.create(path)
  try {
    for (const [name, text] of Object.entries(PARTS)) await zip.addFile(name, text)
    const safeName = xmlText(sheetName.replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet1')
    await zip.addFile(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<sheets><sheet name="${safeName}" sheetId="1" r:id="rId1"/></sheets></workbook>`
    )
    const sheet = await zip.begin('xl/worksheets/sheet1.xml')
    await sheet.write(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<sheetData>'
    )
    const letters = headers.map((_, i) => columnLetters(i))
    let r = 1
    await sheet.write(`<row r="1">${headers.map((h, i) => cellXml(h, `${letters[i]}1`, false, 1)).join('')}</row>`)
    return {
      async write(rows) {
        let chunk = ''
        for (const row of rows) {
          r++
          chunk += `<row r="${r}">${row.map((v, i) => cellXml(v, `${letters[i] ?? columnLetters(i)}${r}`, Boolean(numeric[i]))).join('')}</row>`
        }
        await sheet.write(chunk)
      },
      async close() {
        await sheet.write('</sheetData></worksheet>')
        await sheet.end()
        await zip.close()
      },
      abort: () => zip.abort()
    }
  } catch (e) {
    await zip.abort()
    throw e
  }
}

// ---------- Workbook reading ----------

/** The files of a zip archive, inflated on demand. */
function readZip(buf: Buffer): Map<string, () => Buffer> {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('This is not an Excel (.xlsx) file.')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const files = new Map<string, () => Buffer>()
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The .xlsx file is damaged.')
    const method = buf.readUInt16LE(p + 10)
    const csize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    files.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
      const data = buf.subarray(start, start + csize)
      return method === 0 ? Buffer.from(data) : inflateRawSync(data)
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return files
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

/** All <t> texts of an element, joined (rich text has several runs). */
const texts = (xml: string): string =>
  [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1] ?? '')).join('')

const attr = (attrs: string, name: string): string | undefined => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1]

/** Built-in number formats that are dates or times. */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])

function excelDate(serial: number): string {
  const ms = Math.round((serial - 25569) * 86_400_000)
  const iso = new Date(ms).toISOString()
  return Number.isInteger(serial) ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ')
}

function columnIndex(ref: string): number {
  let n = 0
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** The first sheet of a workbook as rows of text; dates become ISO text. */
export async function readXlsx(path: string): Promise<string[][]> {
  const files = readZip(await readFile(path))
  const text = (name: string): string => {
    const f = files.get(name)
    return f ? f().toString('utf8') : ''
  }
  const workbook = text('xl/workbook.xml')
  const firstId = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1]
  const rels = text('xl/_rels/workbook.xml.rels')
  let target = 'worksheets/sheet1.xml'
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    if (attr(m[1] ?? '', 'Id') === firstId) target = attr(m[1] ?? '', 'Target') ?? target
  }
  const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`
  const sheet = text(sheetPath)
  if (!sheet) throw new Error('The workbook has no worksheet.')
  const shared = [...text('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1] ?? ''))

  // Which cell styles show dates.
  const styles = text('xl/styles.xml')
  const customDates = new Set(
    [...styles.matchAll(/<numFmt\b([^>]*)\/?>/g)]
      .filter((m) => /[dmyhs]/i.test((attr(m[1] ?? '', 'formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]/g, '')))
      .map((m) => Number(attr(m[1] ?? '', 'numFmtId')))
  )
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? ''
  const dateStyle = [...xfs.matchAll(/<xf\b([^>]*)/g)].map((m) => {
    const id = Number(attr(m[1] ?? '', 'numFmtId') ?? 0)
    return DATE_FORMATS.has(id) || customDates.has(id)
  })

  const rows: string[][] = []
  for (const r of sheet.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g)) {
    const rowNumber = Number(attr(r[1] ?? r[3] ?? '', 'r') ?? rows.length + 1)
    while (rows.length < rowNumber - 1) rows.push([])
    const row: string[] = []
    for (const c of (r[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] ?? ''
      const body = c[2] ?? ''
      const ref = attr(attrs, 'r')
      const index = ref ? columnIndex(ref) : row.length
      const type = attr(attrs, 't')
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
      let value = ''
      if (type === 's') value = shared[Number(v)] ?? ''
      else if (type === 'inlineStr') value = texts(body)
      else if (type === 'b') value = v === '1' ? 'true' : 'false'
      else if (v !== undefined) {
        value = decode(v)
        const style = Number(attr(attrs, 's') ?? 0)
        if ((type === undefined || type === 'n') && dateStyle[style] && /^-?\d+(\.\d+)?$/.test(value)) {
          value = excelDate(Number(value))
        }
      }
      while (row.length < index) row.push('')
      row[index] = value
    }
    rows.push(row)
  }
  return rows
}
