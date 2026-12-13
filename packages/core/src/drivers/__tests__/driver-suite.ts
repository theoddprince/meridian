import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionConfig, ConnectionSecrets, ObjectKind } from '../../index'
import { openSession, testConnection, type DbSession } from '../index'

/** Objects every engine fixture creates, so all drivers are checked the same way. */
export interface DriverFixture {
  config: ConnectionConfig
  secrets: ConnectionSecrets
  schema: string
  setup: string[]
  teardown?: string[]
  table: string
  columns: { pk: string; notNull: string; withDefault: string; notNullType: RegExp }
  /** One object name expected for each kind the fixture creates. */
  objects: Partial<Record<ObjectKind, string>>
  indexName: string
  selectOne: string
}

export function driverSuite(name: string, getFixture: () => DriverFixture | Promise<DriverFixture>): void {
  describe(`${name} driver`, () => {
    let fx: DriverFixture
    let session: DbSession

    beforeAll(async () => {
      fx = await getFixture()
      session = await openSession(fx.config, fx.secrets)
      for (const sql of fx.setup) await session.query(sql)
    }, 120_000)

    afterAll(async () => {
      if (!session) return
      for (const sql of fx.teardown ?? []) await session.query(sql).catch(() => undefined)
      await session.close()
    })

    it('tests the connection and reports the server version', async () => {
      const r = await testConnection(fx.config, fx.secrets)
      expect(r.error).toBeUndefined()
      expect(r.ok).toBe(true)
      expect(r.serverVersion).toBeTruthy()
    })

    it('reports a readable error for a bad password', async () => {
      if (fx.config.engine === 'sqlite') return
      const r = await testConnection(fx.config, { ...fx.secrets, password: 'definitely-wrong' })
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/\w/)
    })

    it('lists schemas', async () => {
      const schemas = await session.listSchemas()
      expect(schemas.map((s) => s.name)).toContain(fx.schema)
      expect(schemas.filter((s) => s.isDefault).length).toBeLessThanOrEqual(1)
    })

    it('lists every object kind the fixture created', async () => {
      for (const [kind, objectName] of Object.entries(fx.objects) as [ObjectKind, string][]) {
        const objects = await session.listObjects(fx.schema, kind)
        expect(
          objects.map((o) => o.name),
          `kind ${kind}`
        ).toContain(objectName)
        for (const o of objects) expect(o.kind).toBe(kind)
      }
    })

    it('links indexes to their table', async () => {
      const ix = (await session.listObjects(fx.schema, 'index')).find((o) => o.name === fx.indexName)
      expect(ix?.table).toBe(fx.table)
    })

    it('lists columns with types, nullability, defaults and primary key', async () => {
      const cols = await session.listColumns(fx.schema, fx.table)
      expect(cols.map((c) => c.position)).toEqual([...cols.map((c) => c.position)].sort((a, b) => a - b))
      const pk = cols.find((c) => c.name === fx.columns.pk)
      const notNull = cols.find((c) => c.name === fx.columns.notNull)
      const withDefault = cols.find((c) => c.name === fx.columns.withDefault)
      expect(pk?.primaryKey).toBe(true)
      expect(notNull?.nullable).toBe(false)
      expect(notNull?.primaryKey).toBe(false)
      expect(notNull?.dataType).toMatch(fx.columns.notNullType)
      expect(withDefault?.nullable).toBe(true)
      expect(withDefault?.defaultValue).toMatch(/none/)
    })

    it('runs a query', async () => {
      const r = await session.query(fx.selectOne)
      expect(r.columns).toHaveLength(1)
      expect(Number(r.rows[0]?.[0])).toBe(1)
    })
  })
}
