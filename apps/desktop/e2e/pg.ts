/**
 * Embedded PostgreSQL for the e2e suites, with the failure modes made readable.
 *
 * embedded-postgres rejects with `undefined` when the server exits during start-up, and
 * its `stop()` then waits forever for an exit that already happened. Here the port is
 * checked first, PostgreSQL's own log is kept for the error message, and stopping never
 * blocks the suite.
 */
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import EmbeddedPostgres from 'embedded-postgres'

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', (err: NodeJS.ErrnoException) =>
      reject(
        new Error(
          err.code === 'EADDRINUSE'
            ? `Port ${port} is already in use. Another e2e run, or a PostgreSQL left over from an ` +
                `interrupted one, is holding it. Stop that run (or its postgres.exe) and retry.`
            : `Cannot check port ${port}: ${err.message}`
        )
      )
    )
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()))
  })
}

export async function startPg(databaseDir: string, port: number, password: string): Promise<EmbeddedPostgres> {
  await assertPortFree(port)
  const log: string[] = []
  const pg = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password,
    port,
    persistent: false,
    onLog: (message) => {
      log.push(String(message).trim())
      if (log.length > 40) log.shift()
    }
  })
  try {
    await pg.initialise()
    await pg.start()
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'PostgreSQL exited during start-up'
    throw new Error(
      `Embedded PostgreSQL on port ${port} failed to start: ${reason}\n--- server log ---\n${log.join('\n')}`,
      { cause: err }
    )
  }
  return pg
}

export async function stopPg(pg: EmbeddedPostgres | undefined): Promise<void> {
  if (!pg) return
  const child = (pg as unknown as { process?: ChildProcess }).process
  // Already gone: stop() would wait for an exit event that has fired.
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([pg.stop().catch(() => undefined), new Promise((r) => setTimeout(r, 20_000))])
}
