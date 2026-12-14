import { ENGINES, type ConnectionConfig, type ConnectionSecrets, type EngineId, type TestResult } from '../index'
import { openMssql } from './mssql'
import { openMysql } from './mysql'
import { openOracle } from './oracle'
import { openPostgres } from './postgres'
import { openSqlite } from './sqlite'
import { openTunnel } from './ssh-tunnel'
import { errorMessage, type DbSession, type SessionFactory, type SessionOptions } from './types'

export type { DbSession, Execution, RawResult, SessionOptions } from './types'
export { DbError, errorMessage, SerialQueue, toCell, kindOfType } from './types'
export { oracleConnectString } from './oracle'

const FACTORIES: Record<EngineId, SessionFactory> = {
  oracle: openOracle,
  postgres: openPostgres,
  mssql: openMssql,
  mysql: openMysql,
  sqlite: openSqlite
}

/** Opens a session, routing it through an SSH tunnel when one is configured. */
export async function openSession(
  config: ConnectionConfig,
  secrets: ConnectionSecrets,
  options?: SessionOptions
): Promise<DbSession> {
  const factory = FACTORIES[config.engine]
  if (!factory) throw new Error(`Unknown engine: ${String(config.engine)}`)
  if (!config.ssh?.enabled || config.engine === 'sqlite') return factory(config, secrets, options)

  if (config.engine === 'oracle' && (config.oracle?.connectionType ?? 'basic') !== 'basic') {
    throw new Error('An SSH tunnel needs the Basic connection type for Oracle')
  }
  if (config.engine === 'mssql' && config.mssql?.instanceName) {
    throw new Error('An SSH tunnel needs a port instead of a named SQL Server instance')
  }
  const tunnel = await openTunnel(
    config.ssh,
    secrets,
    config.host || 'localhost',
    config.port || ENGINES[config.engine].defaultPort || 0
  )
  try {
    const session = await factory({ ...config, host: tunnel.host, port: tunnel.port }, secrets, options)
    const close = session.close.bind(session)
    session.close = async () => {
      try {
        await close()
      } finally {
        tunnel.close()
      }
    }
    return session
  } catch (e) {
    tunnel.close()
    throw e
  }
}

/** Connects, reads the server version, disconnects. Never throws. */
export async function testConnection(config: ConnectionConfig, secrets: ConnectionSecrets): Promise<TestResult> {
  const start = performance.now()
  let session: DbSession | undefined
  try {
    session = await openSession(config, secrets)
    const serverVersion = await session.serverVersion()
    return { ok: true, serverVersion, elapsedMs: performance.now() - start }
  } catch (e) {
    return { ok: false, error: errorMessage(e), elapsedMs: performance.now() - start }
  } finally {
    await session?.close().catch(() => undefined)
  }
}
