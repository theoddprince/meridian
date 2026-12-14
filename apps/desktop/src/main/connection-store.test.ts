import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '@meridian/core'
import { ConnectionStore, normalize, uniqueName, type Cipher } from './connection-store'

const cipher: Cipher = {
  available: () => true,
  encrypt: (s) => Buffer.from(`enc:${s}`).toString('base64'),
  decrypt: (s) => Buffer.from(s, 'base64').toString().replace(/^enc:/, '')
}

const pg: ConnectionConfig = {
  id: 'pg-1',
  name: 'Local PG',
  engine: 'postgres',
  environment: 'dev',
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  savePassword: true
}

let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'meridian-store-'))
  file = join(dir, 'connections.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('ConnectionStore', () => {
  it('stores secrets encrypted and never returns them in summaries', () => {
    const store = new ConnectionStore(file, cipher)
    const s = store.save(pg, { password: 'hunter2' })
    expect(s.hasPassword).toBe(true)
    expect(JSON.stringify(store.list())).not.toContain('hunter2')
    expect(readFileSync(file, 'utf8')).not.toContain('hunter2')
    expect(new ConnectionStore(file, cipher).get('pg-1').secrets.password).toBe('hunter2')
  })

  it('keeps, replaces and clears secrets', () => {
    const store = new ConnectionStore(file, cipher)
    store.save(pg, { password: 'a' })
    store.save({ ...pg, name: 'Renamed' }, {})
    expect(store.get('pg-1').secrets.password).toBe('a')
    store.save(pg, { password: '' })
    expect(store.get('pg-1').secrets.password).toBe('')
    expect(store.list()[0]?.hasPassword).toBe(true)
    store.save(pg, { password: null })
    expect(store.list()[0]?.hasPassword).toBe(false)
  })

  it('drops all secrets when savePassword is turned off', () => {
    const store = new ConnectionStore(file, cipher)
    store.save(pg, { password: 'a', sshPassword: 'b' })
    store.save({ ...pg, savePassword: false }, { password: 'c' })
    expect(store.get('pg-1').secrets).toEqual({})
  })

  it('refuses to save a secret when secure storage is unavailable', () => {
    const store = new ConnectionStore(file, { ...cipher, available: () => false })
    expect(() => store.save(pg, { password: 'x' })).toThrow(/Secure storage/)
    expect(store.save(pg, {}).hasPassword).toBe(false)
  })

  it('duplicates with a unique name and a new id', () => {
    const store = new ConnectionStore(file, cipher)
    store.save(pg, { password: 'a' })
    const d1 = store.duplicate('pg-1')
    const d2 = store.duplicate('pg-1')
    expect(d1.name).toBe('Local PG (copy)')
    expect(d2.name).toBe('Local PG (copy 2)')
    expect(d1.id).not.toBe('pg-1')
    expect(store.get(d1.id).secrets.password).toBe('a')
  })

  it('deletes', () => {
    const store = new ConnectionStore(file, cipher)
    store.save(pg, {})
    store.delete('pg-1')
    expect(new ConnectionStore(file, cipher).list()).toEqual([])
  })
})

describe('normalize', () => {
  it('requires a name and a valid port', () => {
    expect(() => normalize({ ...pg, name: ' ' })).toThrow(/name/)
    expect(() => normalize({ ...pg, port: 70000 })).toThrow(/Port/)
  })
  it('keeps only the file path for SQLite', () => {
    const c = normalize({ ...pg, engine: 'sqlite', filePath: ' C:/x.db ' })
    expect(c.filePath).toBe('C:/x.db')
    expect(c.host).toBeUndefined()
  })
  it('assigns an id to new connections', () => {
    expect(normalize({ ...pg, id: '' }).id).toMatch(/[0-9a-f-]{36}/)
  })
})

describe('uniqueName', () => {
  it('does not stack copy suffixes', () => {
    expect(uniqueName('A (copy)', new Set(['A (copy)']))).toBe('A (copy 2)')
  })
})
