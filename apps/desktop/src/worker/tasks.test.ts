import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTableSql } from '@meridian/core'
import { openSession, type DbSession } from '@meridian/core/drivers'
import type { ExportFormat } from '@meridian/ipc-contract'
import { inferColumns } from '@meridian/sql-tools'
import { exportData, importData, previewImport, snapshot } from './tasks'
import { columnLetters, createXlsx, readXlsx } from './xlsx'

const dir = mkdtempSync(join(tmpdir(), 'meridian-tasks-'))
const file = join(dir, 'data.db')
let session: DbSession
const quiet = (): void => undefined

beforeAll(async () => {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, born TEXT, note TEXT);
    INSERT INTO people VALUES
      (1, 'Ada', 9.5, '1815-12-10', 'first, "quoted"'),
      (2, 'Brian', NULL, '1942-01-08', 'line1
line2'),
      (3, 'Chloé <&>', 7, NULL, NULL);
    CREATE VIEW v_people AS SELECT id, name FROM people;
  `)
  db.close()
  session = await openSession(
    { id: 't', name: 't', engine: 'sqlite', environment: 'dev', savePassword: false, filePath: file },
    {}
  )
})

afterAll(async () => {
  await session?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('xlsx', () => {
  it('names columns like Excel', () => {
    expect([0, 25, 26, 27, 701, 702].map(columnLetters)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA'])
  })

  it('writes a workbook it can read back', async () => {
    const path = join(dir, 'round.xlsx')
    const w = await createXlsx(path, 'Sheet', ['n', 'text', 'flag'], [true, false, false])
    await w.write([
      [1, 'a < b & c', true],
      ['12345678901234567890', '', false],
      [null, 'é\u0001ok', null]
    ])
    await w.close()
    expect(await readXlsx(path)).toEqual([
      ['n', 'text', 'flag'],
      ['1', 'a < b & c', 'true'],
      // Too many digits for a double: kept as text.
      ['12345678901234567890', '', 'false'],
      ['', 'éok']
    ])
  })
})

describe('export and import', () => {
  const formats: ExportFormat[] = ['csv', 'json', 'xlsx', 'sql']

  for (const format of formats) {
    it(`exports ${format}${format === 'sql' ? '' : ' and imports it into a new table'}`, async () => {
      const path = join(dir, `people.${format}`)
      const r = await exportData(
        session,
        {
          sessionId: '',
          taskId: `x-${format}`,
          sql: 'SELECT id, name, score, born, note FROM people ORDER BY id',
          countSql: 'SELECT COUNT(*) FROM people',
          format,
          path,
          table: { schema: 'main', name: 'people' }
        },
        quiet
      )
      expect(r.rows).toBe(3)
      if (format === 'sql') {
        const text = readFileSync(path, 'utf8')
        expect(text).toContain(
          `INSERT INTO main.people (id, name, score, born, note) VALUES (2, 'Brian', NULL, '1942-01-08', 'line1\nline2');`
        )
        return
      }
      const preview = await previewImport(path, format)
      expect(preview.total).toBe(4)
      const [headers, ...rows] = preview.rows
      expect(headers).toEqual(['id', 'name', 'score', 'born', 'note'])
      const columns = inferColumns('sqlite', headers as string[], rows)
      const table = `imported_${format}`
      const done = await importData(
        session,
        {
          sessionId: '',
          taskId: `i-${format}`,
          path,
          format,
          header: true,
          schema: 'main',
          table,
          create: createTableSql('sqlite', { schema: 'main', name: table, columns }),
          truncate: false,
          mapping: columns.map((c, i) => ({ source: i, column: c.name })),
          emptyAsNull: true
        },
        quiet
      )
      expect(done.rows).toBe(3)
      const back = await session.query(`SELECT id, name, score, born, note FROM ${table} ORDER BY id`)
      expect(back.rows).toEqual([
        [1, 'Ada', 9.5, '1815-12-10', 'first, "quoted"'],
        [2, 'Brian', null, '1942-01-08', 'line1\nline2'],
        [3, 'Chloé <&>', 7, null, null]
      ])
    })
  }

  it('undoes the whole import when a row fails', async () => {
    const path = join(dir, 'bad.csv')
    writeFileSync(path, 'id,name\n10,ok\n11,\n')
    await expect(
      importData(
        session,
        {
          sessionId: '',
          taskId: 'bad',
          path,
          format: 'csv',
          header: true,
          schema: 'main',
          table: 'people',
          truncate: true,
          mapping: [
            { source: 0, column: 'id' },
            { source: 1, column: 'name' }
          ],
          emptyAsNull: true
        },
        quiet
      )
    ).rejects.toThrow(/Row 3 of the file: .*NOT NULL/)
    // Neither the delete nor the first insert stayed.
    expect((await session.query('SELECT COUNT(*) FROM people')).rows[0]?.[0]).toBe(3)
  })
})

describe('snapshot', () => {
  it('reads tables and objects with their source', async () => {
    const snap = await snapshot(session, 'main', 'snap', quiet)
    expect(snap.tables.map((t) => t.name)).toContain('people')
    const view = snap.objects.find((o) => o.name === 'v_people')
    expect(view?.ddl).toContain('CREATE VIEW v_people')
    expect(view?.source).toContain('DROP VIEW IF EXISTS')
    expect(snap.errors).toEqual([])
  })
})
