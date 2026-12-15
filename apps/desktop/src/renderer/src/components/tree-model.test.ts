import { describe, expect, it } from 'vitest'
import { databaseConnectionId, type ConnectionSummary } from '@meridian/core'
import { key } from '../store'
import { buildTree, rowLabel, type TreeInput } from './tree-model'

const conn = (id: string, name: string, group?: string): ConnectionSummary => ({
  id,
  name,
  group,
  engine: 'postgres',
  environment: 'dev',
  savePassword: false,
  showAllDatabases: false,
  hasPassword: false,
  hasSshPassword: false,
  hasSshPassphrase: false
})

const base: TreeInput = {
  connections: [conn('a', 'Alpha', 'Prod'), conn('b', 'Beta'), conn('c', 'Gamma', 'Prod')],
  sessions: {},
  connecting: {},
  connectErrors: {},
  expanded: {},
  databases: {},
  schemas: {},
  objects: {},
  columns: {},
  filter: '',
  showSystem: false
}

const labels = (input: TreeInput): string[] => buildTree(input).map(rowLabel)

describe('buildTree', () => {
  it('puts groups first and sorts connections by name', () => {
    expect(labels(base)).toEqual(['Prod', 'Alpha', 'Gamma', 'Beta'])
  })

  it('hides a collapsed group', () => {
    expect(labels({ ...base, expanded: { [key('g', 'Prod')]: false } })).toEqual(['Prod', 'Beta'])
  })

  it('shows schemas (default first, system hidden) and kind folders when connected', () => {
    const tree = labels({
      ...base,
      connections: [conn('b', 'Beta')],
      sessions: { b: {} },
      expanded: { [key('c', 'b')]: true, [key('s', 'b', 'public')]: true },
      schemas: {
        b: {
          status: 'ready',
          items: [
            { name: 'app', isDefault: false, isSystem: false },
            { name: 'pg_catalog', isDefault: false, isSystem: true },
            { name: 'public', isDefault: true, isSystem: false }
          ]
        }
      }
    })
    expect(tree.slice(0, 4)).toEqual(['Beta', 'public', 'Tables', 'Views'])
    expect(tree).toContain('app')
    expect(tree).not.toContain('pg_catalog')
  })

  it('filters objects and shows matched/total counts', () => {
    const rows = buildTree({
      ...base,
      connections: [conn('b', 'Beta')],
      sessions: { b: {} },
      filter: 'cust',
      expanded: { [key('c', 'b')]: true, [key('s', 'b', 'public')]: true, [key('k', 'b', 'public', 'table')]: true },
      schemas: { b: { status: 'ready', items: [{ name: 'public', isDefault: true, isSystem: false }] } },
      objects: {
        [key('b', 'public', 'table')]: {
          status: 'ready',
          items: [
            { schema: 'public', kind: 'table', name: 'customers' },
            { schema: 'public', kind: 'table', name: 'orders' }
          ]
        }
      }
    })
    const folder = rows.find((r) => r.type === 'folder' && r.kind === 'table')
    expect(folder?.type === 'folder' && folder.count).toBe('1/2')
    expect(rows.map(rowLabel)).toContain('customers')
    expect(rows.map(rowLabel)).not.toContain('orders')
  })

  it('shows loading and error rows', () => {
    const tree = buildTree({
      ...base,
      connections: [conn('b', 'Beta')],
      sessions: { b: {} },
      expanded: { [key('c', 'b')]: true },
      schemas: { b: { status: 'error', error: 'permission denied' } }
    })
    expect(tree[1]).toMatchObject({ type: 'status', status: 'error', text: 'permission denied' })
  })

  describe('databases', () => {
    const server: ConnectionSummary = { ...conn('b', 'Beta'), showAllDatabases: true }
    const other = databaseConnectionId('b', 'sales')
    const listed: TreeInput = {
      ...base,
      connections: [server, { ...server, id: other, name: 'Beta / sales', database: 'sales' }],
      sessions: { b: {} },
      expanded: { [key('c', 'b')]: true },
      databases: {
        b: {
          status: 'ready',
          items: [
            { name: 'sales', isDefault: false, isSystem: false },
            { name: 'master', isDefault: false, isSystem: true },
            { name: 'postgres', isDefault: true, isSystem: false }
          ]
        }
      },
      schemas: { b: { status: 'ready', items: [{ name: 'public', isDefault: true, isSystem: false }] } }
    }

    it('lists the databases under the connection, its own first, without listing them as connections', () => {
      expect(labels(listed)).toEqual(['Beta', 'postgres', 'sales'])
      const sales = buildTree(listed).find((r) => r.type === 'database' && r.database === 'sales')
      expect(sales).toMatchObject({ connectionId: other, connected: false, expanded: false })
    })

    it("shows a database's schemas under it, from that database's own connection", () => {
      const tree = buildTree({
        ...listed,
        sessions: { b: {}, [other]: {} },
        expanded: { ...listed.expanded, [key('db', 'b')]: true, [key('db', other)]: true },
        schemas: {
          ...listed.schemas,
          [other]: { status: 'ready', items: [{ name: 'crm', isDefault: false, isSystem: false }] }
        }
      })
      expect(tree.map(rowLabel)).toEqual(['Beta', 'postgres', 'public', 'sales', 'crm'])
      expect(tree.find((r) => r.type === 'schema' && r.schema === 'crm')).toMatchObject({ connectionId: other })
    })

    it('shows system databases with the system toggle', () => {
      expect(labels({ ...listed, showSystem: true })).toEqual(['Beta', 'postgres', 'master', 'sales'])
    })

    it("falls back to the connection's own schemas when the databases cannot be listed", () => {
      const tree = buildTree({ ...listed, databases: { b: { status: 'error', error: 'permission denied' } } })
      expect(tree.map(rowLabel)).toEqual(['Beta', 'permission denied', 'public'])
    })
  })
})
