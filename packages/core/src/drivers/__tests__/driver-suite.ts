import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { splitStatements } from '@meridian/sql-tools'
import {
  ENGINES,
  type Cell,
  type ConnectionConfig,
  type ConnectionSecrets,
  type ObjectKind,
  type PlanNode,
  type QueryColumn,
  type SchemaObject
} from '../../index'
import { openSession, testConnection, type DbSession, type Execution } from '../index'

/** Statements for the execution checks, in each engine's own dialect. */
export interface ExecFixture {
  /** Returns rows 1..n in one integer column named n. */
  series: (n: number) => string
  /** Selects one bound text value. */
  bind: { sql: string; name: string }
  /** The fixture table, qualified as the session needs it. */
  table: string
  /** Keeps the server busy for about 30 seconds; omitted where a statement cannot be cancelled. */
  sleep?: string
  /**
   * Cancel takes effect only when the running call returns, so `sleep` is short and the test checks only
   * that the session still works afterwards. Oracle in thin mode: node-oracledb cannot send out-of-band
   * breaks, and a server that expects them reads an in-band break only between calls.
   */
  cancelWaits?: boolean
  /** Produces the server message "hello" (DBMS_OUTPUT, RAISE NOTICE, PRINT). */
  message?: string
  /** Returns two result sets: one row with 1, then one row with 2. */
  twoResults?: string
  /** Invalid SQL; `errorOffset` is where the engine reports the error, when it does. */
  badSql: string
  errorOffset?: number
}

/** Runs a statement and reads every result, the way the worker does. */
export async function runAll(
  session: DbSession,
  sql: string
): Promise<{ columns?: QueryColumn[]; rows: Cell[][]; rowsAffected?: number }[]> {
  const exec: Execution = await session.execute(sql, [])
  const out: { columns?: QueryColumn[]; rows: Cell[][]; rowsAffected?: number }[] = []
  try {
    for (let r = await exec.next(); r; r = await exec.next()) {
      const rows: Cell[][] = []
      if (r.fetch) {
        for (let page = await r.fetch(100); page.length; page = await r.fetch(100)) rows.push(...page)
      }
      out.push({ columns: r.columns, rows, rowsAffected: r.rowsAffected })
    }
  } finally {
    await exec.close()
  }
  return out
}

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
  exec: ExecFixture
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

    it('lists the databases on the server when the engine has several', async () => {
      expect(Boolean(session.listDatabases)).toBe(ENGINES[session.engine].databases)
      if (!session.listDatabases) return
      const databases = await session.listDatabases()
      // Exactly one is the session's own.
      expect(databases.filter((d) => d.isDefault)).toHaveLength(1)
      expect(databases.every((d) => d.name.length > 0)).toBe(true)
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

    describe('execution', () => {
      let ed: DbSession

      beforeAll(async () => {
        ed = await openSession(fx.config, fx.secrets, { serverOutput: true })
      }, 60_000)

      afterAll(async () => {
        await ed?.close()
      })

      it('pages through a large result', async () => {
        const exec = await ed.execute(fx.exec.series(1234), [])
        const r = await exec.next()
        expect(r?.columns?.[0]?.name.toLowerCase()).toBe('n')
        const pages = [await r!.fetch!(500), await r!.fetch!(500), await r!.fetch!(500)]
        // Read after the first page, as the worker does: some engines infer kinds from values.
        expect(r?.columns?.[0]?.kind).toBe('number')
        expect(pages.map((p) => p.length)).toEqual([500, 500, 234])
        expect(Number(pages[0]?.[0]?.[0])).toBe(1)
        expect(Number(pages[2]?.[233]?.[0])).toBe(1234)
        expect(await exec.next()).toBeNull()
        await exec.close()
      })

      it('abandons a half-read result and runs the next statement', async () => {
        const exec = await ed.execute(fx.exec.series(5000), [])
        const r = await exec.next()
        expect(await r!.fetch!(10)).toHaveLength(10)
        await exec.close()
        const again = await runAll(ed, fx.exec.series(3))
        expect(again[0]?.rows.map((x) => Number(x[0]))).toEqual([1, 2, 3])
      })

      it('binds variables', async () => {
        const exec = await ed.execute(fx.exec.bind.sql, [{ name: fx.exec.bind.name, value: 'héllo' }])
        const r = await exec.next()
        expect(await r!.fetch!(10)).toEqual([['héllo']])
        await exec.close()
      })

      it('reports rows affected and keeps work uncommitted until commit or rollback', async () => {
        const insert = `INSERT INTO ${fx.exec.table} (${fx.columns.pk}, ${fx.columns.notNull}) VALUES (999, 'tx')`
        const count = `SELECT COUNT(*) FROM ${fx.exec.table} WHERE ${fx.columns.pk} = 999`
        await ed.setAutoCommit(false)
        try {
          expect((await runAll(ed, insert))[0]?.rowsAffected).toBe(1)
          expect(await ed.transactionOpen()).toBe(true)
          await ed.rollback()
          expect(await ed.transactionOpen()).toBe(false)
          expect(Number((await runAll(ed, count))[0]?.rows[0]?.[0])).toBe(0)

          await runAll(ed, insert)
          await ed.commit()
          expect(await ed.transactionOpen()).toBe(false)
        } finally {
          await ed.rollback().catch(() => undefined)
          await ed.setAutoCommit(true)
        }
        // The other session sees the committed row.
        expect(Number((await session.query(count)).rows[0]?.[0])).toBe(1)
        await runAll(ed, `DELETE FROM ${fx.exec.table} WHERE ${fx.columns.pk} = 999`)
        expect(await ed.transactionOpen()).toBe(false)
      })

      it('reports errors, with their position where the engine gives one', async () => {
        const err = await runAll(ed, fx.exec.badSql).then(
          () => null,
          (e: unknown) => e as { message: string; offset?: number }
        )
        expect(err?.message).toMatch(/\w/)
        if (fx.exec.errorOffset !== undefined) expect(err?.offset).toBe(fx.exec.errorOffset)
        // The session is still usable.
        expect((await runAll(ed, fx.exec.series(1)))[0]?.rows).toHaveLength(1)
      })

      it('collects server messages', async () => {
        if (!fx.exec.message) return
        await runAll(ed, fx.exec.message)
        expect(await ed.takeMessages()).toContainEqual(expect.stringContaining('hello'))
        expect(await ed.takeMessages()).toEqual([])
      })

      it('returns several result sets from one statement', async () => {
        if (!fx.exec.twoResults) return
        const results = (await runAll(ed, fx.exec.twoResults)).filter((r) => r.columns)
        expect(results.map((r) => r.rows.map((x) => Number(x[0])))).toEqual([[1], [2]])
      })

      it('cancels a running statement', async () => {
        if (!fx.exec.sleep) return
        const started = performance.now()
        const run = runAll(ed, fx.exec.sleep).catch((e: unknown) => e)
        await new Promise((r) => setTimeout(r, 1500))
        await ed.cancel()
        await run
        if (!fx.exec.cancelWaits) expect(performance.now() - started).toBeLessThan(15_000)
        expect((await runAll(ed, fx.exec.series(2)))[0]?.rows).toHaveLength(2)
      }, 40_000)
    })

    describe('catalog and source', () => {
      const same = (a: string | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase()
      const ordersTable = (): string => fx.exec.table.replace(/customers/i, 'orders')
      const ordersName = (): string => (fx.table === fx.table.toUpperCase() ? 'ORDERS' : 'orders')

      beforeAll(async () => {
        await session.query(
          `CREATE TABLE ${ordersTable()} (id INT NOT NULL, customer_id INT, code VARCHAR(10), qty INT,
             CONSTRAINT pk_orders PRIMARY KEY (id),
             CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES ${fx.exec.table} (${fx.columns.pk}),
             CONSTRAINT uq_orders_code UNIQUE (code),
             CONSTRAINT ck_orders_qty CHECK (qty > 0))`
        )
      })

      afterAll(async () => {
        await session.query(`DROP TABLE ${ordersTable()}`).catch(() => undefined)
      })

      it('describes constraints and indexes', async () => {
        const d = await session.describeTable(fx.schema, ordersName())
        expect(d.columns.map((c) => c.name.toLowerCase())).toEqual(['id', 'customer_id', 'code', 'qty'])
        const pk = d.constraints.find((k) => k.type === 'primary')
        expect(pk?.columns.map((c) => c.toLowerCase())).toEqual(['id'])
        const fk = d.constraints.find((k) => k.type === 'foreign')
        expect(fk?.columns.map((c) => c.toLowerCase())).toEqual(['customer_id'])
        expect(same(fk?.refTable, fx.table)).toBe(true)
        expect(fk?.refColumns?.map((c) => c.toLowerCase())).toEqual([fx.columns.pk.toLowerCase()])
        expect(d.constraints.find((k) => k.type === 'unique')?.columns.map((c) => c.toLowerCase())).toEqual(['code'])
        const check = d.constraints.find((k) => k.type === 'check')
        // MySQL before 8.0.16 parses CHECK but does not keep it.
        if (check || fx.config.engine !== 'mysql') expect(check?.definition?.toLowerCase()).toContain('qty')

        const customers = await session.describeTable(fx.schema, fx.table)
        const ix = customers.indexes.find((i) => i.name === fx.indexName)
        expect(ix?.unique).toBe(false)
        expect(ix?.columns.map((c) => c.toLowerCase().replace(/[`"[\]]/g, ''))).toEqual([
          fx.columns.notNull.toLowerCase()
        ])
        // A SQLite INTEGER PRIMARY KEY is the rowid itself, with no index of its own.
        if (fx.config.engine !== 'sqlite') expect(customers.indexes.some((i) => i.primary)).toBe(true)
      })

      it('produces DDL for every object kind', async () => {
        for (const [kind, objectName] of Object.entries(fx.objects) as [ObjectKind, string][]) {
          const o = (await session.listObjects(fx.schema, kind)).find((x) => x.name === objectName) as SchemaObject
          const ddl = await session.objectDdl(o)
          expect(ddl.toLowerCase(), `DDL of ${kind}`).toContain(objectName.toLowerCase())
        }
        const tableDdl = await session.objectDdl({ schema: fx.schema, name: ordersName(), kind: 'table' })
        expect(tableDdl).toMatch(/CREATE TABLE/i)
        expect(tableDdl.toLowerCase()).toContain('fk_orders_customer')
      })

      it('reads editable source and compiles it again unchanged', async () => {
        const kinds: ObjectKind[] = ['view', 'function', 'procedure', 'package', 'trigger']
        const compiler = await openSession(fx.config, fx.secrets)
        try {
          for (const kind of kinds) {
            const name = fx.objects[kind]
            if (!name) continue
            const o = (await session.listObjects(fx.schema, kind)).find((x) => x.name === name) as SchemaObject
            const src = await session.objectSource(o)
            expect(src.parts.length, kind).toBeGreaterThan(0)
            for (const sql of src.setup ?? []) await runAll(compiler, sql)
            for (const part of src.parts) {
              expect(part.text.toLowerCase(), `${kind} source`).toContain(name.toLowerCase())
              for (const st of splitStatements(part.text, fx.config.engine)) {
                if (!st.skipped) await runAll(compiler, st.text)
              }
              if (part.type) expect(await session.compileErrors(o, part.type), `${kind} errors`).toEqual([])
            }
            expect(
              (await session.listObjects(fx.schema, kind)).map((x) => x.name),
              kind
            ).toContain(name)
          }
        } finally {
          await compiler.close()
        }
        // The view still works after being replaced.
        if (fx.objects.view) {
          const view = fx.exec.table.replace(/customers/i, fx.objects.view)
          await session.query(`SELECT * FROM ${view}`)
        }
      })

      it('reports stored compile errors (Oracle)', async () => {
        if (fx.config.engine !== 'oracle') return
        // Oracle creates the procedure with errors and reports success with a warning.
        await runAll(session, 'CREATE OR REPLACE PROCEDURE p_broken IS BEGIN no_such_proc; END;').catch(() => undefined)
        const errors = await session.compileErrors(
          { schema: fx.schema, name: 'P_BROKEN', kind: 'procedure' },
          'PROCEDURE'
        )
        expect(errors[0]?.line).toBe(1)
        expect(errors[0]?.message).toMatch(/NO_SUCH_PROC/i)
        await session.query('DROP PROCEDURE p_broken')
      })
    })

    describe('plans and monitoring', () => {
      const all = (nodes: PlanNode[]): PlanNode[] => nodes.flatMap((n) => [n, ...all(n.children)])
      /** Accounts without V$ access (the CI Oracle user) get a clear message instead of data. */
      const privileged = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
          return await fn()
        } catch (e) {
          if (fx.config.engine === 'oracle' && /V\$ views|ALTER SYSTEM privilege/.test(String((e as Error).message)))
            return null
          throw e
        }
      }
      const where = (): string => `${fx.columns.pk} = 1`

      beforeAll(async () => {
        await session.query(`INSERT INTO ${fx.exec.table} (${fx.columns.pk}, ${fx.columns.notNull}) VALUES (1, 'plan')`)
      })
      afterAll(async () => {
        await session.query(`DELETE FROM ${fx.exec.table} WHERE ${where()}`).catch(() => undefined)
      })

      it('explains a query', async () => {
        const r = await session.explain(`SELECT * FROM ${fx.exec.table} WHERE ${where()};`, [], false)
        expect(r.analyzed).toBe(false)
        expect(r.plans.length).toBeGreaterThan(0)
        expect(r.raw.length).toBeGreaterThan(0)
        const text = JSON.stringify(r.plans).toLowerCase()
        expect(text).toContain(fx.table.toLowerCase())
        // The session is usable afterwards and has no transaction left open.
        expect(await session.transactionOpen()).toBe(false)
        expect((await runAll(session, fx.exec.series(1)))[0]?.rows).toHaveLength(1)
      })

      it('measures a statement with EXPLAIN ANALYZE and rolls back its changes', async () => {
        if (!ENGINES[fx.config.engine].explainAnalyze) return
        const r = await session.explain(`SELECT * FROM ${fx.exec.table} WHERE ${where()}`, [], true)
        expect(r.analyzed).toBe(true)
        expect(all(r.plans).some((n) => n.actualRows !== undefined)).toBe(true)
        if (fx.config.engine === 'mysql') return // MySQL's EXPLAIN ANALYZE takes only queries.
        await session.explain(
          `UPDATE ${fx.exec.table} SET ${fx.columns.notNull} = 'changed' WHERE ${where()}`,
          [],
          true
        )
        const after = await session.query(`SELECT ${fx.columns.notNull} FROM ${fx.exec.table} WHERE ${where()}`)
        expect(after.rows[0]?.[0]).toBe('plan')
        expect(await session.transactionOpen()).toBe(false)
      })

      it('lists sessions and ends another one', async () => {
        if (!ENGINES[fx.config.engine].monitor) {
          await expect(session.listSessions()).rejects.toThrow(/SQLite runs inside Meridian/)
          return
        }
        const victim = await openSession(fx.config, fx.secrets)
        try {
          const seen = await privileged(() => victim.listSessions())
          if (!seen) return
          const me = seen.find((x) => x.current)
          expect(me?.id).toBeTruthy()
          const fromOther = await session.listSessions()
          expect(fromOther.find((x) => x.current)?.id).not.toBe(me?.id)
          expect(fromOther.map((x) => x.id)).toContain(me?.id)
          if ((await privileged(() => session.killSession(me?.id ?? '', 'session'))) === null) return
          await new Promise((r) => setTimeout(r, 500))
          await expect(runAll(victim, fx.exec.series(1))).rejects.toThrow()
        } finally {
          await victim.close().catch(() => undefined)
        }
      })

      it('reads locks, top statements and server metrics', async () => {
        if (!ENGINES[fx.config.engine].monitor) return
        const locks = await privileged(() => session.listLocks())
        if (locks) for (const l of locks) expect(typeof l.granted).toBe('boolean')
        const top = await privileged(() =>
          session.topStatements(5).catch((e: unknown) => {
            // pg_stat_statements is an optional extension.
            if (/pg_stat_statements is not available/.test(String((e as Error).message))) return []
            throw e
          })
        )
        if (top) expect(top.length).toBeLessThanOrEqual(5)
        const metrics = await privileged(() => session.serverMetrics())
        if (!metrics) return
        expect(metrics.find((m) => m.label === 'Sessions')?.value).toBeGreaterThan(0)
        for (const m of metrics) expect(Number.isFinite(m.value), m.key).toBe(true)
      })
    })
  })
}
