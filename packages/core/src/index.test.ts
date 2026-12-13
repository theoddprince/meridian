import { describe, expect, it } from 'vitest'
import { ENGINES, engineLabel } from './index'

describe('engines', () => {
  it('covers all five supported engines', () => {
    expect(Object.keys(ENGINES).sort()).toEqual(['mssql', 'mysql', 'oracle', 'postgres', 'sqlite'])
  })
  it('labels engines', () => {
    expect(engineLabel('oracle')).toBe('Oracle')
  })
})
