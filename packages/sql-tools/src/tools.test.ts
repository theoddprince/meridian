import { describe, expect, it } from 'vitest'
import type { QueryColumn } from '@meridian/core'
import { findBinds } from './binds'
import { identifierChainAt, tableRefs } from './completion'
import { quoteIdent, toCsv, toInsert, toJson, toTsv } from './export'

describe('findBinds', () => {
  const names = (sql: string, engine: Parameters<typeof findBinds>[1]): string[] =>
    findBinds(sql, engine).map((b) => b.name)

  it('finds Oracle named binds once each, ignoring strings, comments and :=', () => {
    expect(names(`SELECT :id, ':nope', :Name FROM t WHERE x = :id -- :c\n AND y := 1`, 'oracle')).toEqual([
      ':id',
      ':Name'
    ])
  })

  it('ignores :NEW and :OLD and parameters inside routine definitions', () => {
    expect(names('UPDATE t SET a = :new_value WHERE b = :old', 'oracle')).toEqual([':new_value'])
    expect(
      names('CREATE OR REPLACE TRIGGER x BEFORE INSERT ON t FOR EACH ROW BEGIN :NEW.a := :b; END;', 'oracle')
    ).toEqual([])
  })

  it('finds PostgreSQL $n placeholders but not casts or dollar quotes', () => {
    expect(names(`SELECT $1::int, $2, $1, x::text, $$ $3 $$`, 'postgres')).toEqual(['$1', '$2'])
  })

  it('numbers anonymous ? placeholders by occurrence', () => {
    expect(findBinds(`SELECT ? , '?', ?`, 'mysql')).toEqual([
      { name: '?1', label: '? #1' },
      { name: '?2', label: '? #2' }
    ])
  })

  it('skips SQL Server variables the batch declares, and system functions', () => {
    const sql = `DECLARE @a int = 1, @b varchar(10) = (SELECT TOP 1 name FROM t WHERE id = @c);
SELECT @a, @b, @c, @@ROWCOUNT, @d`
    expect(names(sql, 'mssql')).toEqual(['@c', '@d'])
  })

  it('finds every SQLite placeholder style', () => {
    expect(names('SELECT :a, @b, $c, ?, ?7', 'sqlite')).toEqual([':a', '@b', '$c', '?1', '?7'])
  })
})

describe('completion helpers', () => {
  it('reads the identifier chain before the cursor', () => {
    expect(identifierChainAt('SELECT o.na', 11)).toEqual({ qualifiers: ['o'], prefix: 'na', prefixStart: 9 })
    expect(identifierChainAt('FROM sales . ', 13)).toEqual({ qualifiers: ['sales'], prefix: '', prefixStart: 13 })
    expect(identifierChainAt('SELECT "My Schema"."T 1".c', 26).qualifiers).toEqual(['My Schema', 'T 1'])
    expect(identifierChainAt('SELECT co', 9)).toEqual({ qualifiers: [], prefix: 'co', prefixStart: 7 })
  })

  it('finds tables and aliases', () => {
    const sql = `SELECT * FROM sales.orders o JOIN customers AS c ON c.id = o.cid, items
      LEFT JOIN "Odd Table" ot USING (x) WHERE EXISTS (SELECT 1 FROM t2) ORDER BY 1`
    expect(tableRefs(sql, 'postgres')).toEqual([
      { schema: 'sales', name: 'orders', alias: 'o' },
      { schema: undefined, name: 'customers', alias: 'c' },
      { schema: undefined, name: 'items', alias: undefined },
      { schema: undefined, name: 'Odd Table', alias: 'ot' },
      { schema: undefined, name: 't2', alias: undefined }
    ])
    expect(tableRefs('UPDATE dbo.t SET a = 1', 'mssql')).toEqual([{ schema: 'dbo', name: 't', alias: undefined }])
    expect(tableRefs('INSERT INTO t (a) VALUES (1)', 'mysql')).toEqual([
      { schema: undefined, name: 't', alias: undefined }
    ])
  })
})

describe('export formats', () => {
  const cols: QueryColumn[] = [
    { name: 'id', kind: 'number' },
    { name: 'name', kind: 'text' },
    { name: 'amount', kind: 'number' }
  ]
  const rows = [
    [1, 'Ann "A", Jr.', '12.50'],
    [2, null, null]
  ]

  it('writes CSV with quoting and a header', () => {
    expect(toCsv(cols, rows)).toBe('id,name,amount\r\n1,"Ann ""A"", Jr.",12.50\r\n2,,')
  })

  it('writes TSV for the clipboard', () => {
    expect(toTsv(cols, [[1, 'a\tb', null]], true)).toBe('id\tname\tamount\n1\t"a\tb"\t')
  })

  it('writes JSON objects', () => {
    expect(JSON.parse(toJson(cols, rows))).toEqual([
      { id: 1, name: 'Ann "A", Jr.', amount: '12.50' },
      { id: 2, name: null, amount: null }
    ])
  })

  it('writes INSERT statements with engine-specific quoting', () => {
    expect(toInsert('t', cols, rows, 'postgres')).toBe(
      `INSERT INTO t (id, name, amount) VALUES (1, 'Ann "A", Jr.', 12.50);\nINSERT INTO t (id, name, amount) VALUES (2, NULL, NULL);`
    )
    expect(quoteIdent('Name', 'postgres')).toBe('"Name"')
    expect(quoteIdent('NAME', 'oracle')).toBe('NAME')
    expect(quoteIdent('order id', 'mssql')).toBe('[order id]')
    expect(quoteIdent('x`y', 'mysql')).toBe('`x``y`')
  })
})
