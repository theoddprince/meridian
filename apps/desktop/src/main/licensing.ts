import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { LicenseStatus } from '@meridian/ipc-contract'

/**
 * Trial and license-key activation against Keygen (keygen.sh).
 *
 * Activation registers this computer as a "machine" of the license and checks out a machine file: a
 * certificate signed with the account's Ed25519 key that names this computer and expires after the
 * offline grace period. The app trusts the license while that certificate verifies and has not expired,
 * so it works offline; each start (and every few hours) it validates online and checks out a fresh one.
 */

const DAY = 86_400_000
/** DER prefix of an Ed25519 public key in SubjectPublicKeyInfo form; the raw 32 key bytes follow. */
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex')
const MEDIA = 'application/vnd.api+json'

export interface LicenseConfig {
  /** Keygen account id (or slug). */
  account: string
  /** The account's Ed25519 verify key, hex encoded, from the Keygen dashboard settings. */
  publicKey: string
  trialDays: number
  /** How long the app keeps working without reaching the licensing server. */
  graceDays: number
  apiBase?: string
}

/** What is kept on disk. The key is stored encrypted by the operating system's keychain. */
export interface LicenseFile {
  trialStartedAt: number
  /** Latest time seen, so setting the clock back does not extend the trial. */
  lastSeenAt: number
  key?: string
  machineFile?: string
  checkedAt?: number
  /** Why a license stopped working, shown until a new one is activated. */
  problem?: string
}

export interface LicenseDeps {
  load(): LicenseFile | null
  save(file: LicenseFile): void
  encrypt(s: string): string
  decrypt(s: string): string
  /** A stable, anonymous identifier of this computer (hex). */
  fingerprint: string
  machineName: string
  platform: string
  now?: () => number
  fetch?: typeof fetch
}

export interface MachineFile {
  fingerprint: string
  issued: number
  expiry: number
  license?: { name?: string; expiry: string | null }
}

/** Reads and verifies a machine file. Throws when it is malformed, forged or for another computer. */
export function readMachineFile(certificate: string, publicKeyHex: string, fingerprint: string): MachineFile {
  const body = certificate.replace(/-----(?:BEGIN|END) MACHINE FILE-----/g, '').replace(/\s+/g, '')
  let parsed: { enc?: unknown; sig?: unknown; alg?: unknown }
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64').toString('utf8')) as typeof parsed
  } catch (e) {
    throw new Error('The license certificate is damaged', { cause: e })
  }
  const { enc, sig, alg } = parsed
  if (typeof enc !== 'string' || typeof sig !== 'string') throw new Error('The license certificate is damaged')
  if (alg !== 'base64+ed25519') throw new Error(`Unsupported license certificate algorithm: ${String(alg)}`)
  if (!verify(null, Buffer.from(`machine/${enc}`), publicKey(publicKeyHex), Buffer.from(sig, 'base64'))) {
    throw new Error('The license certificate is not genuine')
  }
  const payload = JSON.parse(Buffer.from(enc, 'base64').toString('utf8')) as {
    meta?: { issued?: string; expiry?: string }
    data?: { attributes?: { fingerprint?: string } }
    included?: { type?: string; attributes?: { name?: string | null; expiry?: string | null } }[]
  }
  if (payload.data?.attributes?.fingerprint !== fingerprint) {
    throw new Error('The license certificate belongs to another computer')
  }
  const issued = Date.parse(payload.meta?.issued ?? '')
  const expiry = Date.parse(payload.meta?.expiry ?? '')
  if (Number.isNaN(issued) || Number.isNaN(expiry)) throw new Error('The license certificate has no validity period')
  const lic = payload.included?.find((i) => i.type === 'licenses')?.attributes
  return {
    fingerprint,
    issued,
    expiry,
    license: lic ? { name: lic.name ?? undefined, expiry: lic.expiry ?? null } : undefined
  }
}

const keys = new Map<string, KeyObject>()
function publicKey(hex: string): KeyObject {
  let k = keys.get(hex)
  if (!k) {
    const raw = Buffer.from(hex, 'hex')
    if (raw.length !== 32) throw new Error('The licensing public key must be 32 bytes of hex')
    k = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' })
    keys.set(hex, k)
  }
  return k
}

export function maskKey(key: string): string {
  const tail = key.slice(-6)
  return `${'•'.repeat(Math.max(4, Math.min(12, key.length - 6)))}${tail}`
}

/** Messages for validation codes that mean the key cannot be used on this computer. */
const REFUSED: Record<string, string> = {
  NOT_FOUND: 'That license key was not found. Check it for typing mistakes.',
  SUSPENDED: 'This license is suspended. Contact support.',
  EXPIRED: 'This license has expired. Renew it to keep using Meridian SQL.',
  OVERDUE: 'This license is overdue. Renew it to keep using Meridian SQL.',
  BANNED: 'This license has been revoked. Contact support.',
  TOO_MANY_MACHINES:
    'This license is already in use on as many computers as it allows. Deactivate it on another computer first.',
  TOO_MANY_USERS: 'This license has reached its user limit.'
}
/** Validation codes meaning the key is fine but this computer is not activated yet. */
const NOT_ACTIVATED = new Set(['NO_MACHINE', 'NO_MACHINES', 'FINGERPRINT_SCOPE_MISMATCH'])

/** Thrown for a definite answer from the licensing server, as opposed to a network problem. */
class Refused extends Error {}

export class Licensing {
  private readonly now: () => number
  private readonly fetch: typeof fetch
  private file: LicenseFile

  constructor(
    private readonly config: LicenseConfig | null,
    private readonly deps: LicenseDeps
  ) {
    this.now = deps.now ?? Date.now
    this.fetch = deps.fetch ?? fetch
    const now = this.now()
    const stored = deps.load()
    this.file = stored ?? { trialStartedAt: now, lastSeenAt: now }
    // The first start begins the trial; it must be on disk before anything else happens.
    if (!stored) this.persist()
    this.touch()
  }

  get enabled(): boolean {
    return this.config !== null
  }

  status(): LicenseStatus {
    const cfg = this.config
    if (!cfg) return { state: 'disabled' }
    const f = this.file
    if (f.key && f.machineFile) {
      try {
        const m = readMachineFile(f.machineFile, cfg.publicKey, this.deps.fingerprint)
        if (this.time() <= m.expiry) {
          return {
            state: 'licensed',
            key: maskKey(this.deps.decrypt(f.key)),
            name: m.license?.name,
            licenseExpiry: m.license?.expiry ?? null,
            offlineUntil: m.expiry,
            checkedAt: f.checkedAt ?? m.issued
          }
        }
        return {
          state: 'expired',
          reason: `Meridian SQL has not been able to check your license for ${cfg.graceDays} days. Connect to the internet and it renews automatically.`
        }
      } catch (e) {
        return { state: 'expired', reason: e instanceof Error ? e.message : String(e) }
      }
    }
    const endsAt = f.trialStartedAt + cfg.trialDays * DAY
    const left = Math.ceil((endsAt - this.time()) / DAY)
    if (left > 0) return { state: 'trial', daysLeft: left, endsAt }
    return { state: 'expired', reason: f.problem ?? `Your ${cfg.trialDays}-day trial has ended.` }
  }

  /** Refuses database work once neither a trial nor a license allows it. */
  assertUsable(): void {
    const s = this.status()
    if (s.state === 'expired') {
      throw new Error(`${s.reason} Enter a license key in Help → License to keep connecting to databases.`)
    }
  }

  async activate(rawKey: string): Promise<LicenseStatus> {
    const cfg = this.requireConfig()
    const key = rawKey.trim()
    if (!key) throw new Error('Enter a license key')
    const v = await this.validate(key)
    if (!v.valid) {
      if (!NOT_ACTIVATED.has(v.code))
        throw new Error(REFUSED[v.code] ?? v.detail ?? `The license is not valid (${v.code})`)
      await this.api('/machines', key, {
        method: 'POST',
        body: {
          data: {
            type: 'machines',
            attributes: {
              fingerprint: this.deps.fingerprint,
              name: this.deps.machineName,
              platform: this.deps.platform
            },
            relationships: { license: { data: { type: 'licenses', id: v.id } } }
          }
        }
      })
    }
    const certificate = await this.checkOut(key, cfg)
    this.file = {
      ...this.file,
      key: this.deps.encrypt(key),
      machineFile: certificate,
      checkedAt: this.now(),
      problem: undefined
    }
    this.persist()
    return this.status()
  }

  /** Frees this computer's seat on the license, then forgets the key. */
  async deactivate(): Promise<LicenseStatus> {
    const f = this.file
    if (f.key) {
      const key = this.deps.decrypt(f.key)
      await this.api(`/machines/${encodeURIComponent(this.deps.fingerprint)}`, key, { method: 'DELETE' }).catch(
        (e: unknown) => {
          // Already gone on the server (deactivated elsewhere): forgetting it locally is all that is left.
          if (!(e instanceof Refused)) throw e
        }
      )
    }
    this.file = { trialStartedAt: f.trialStartedAt, lastSeenAt: f.lastSeenAt }
    this.persist()
    return this.status()
  }

  /**
   * Validates the stored key online and renews the certificate. Network problems keep the current
   * certificate (the grace period); a definite refusal from the server ends the license.
   */
  async refresh(): Promise<LicenseStatus> {
    const cfg = this.config
    const f = this.file
    this.touch()
    if (!cfg || !f.key) return this.status()
    const key = this.deps.decrypt(f.key)
    try {
      const v = await this.validate(key)
      if (!v.valid) {
        const problem = NOT_ACTIVATED.has(v.code)
          ? 'This computer was deactivated from your license. Activate it again to keep using Meridian SQL.'
          : (REFUSED[v.code] ?? v.detail ?? `The license is no longer valid (${v.code}).`)
        this.file = { trialStartedAt: f.trialStartedAt, lastSeenAt: f.lastSeenAt, problem }
      } else {
        this.file = { ...this.file, machineFile: await this.checkOut(key, cfg), checkedAt: this.now() }
      }
      this.persist()
    } catch (e) {
      if (e instanceof Refused) {
        this.file = { trialStartedAt: f.trialStartedAt, lastSeenAt: f.lastSeenAt, problem: e.message }
        this.persist()
      }
      // Offline or the server is down: keep working on the certificate until it expires.
    }
    return this.status()
  }

  private async validate(key: string): Promise<{ valid: boolean; code: string; detail?: string; id?: string }> {
    const r = (await this.api('/licenses/actions/validate-key', null, {
      method: 'POST',
      body: { meta: { key, scope: { fingerprint: this.deps.fingerprint } } }
    })) as { meta?: { valid?: boolean; code?: string; detail?: string }; data?: { id?: string } | null }
    return { valid: r.meta?.valid === true, code: r.meta?.code ?? 'UNKNOWN', detail: r.meta?.detail, id: r.data?.id }
  }

  private async checkOut(key: string, cfg: LicenseConfig): Promise<string> {
    const query = new URLSearchParams({
      ttl: String(Math.max(3600, Math.round((cfg.graceDays * DAY) / 1000))),
      include: 'license',
      algorithm: 'base64+ed25519'
    })
    const r = (await this.api(
      `/machines/${encodeURIComponent(this.deps.fingerprint)}/actions/check-out?${query}`,
      key,
      { method: 'POST' }
    )) as { data?: { attributes?: { certificate?: string } } }
    const certificate = r.data?.attributes?.certificate
    if (!certificate) throw new Error('The licensing server sent no certificate')
    // Never store something that would not verify.
    readMachineFile(certificate, cfg.publicKey, this.deps.fingerprint)
    return certificate
  }

  private async api(
    path: string,
    key: string | null,
    init: { method: 'POST' | 'DELETE'; body?: unknown }
  ): Promise<unknown> {
    const cfg = this.requireConfig()
    const base = (cfg.apiBase ?? 'https://api.keygen.sh/v1').replace(/\/$/, '')
    const headers: Record<string, string> = { Accept: MEDIA }
    if (init.body !== undefined) headers['Content-Type'] = MEDIA
    if (key) headers['Authorization'] = `License ${key}`
    let res: Response
    try {
      res = await this.fetch(`${base}/accounts/${encodeURIComponent(cfg.account)}${path}`, {
        method: init.method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(20_000)
      })
    } catch (e) {
      throw new Error('Could not reach the licensing server. Check your internet connection.', { cause: e })
    }
    if (res.status === 204) return null
    const text = await res.text()
    let json: { errors?: { title?: string; detail?: string }[] } = {}
    try {
      json = text ? (JSON.parse(text) as typeof json) : {}
    } catch {
      // Not JSON: a proxy or an outage page.
    }
    if (!res.ok) {
      const err = json.errors?.[0]
      const msg = err ? [err.title, err.detail].filter(Boolean).join(': ') : `HTTP ${res.status}`
      // 5xx and proxy errors are temporary; 4xx answers are the server's verdict.
      if (res.status >= 500 || !json.errors) throw new Error(`The licensing server is unavailable (${msg}).`)
      throw new Refused(msg)
    }
    return json
  }

  private requireConfig(): LicenseConfig {
    if (!this.config) throw new Error('Licensing is not configured in this build')
    return this.config
  }

  /** Current time, never earlier than a time already seen (a clock set back does not extend the trial). */
  private time(): number {
    return Math.max(this.now(), this.file.lastSeenAt)
  }

  private touch(): void {
    const now = this.now()
    if (now > this.file.lastSeenAt) {
      this.file = { ...this.file, lastSeenAt: now }
      this.persist()
    }
  }

  private persist(): void {
    this.deps.save(this.file)
  }
}
