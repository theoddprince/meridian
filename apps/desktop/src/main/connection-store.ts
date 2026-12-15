import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  ENGINES,
  ENVIRONMENTS,
  type ConnectionConfig,
  type ConnectionSecrets,
  type ConnectionSummary
} from '@meridian/core'
import type { SecretChanges } from '@meridian/ipc-contract'

/** Encrypts secrets at rest. In the app this is Electron safeStorage (DPAPI / macOS Keychain). */
export interface Cipher {
  available(): boolean
  encrypt(plain: string): string
  decrypt(cipherText: string): string
}

type SecretKey = keyof ConnectionSecrets
const SECRET_KEYS: SecretKey[] = ['password', 'sshPassword', 'sshPassphrase']

interface StoredConnection {
  config: ConnectionConfig
  /** Encrypted, base64. */
  secrets: Partial<Record<SecretKey, string>>
}

interface StoreFile {
  version: 1
  connections: StoredConnection[]
}

/** Persists saved connections to a JSON file; secrets are encrypted and never leave the main process. */
export class ConnectionStore {
  private connections: StoredConnection[] = []

  constructor(
    private readonly file: string,
    private readonly cipher: Cipher
  ) {
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, 'utf8')) as StoreFile
      this.connections = data.connections ?? []
    }
  }

  list(): ConnectionSummary[] {
    return this.connections.map(summary)
  }

  /** Config plus decrypted secrets, for opening a session. */
  get(id: string): { config: ConnectionConfig; secrets: ConnectionSecrets } {
    const c = this.find(id)
    const secrets: ConnectionSecrets = {}
    for (const k of SECRET_KEYS) {
      const enc = c.secrets[k]
      if (enc !== undefined) secrets[k] = this.cipher.decrypt(enc)
    }
    return { config: structuredClone(c.config), secrets }
  }

  has(id: string): boolean {
    return this.connections.some((c) => c.config.id === id)
  }

  save(input: ConnectionConfig, changes: SecretChanges): ConnectionSummary {
    const config = normalize(input)
    const existing = this.connections.find((c) => c.config.id === config.id)
    const secrets: StoredConnection['secrets'] = { ...(existing?.secrets ?? {}) }

    if (config.savePassword) {
      for (const k of SECRET_KEYS) {
        const v = changes[k]
        if (v === null) delete secrets[k]
        else if (typeof v === 'string') {
          if (!this.cipher.available()) {
            throw new Error('Secure storage is not available on this system, so passwords cannot be saved.')
          }
          secrets[k] = this.cipher.encrypt(v)
        }
      }
    } else {
      for (const k of SECRET_KEYS) delete secrets[k]
    }

    const stored: StoredConnection = { config, secrets }
    if (existing) this.connections[this.connections.indexOf(existing)] = stored
    else this.connections.push(stored)
    this.flush()
    return summary(stored)
  }

  duplicate(id: string): ConnectionSummary {
    const src = this.find(id)
    const copy: StoredConnection = {
      config: { ...structuredClone(src.config), id: randomUUID(), name: uniqueName(src.config.name, this.names()) },
      secrets: { ...src.secrets }
    }
    this.connections.push(copy)
    this.flush()
    return summary(copy)
  }

  delete(id: string): void {
    this.connections = this.connections.filter((c) => c.config.id !== id)
    this.flush()
  }

  private names(): Set<string> {
    return new Set(this.connections.map((c) => c.config.name))
  }

  private find(id: string): StoredConnection {
    const c = this.connections.find((x) => x.config.id === id)
    if (!c) throw new Error('Connection not found')
    return c
  }

  /** Atomic write: a crash mid-write never leaves a truncated file. */
  private flush(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const data: StoreFile = { version: 1, connections: this.connections }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, this.file)
  }
}

function summary(c: StoredConnection): ConnectionSummary {
  return {
    ...structuredClone(c.config),
    hasPassword: c.secrets.password !== undefined,
    hasSshPassword: c.secrets.sshPassword !== undefined,
    hasSshPassphrase: c.secrets.sshPassphrase !== undefined
  }
}

/** Validates renderer input and drops fields that do not apply to the engine. */
export function normalize(input: ConnectionConfig): ConnectionConfig {
  if (!(input.engine in ENGINES)) throw new Error(`Unknown engine: ${String(input.engine)}`)
  const name = input.name?.trim()
  if (!name) throw new Error('Connection name is required')
  const port = input.port === undefined || input.port === null ? undefined : Number(input.port)
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Port must be a number between 1 and 65535')
  }
  const environment = input.environment in ENVIRONMENTS ? input.environment : 'dev'
  const trim = (s?: string): string | undefined => s?.trim() || undefined

  const config: ConnectionConfig = {
    id: input.id || randomUUID(),
    name,
    engine: input.engine,
    group: trim(input.group),
    environment,
    savePassword: Boolean(input.savePassword)
  }
  if (input.engine === 'sqlite') {
    config.filePath = trim(input.filePath)
    if (!config.filePath) throw new Error('Choose a SQLite database file')
    return config
  }
  Object.assign(config, {
    host: trim(input.host),
    port,
    database: trim(input.database),
    user: trim(input.user),
    ssl: input.ssl?.mode ? { ...input.ssl } : undefined,
    ssh: input.ssh?.enabled ? { ...input.ssh, port: Number(input.ssh.port) || 22 } : undefined
  })
  if (config.ssh && (!config.ssh.host?.trim() || !config.ssh.user?.trim())) {
    throw new Error('SSH tunnel needs a host and a user')
  }
  if (input.engine === 'oracle') config.oracle = { connectionType: 'basic', ...input.oracle }
  if (input.engine === 'mssql' && input.mssql) config.mssql = { ...input.mssql }
  if (ENGINES[input.engine].databases && input.showAllDatabases === false) config.showAllDatabases = false
  return config
}

export function uniqueName(base: string, taken: Set<string>): string {
  const root = base.replace(/ \(copy(?: \d+)?\)$/, '')
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? `${root} (copy)` : `${root} (copy ${i})`
    if (!taken.has(candidate)) return candidate
  }
}
