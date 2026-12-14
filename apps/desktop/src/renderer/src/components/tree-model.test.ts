import { describe, expect, it } from 'vitest'
import type { ConnectionSummary } from '@meridian/core'
import { key } from '../store'
import { buildTree, rowLabel, type TreeInput } from './tree-model'

const conn = (id: string, name: string, group?: string): ConnectionSummary => ({
  id,
  name,
  group,
  engine: 'postgres',
  environment: 'dev',
  savePassword: false,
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
})
