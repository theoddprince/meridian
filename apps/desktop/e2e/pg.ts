/**
 * Embedded PostgreSQL for the e2e suites, with the failure modes made readable.
 *
 * - embedded-postgres rejects with `undefined` when the server exits during start-up, and its
 *   `stop()` then waits forever for an exit that already happened. Here the port is checked
 *   first, PostgreSQL's own log is kept for the error message, and stopping never blocks.
 * - postgres.exe refuses to run under an account with administrator rights, which is how the
 *   GitHub-hosted Windows runners run. pg_ctl starts it with those rights dropped, so on
 *   Windows the server is started and stopped through pg_ctl (initdb drops them by itself).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'

/**
 * Runs pg_ctl and resolves when it exits. Waiting for its output to end (as execFile does)
 * would hang: the server it starts inherits the same pipes and keeps them open.
 */
function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = ''
    child.stdout.on('data', (d: Buffer) => (output += d.toString()))
    child.stderr.on('data', (d: Buffer) => (output += d.toString()))
    child.once('error', reject)
    child.once('exit', (code) => {
      child.stdout.destroy()
      child.stderr.destroy()
      if (code === 0) resolve()
      else reject(new Error(`pg_ctl ${args[0]} exited with code ${code}: ${output.trim()}`))
    })
  })
}
const viaPgCtl = new WeakMap<EmbeddedPostgres, { pgCtl: string; dir: string }>()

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

function windowsPgCtl(): string {
  const entry = createRequire(import.meta.url).resolve('@embedded-postgres/windows-x64')
  return join(dirname(entry), '..', 'native', 'bin', 'pg_ctl.exe')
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
  const logFile = `${databaseDir}.log`
  try {
    await pg.initialise()
    if (process.platform === 'win32') {
      const pgCtl = windowsPgCtl()
      viaPgCtl.set(pg, { pgCtl, dir: databaseDir })
      await run(pgCtl, ['start', '-w', '-t', '60', '-D', databaseDir, '-l', logFile, '-o', `-p ${port}`])
    } else {
      await pg.start()
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'PostgreSQL exited during start-up'
    const serverLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : log.join('\n')
    throw new Error(
      `Embedded PostgreSQL on port ${port} failed to start: ${reason}\n--- server log ---\n${serverLog}`,
      {
        cause: err
      }
    )
  }
  return pg
}

export async function stopPg(pg: EmbeddedPostgres | undefined): Promise<void> {
  if (!pg) return
  const ctl = viaPgCtl.get(pg)
  if (ctl) {
    await run(ctl.pgCtl, ['stop', '-D', ctl.dir, '-m', 'fast', '-w', '-t', '20']).catch(() => undefined)
    return
  }
  const child = (pg as unknown as { process?: ChildProcess }).process
  // Already gone: stop() would wait for an exit event that has fired.
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([pg.stop().catch(() => undefined), new Promise((r) => setTimeout(r, 20_000))])
}
