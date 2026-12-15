/**
 * The MySQL driver against an in-process server (mysql2's own server side), for behaviour that
 * depends on what the server does: connection loss, KILL, and plan output.
 */
import { createServer } from 'mysql2'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '../../index'
import { openMysql } from '../mysql'
import type { DbSession } from '../types'
import { runAll } from './driver-suite'

type ServerConn = {
  stream: NodeJS.WritableStream & { writableNeedDrain: boolean; destroy(): void }
  serverHandshake(args: object): void
  writeColumns(columns: object[]): void
  writeTextRow(row: unknown[]): void
  writeEof(warnings?: number, statusFlags?: number): void
  writeOk(args?: object): void
  writeError(args: { message: string; code: number }): void
  on(event: 'query', fn: (sql: string) => void): void
  on(event: 'error', fn: () => void): void
}

/** How the fake server answers KILL QUERY on a statement that is still sending rows. */
let killQueryMode: 'error' | 'drop' = 'error'
const conns = new Map<number, { conn: ServerConn; killed: boolean }>()
let nextId = 1

const COLUMN = {
  catalog: 'def',
  schema: '',
  table: '',
  orgTable: '',
  name: 'n',
  orgName: 'n',
  characterSet: 63,
  columnLength: 11,
  columnType: 3,
  flags: 0,
  decimals: 0
}

/** What MySQL 8.4 prints for a primary-key match (as seen in CI), and the same plan as JSON. */
const TREE_CONST = '-> Rows fetched before execution  (cost=0..0 rows=1)\n'
const JSON_CONST = {
  query_block: {
    select_id: 1,
    cost_info: { query_cost: '1.00' },
    table: {
      table_name: 'customers',
      access_type: 'const',
      possible_keys: ['PRIMARY'],
      key: 'PRIMARY',
      used_key_parts: ['id'],
      rows_examined_per_scan: 1,
      rows_produced_per_join: 1,
      filtered: '100.00'
    }
  }
}

function textResult(conn: ServerConn, column: string, value: string): void {
  conn.writeColumns([{ ...COLUMN, name: column, orgName: column, characterSet: 33, columnType: 253 }])
  conn.writeTextRow([value])
  conn.writeEof(0, 2)
}

async function sendRows(id: number, conn: ServerConn, count: number): Promise<void> {
  const state = conns.get(id)!
  state.killed = false
  conn.writeColumns([COLUMN])
  for (let i = 1; i <= count; i++) {
    if (state.killed) {
      if (killQueryMode === 'drop') conn.stream.destroy()
      else conn.writeError({ message: 'Query execution was interrupted', code: 1317 })
      return
    }
    conn.writeTextRow([String(i)])
    // Honour backpressure, as a real server blocked on a full socket does.
    if (conn.stream.writableNeedDrain) await new Promise((r) => conn.stream.once('drain', r))
  }
  conn.writeEof(0, 2)
}

const server = createServer(() => undefined) as unknown as {
  on(event: 'connection', fn: (conn: ServerConn) => void): void
  listen(port: number, host: string, cb: () => void): void
  _server: { address(): AddressInfo; close(): void }
}
server.on('connection', (conn) => {
  const id = nextId++
  conns.set(id, { conn, killed: false })
  conn.on('error', () => undefined)
  conn.serverHandshake({
    protocolVersion: 10,
    serverVersion: '8.4.0-fake',
    connectionId: id,
    statusFlags: 2,
    characterSet: 8,
    capabilityFlags: 0xf7ff
  })
  conn.on('query', (sql: string) => {
    let m: RegExpExecArray | null
    if ((m = /^SELECT n FROM rows\((\d+)\)/.exec(sql))) void sendRows(id, conn, Number(m[1]))
    else if (sql.startsWith('EXPLAIN FORMAT=TREE')) textResult(conn, 'EXPLAIN', TREE_CONST)
    else if (sql.startsWith('EXPLAIN FORMAT=JSON')) textResult(conn, 'EXPLAIN', JSON.stringify(JSON_CONST))
    else if ((m = /^KILL QUERY (\d+)/.exec(sql))) {
      const target = conns.get(Number(m[1]))
      if (target) target.killed = true
      conn.writeOk()
    } else if ((m = /^KILL (\d+)/.exec(sql))) {
      conns.get(Number(m[1]))?.conn.stream.destroy()
      conn.writeOk()
    } else conn.writeOk()
  })
})

let config: ConnectionConfig
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  config = {
    id: 'fake',
    name: 'fake',
    engine: 'mysql',
    environment: 'test',
    savePassword: false,
    host: '127.0.0.1',
    port: server._server.address().port,
    user: 'root',
    ssl: { mode: 'disable' }
  }
})
afterAll(() => {
  for (const { conn } of conns.values()) conn.stream.destroy()
  server._server.close()
})

const rows = (n: number): string => `SELECT n FROM rows(${n})`
const open = (): Promise<DbSession> => openMysql(config, { password: '' })
const first = async (s: DbSession, n: number): Promise<number[]> =>
  ((await runAll(s, rows(n)))[0]?.rows ?? []).map((r) => Number(r[0]))

describe('MySQL driver against a fake server', () => {
  it('names the table of a lookup answered while planning', async () => {
    const s = await open()
    try {
      const r = await s.explain('SELECT * FROM customers WHERE id = 1', [], false)
      expect(JSON.stringify(r.plans)).toContain('customers')
      expect(r.plans[0]?.children[0]?.operation).toBe('const on customers')
    } finally {
      await s.close()
    }
  })

  it('abandons a result the server has already sent, then runs the next statement', async () => {
    const s = await open()
    try {
      const exec = await s.execute(rows(5000), [])
      const r = await exec.next()
      expect(await r!.fetch!(10)).toHaveLength(10)
      await exec.close()
      expect(await first(s, 3)).toEqual([1, 2, 3])
    } finally {
      await s.close()
    }
  }, 10_000)

  for (const mode of ['error', 'drop'] as const) {
    it(`abandons a result the server is still sending (KILL QUERY → ${mode})`, async () => {
      killQueryMode = mode
      const s = await open()
      try {
        const exec = await s.execute(rows(2_000_000), [])
        const r = await exec.next()
        expect(await r!.fetch!(10)).toHaveLength(10)
        await exec.close()
        if (mode === 'error') expect(await first(s, 3)).toEqual([1, 2, 3])
        else await expect(runAll(s, rows(3))).rejects.toThrow(/connection/i)
      } finally {
        await s.close().catch(() => undefined)
      }
    }, 10_000)
  }

  it('fails a running statement when the connection is lost', async () => {
    killQueryMode = 'drop'
    const s = await open()
    const other = await open()
    try {
      const exec = await s.execute(rows(2_000_000), [])
      const r = await exec.next()
      await r!.fetch!(10)
      await other.cancel() // nothing running there: no effect
      await (s as unknown as { killQuery(): Promise<void> }).killQuery()
      await expect(
        (async () => {
          while ((await r!.fetch!(10_000)).length) {
            /* read on */
          }
        })()
      ).rejects.toThrow(/connection/i)
      await exec.close()
    } finally {
      await s.close().catch(() => undefined)
      await other.close()
    }
  }, 10_000)

  it('rejects statements on a connection the server has closed', async () => {
    const victim = await open()
    const killer = await open()
    try {
      const id = (victim as unknown as { conn: { threadId: number } }).conn.threadId
      await killer.killSession(String(id), 'session')
      await new Promise((r) => setTimeout(r, 200))
      await expect(runAll(victim, rows(1))).rejects.toThrow(/connection/i)
      // Also when the loss is noticed only by the statement itself.
      await expect(runAll(victim, rows(1))).rejects.toThrow(/connection/i)
    } finally {
      await victim.close().catch(() => undefined)
      await killer.close()
    }
  }, 10_000)
})
