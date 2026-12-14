import { describe, expect, it } from 'vitest'
import type { QueryColumn, TableDetails } from '@meridian/core'
import {
  compareData,
  compareSchemas,
  dataSyncScript,
  diffLines,
  retarget,
  scriptText,
  syncScript,
  type SchemaSnapshot
} from './compare'
import { columnNameFor, detectDelimiter, inferColumns, parseCsv } from './import'
import { aliasFor, buildQuery, filterValue, type QueryModel } from './query-builder'

const col = (name: string, dataType: string, extra: Partial<TableDetails['columns'][number]> = {}) => ({
  name,
  dataType,
  nullable: true,
  primaryKey: false,
  position: 0,
  ...extra
})

const customers: TableDetails = {
  columns: [col('id', 'integer', { nullable: false, primaryKey: true }), col('name', 'text')],
  constraints: [{ name: 'customers_pkey', type: 'primary', columns: ['id'] }],
  indexes: [{ name: 'customers_pkey', columns: ['id'], unique: true, primary: true }]
}

function snapshots(): { source: SchemaSnapshot; target: SchemaSnapshot } {
  const orders: TableDetails = {
    columns: [col('id', 'integer', { nullable: false }), col('customer_id', 'integer'), col('qty', 'bigint')],
    constraints: [
      { name: 'orders_pkey', type: 'primary', columns: ['id'] },
      {
        name: 'orders_customer_fk',
        type: 'foreign',
        columns: ['customer_id'],
        refSchema: 'dev',
        refTable: 'customers',
        refColumns: ['id']
      }
    ],
    indexes: [
      {
        name: 'ix_orders_customer',
        columns: ['customer_id'],
        unique: false,
        primary: false,
        definition: 'CREATE INDEX ix_orders_customer ON dev.orders USING btree (customer_id)'
      }
    ]
  }
  const oldOrders: TableDetails = {
    columns: [col('id', 'integer', { nullable: false }), col('qty', 'integer'), col('legacy', 'text')],
    constraints: [{ name: 'orders_pkey', type: 'primary', columns: ['id'] }],
    indexes: []
  }
  const source: SchemaSnapshot = {
    engine: 'postgres',
    schema: 'dev',
    tables: [
      { name: 'customers', details: customers },
      { name: 'orders', details: orders }
    ],
    objects: [
      { kind: 'view', name: 'v_orders', ddl: 'CREATE OR REPLACE VIEW dev.v_orders AS\n SELECT id FROM dev.orders;' },
      { kind: 'function', name: 'f', signature: 'x integer', ddl: 'CREATE FUNCTION dev.f(x integer) ...;' }
    ],
    errors: []
  }
  const target: SchemaSnapshot = {
    engine: 'postgres',
    schema: 'prod',
    tables: [
      { name: 'orders', details: oldOrders },
      { name: 'audit', details: customers }
    ],
    objects: [
      { kind: 'view', name: 'v_orders', ddl: 'CREATE OR REPLACE VIEW prod.v_orders AS\n SELECT id FROM prod.orders;' },
      { kind: 'function', name: 'f', signature: 'x integer', ddl: 'CREATE FUNCTION prod.f(x integer) old;' }
    ],
    errors: []
  }
  return { source, target }
}

describe('diffLines', () => {
  it('aligns unchanged lines and marks the rest', () => {
    expect(diffLines('a\nb\nc\nd', 'a\nc\nx\nd')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'remove', text: 'b' },
      { kind: 'same', text: 'c' },
      { kind: 'add', text: 'x' },
      { kind: 'same', text: 'd' }
    ])
  })
})

describe('retarget', () => {
  it('rewrites schema-qualified names in every quoting style', () => {
    expect(retarget('SELECT * FROM dev.t JOIN "dev"."u" ON x.dev = 1', 'postgres', 'dev', 'prod')).toBe(
      'SELECT * FROM prod.t JOIN prod."u" ON x.dev = 1'
    )
    expect(retarget('FROM [dev].[t], `dev`.t', 'mssql', 'dev', 'Prod Area')).toBe('FROM [Prod Area].[t], [Prod Area].t')
  })
})

describe('compareSchemas', () => {
  it('finds missing, extra and changed objects, matching views across schema names', () => {
    const { source, target } = snapshots()
    const diff = compareSchemas(source, target)
    const status = Object.fromEntries(diff.map((d) => [`${d.kind} ${d.name}`, d.status]))
    expect(status).toEqual({
      'table customers': 'missing',
      'table orders': 'changed',
      'table audit': 'extra',
      'view v_orders': 'same',
      'function f': 'changed'
    })
    expect(diff.find((d) => d.name === 'orders')?.changes).toEqual([
      'column customer_id is missing',
      'column qty: type integer → bigint',
      'column legacy is extra',
      'foreign key (customer_id) → customers (id) is missing',
      'index (customer_id) is missing'
    ])
  })

  it('writes a sync script in a safe order, without drops unless asked', () => {
    const { source, target } = snapshots()
    const diff = compareSchemas(source, target)
    const { statements, warnings } = syncScript(source, target, diff)
    expect(warnings).toEqual([])
    expect(statements).toEqual([
      'CREATE TABLE prod.customers (\n  id integer NOT NULL,\n  name text,\n  CONSTRAINT customers_pkey PRIMARY KEY (id)\n)',
      'ALTER TABLE prod.orders DROP COLUMN legacy',
      'ALTER TABLE prod.orders ALTER COLUMN qty TYPE bigint USING qty::bigint',
      'ALTER TABLE prod.orders ADD COLUMN customer_id integer',
      'CREATE INDEX ix_orders_customer ON prod.orders USING btree (customer_id)',
      'ALTER TABLE prod.orders ADD CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES prod.customers (id)',
      'CREATE FUNCTION prod.f(x integer) ...;'
    ])
    const withDrops = syncScript(source, target, diff, { dropExtra: true }).statements
    expect(withDrops[0]).toBe('DROP TABLE prod.audit')
  })

  it('refuses a sync script across engines', () => {
    const { source, target } = snapshots()
    expect(syncScript({ ...source, engine: 'mysql' }, target, []).warnings[0]).toMatch(/same kind of database/)
  })

  it('separates statements as each engine expects', () => {
    expect(scriptText('postgres', ['A', 'B;', '-- note'])).toBe('A;\n\nB;\n\n-- note\n')
    expect(scriptText('mssql', ['A;', 'B'])).toBe('A\nGO\n\nB\nGO\n')
    expect(scriptText('oracle', ['CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;\n/'])).toBe(
      'CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;\n/\n'
    )
  })
})

describe('compareData', () => {
  const columns: QueryColumn[] = [
    { name: 'id', kind: 'number' },
    { name: 'name', kind: 'text' },
    { name: 'price', kind: 'number' }
  ]
  it('matches rows on the key, numbers by value', () => {
    const diff = compareData(
      [0],
      [
        [1, 'a', '1.50'],
        [2, 'b', 2],
        [3, 'c', 3]
      ],
      [
        ['1', 'a', 1.5],
        [2, 'B', 2],
        [4, 'd', 4]
      ]
    )
    expect(diff.same).toBe(1)
    expect(diff.missing).toEqual([[3, 'c', 3]])
    expect(diff.extra).toEqual([[4, 'd', 4]])
    expect(diff.changed).toEqual([{ source: [2, 'b', 2], target: [2, 'B', 2], columns: [1] }])
    expect(dataSyncScript('postgres', { schema: 's', name: 't' }, columns, [0], diff, { deleteExtra: true })).toEqual([
      'DELETE FROM s.t WHERE id = 4',
      "UPDATE s.t SET name = 'b' WHERE id = 2",
      "INSERT INTO s.t (id, name, price) VALUES (3, 'c', 3)"
    ])
  })
})

describe('buildQuery', () => {
  const model: QueryModel = {
    tables: [
      { id: 'a', schema: 'shop', name: 'orders', alias: 'o' },
      { id: 'b', schema: 'shop', name: 'customers', alias: 'c' }
    ],
    joins: [{ left: 'a', right: 'b', type: 'LEFT', on: [{ left: 'customer_id', right: 'id' }] }],
    columns: [
      { table: 'b', column: 'name' },
      { table: 'a', column: 'total', aggregate: 'SUM', alias: 'spent' }
    ],
    filters: [
      { table: 'a', column: 'status', op: 'IN', value: "paid, 'sent, late'" },
      { table: 'b', column: 'email', op: 'IS NOT NULL', value: '' }
    ],
    sorts: [{ table: 'b', column: 'name', dir: 'ASC' }],
    distinct: false,
    limit: 10
  }

  it('joins, filters, groups and limits in each dialect', () => {
    expect(buildQuery('postgres', model)).toBe(
      [
        'SELECT c.name,',
        '       SUM(o.total) AS spent',
        'FROM shop.orders o',
        'LEFT OUTER JOIN shop.customers c ON o.customer_id = c.id',
        "WHERE o.status IN ('paid', 'sent, late')",
        '  AND c.email IS NOT NULL',
        'GROUP BY c.name',
        'ORDER BY c.name ASC',
        'LIMIT 10'
      ].join('\n')
    )
    expect(buildQuery('mssql', model)).toMatch(/^SELECT TOP \(10\) c\.name/)
    expect(buildQuery('oracle', model)).toMatch(/FETCH FIRST 10 ROWS ONLY$/)
  })

  it('cross-joins tables that have no join', () => {
    expect(buildQuery('sqlite', { ...model, joins: [], columns: [], filters: [], sorts: [], limit: undefined })).toBe(
      'SELECT *\nFROM shop.orders o\nCROSS JOIN shop.customers c'
    )
  })

  it('quotes values unless they are numbers, literals or binds', () => {
    expect(filterValue('42', 'postgres')).toBe('42')
    expect(filterValue("O'Hara", 'postgres')).toBe("'O''Hara'")
    expect(filterValue(':id', 'oracle')).toBe(':id')
    expect(filterValue('Ünal', 'mssql')).toBe("N'Ünal'")
    expect(aliasFor('order_items', ['oi'])).toBe('oi2')
  })
})

describe('import helpers', () => {
  it('parses CSV with quotes, separators and line breaks inside fields', () => {
    const text = '﻿id;name;note\r\n1;"Smith; J.";"said ""hi""\nthen left"\r\n2;Lee;\r\n'
    expect(detectDelimiter(text)).toBe(';')
    expect(parseCsv(text)).toEqual([
      ['id', 'name', 'note'],
      ['1', 'Smith; J.', 'said "hi"\nthen left'],
      ['2', 'Lee', '']
    ])
  })

  it('infers column types and names for a new table', () => {
    const cols = inferColumns(
      'postgres',
      ['Order ID', 'amount', 'paid', 'day', 'at', 'note'],
      [
        ['1', '9.50', 'true', '2024-01-02', '2024-01-02 10:00:00', 'x'],
        ['20000000000', '', 'false', '2024-02-03', '2024-02-03', 'a longer note']
      ]
    )
    expect(cols.map((c) => `${c.name} ${c.dataType}`)).toEqual([
      'Order_ID bigint',
      'amount numeric',
      'paid boolean',
      'day date',
      'at timestamp',
      'note varchar(50)'
    ])
    expect(columnNameFor('  ', 3)).toBe('column_4')
  })
})
