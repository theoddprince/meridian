import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Licensing, readMachineFile, type LicenseFile } from './licensing'

const DAY = 86_400_000
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const PUBLIC_HEX = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('hex')
const FP = 'a'.repeat(64)
const KEY = 'ABCD-1234-EFGH-5678'

function machineFile(
  fingerprint: string,
  issued: number,
  ttlSec: number,
  key = privateKey,
  alg = 'base64+ed25519'
): string {
  const payload = {
    meta: {
      issued: new Date(issued).toISOString(),
      expiry: new Date(issued + ttlSec * 1000).toISOString(),
      ttl: ttlSec
    },
    data: { type: 'machines', id: 'm1', attributes: { fingerprint } },
    included: [{ type: 'licenses', id: 'l1', attributes: { name: 'Team license', expiry: '2030-01-01T00:00:00.000Z' } }]
  }
  const enc = Buffer.from(JSON.stringify(payload)).toString('base64')
  const sig = sign(null, Buffer.from(`machine/${enc}`), key).toString('base64')
  const body = Buffer.from(JSON.stringify({ enc, sig, alg })).toString('base64')
  return `-----BEGIN MACHINE FILE-----\n${body.match(/.{1,80}/g)!.join('\n')}\n-----END MACHINE FILE-----\n`
}

/** A small stand-in for the Keygen API: one license, a machine limit, and a switch to go offline. */
function fakeKeygen(clock: { t: number }) {
  const server = {
    offline: false,
    licenseCode: 'VALID' as string,
    maxMachines: 1,
    machines: new Set<string>(),
    requests: [] as string[]
  }
  const reply = (status: number, body?: unknown): Response =>
    new Response(body === undefined ? null : JSON.stringify(body), { status })
  const f = (async (url: string | URL, init?: RequestInit) => {
    if (server.offline) throw new TypeError('fetch failed')
    const u = new URL(String(url))
    const path = u.pathname.replace('/v1/accounts/acct', '')
    const auth = (init?.headers as Record<string, string>)['Authorization']
    server.requests.push(`${init?.method} ${path}`)
    if (path === '/licenses/actions/validate-key') {
      const body = JSON.parse(String(init?.body)) as { meta: { key: string; scope: { fingerprint: string } } }
      if (body.meta.key !== KEY)
        return reply(200, { meta: { valid: false, code: 'NOT_FOUND', detail: 'does not exist' }, data: null })
      if (server.licenseCode !== 'VALID')
        return reply(200, { meta: { valid: false, code: server.licenseCode }, data: { id: 'l1' } })
      const ok = server.machines.has(body.meta.scope.fingerprint)
      return reply(200, { meta: { valid: ok, code: ok ? 'VALID' : 'NO_MACHINE' }, data: { id: 'l1' } })
    }
    if (auth !== `License ${KEY}`) return reply(401, { errors: [{ title: 'Unauthorized' }] })
    if (path === '/machines' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as {
        data: { attributes: { fingerprint: string }; relationships: { license: { data: { id: string } } } }
      }
      expect(body.data.relationships.license.data.id).toBe('l1')
      if (server.machines.size >= server.maxMachines) {
        return reply(422, {
          errors: [{ title: 'Unprocessable resource', detail: 'machine count has exceeded maximum' }]
        })
      }
      server.machines.add(body.data.attributes.fingerprint)
      return reply(201, { data: { id: 'm1' } })
    }
    const m = /^\/machines\/([^/]+)(\/actions\/check-out)?$/.exec(path)
    if (m) {
      const fp = decodeURIComponent(m[1]!)
      if (!server.machines.has(fp)) return reply(404, { errors: [{ title: 'Not found' }] })
      if (init?.method === 'DELETE') {
        server.machines.delete(fp)
        return reply(204)
      }
      expect(u.searchParams.get('algorithm')).toBe('base64+ed25519')
      const ttl = Number(u.searchParams.get('ttl'))
      return reply(200, { data: { type: 'machine-files', attributes: { certificate: machineFile(fp, clock.t, ttl) } } })
    }
    return reply(404, { errors: [{ title: 'Not found' }] })
  }) as typeof fetch
  return { server, fetch: f }
}

function setup(opts: { file?: LicenseFile; configured?: boolean; start?: number } = {}) {
  const clock = { t: opts.start ?? Date.parse('2027-01-01T00:00:00Z') }
  const { server, fetch } = fakeKeygen(clock)
  const disk: { file: LicenseFile | null } = { file: opts.file ?? null }
  const make = (): Licensing =>
    new Licensing(
      opts.configured === false
        ? null
        : { account: 'acct', publicKey: PUBLIC_HEX, trialDays: 14, graceDays: 14, apiBase: 'https://keygen.test/v1' },
      {
        load: () => disk.file,
        save: (f) => (disk.file = structuredClone(f)),
        encrypt: (s) => `enc:${s}`,
        decrypt: (s) => s.replace(/^enc:/, ''),
        fingerprint: FP,
        machineName: 'test-pc',
        platform: 'win32',
        now: () => clock.t,
        fetch
      }
    )
  return { clock, server, disk, lic: make(), make }
}

describe('machine files', () => {
  it('verifies a genuine certificate for this computer', () => {
    const t = Date.parse('2027-01-01T00:00:00Z')
    const m = readMachineFile(machineFile(FP, t, 3600), PUBLIC_HEX, FP)
    expect(m.expiry - m.issued).toBe(3_600_000)
    expect(m.license).toEqual({ name: 'Team license', expiry: '2030-01-01T00:00:00.000Z' })
  })

  it('rejects forged, foreign and unsupported certificates', () => {
    const t = Date.now()
    const other = generateKeyPairSync('ed25519').privateKey
    expect(() => readMachineFile(machineFile(FP, t, 3600, other), PUBLIC_HEX, FP)).toThrow(/not genuine/)
    expect(() => readMachineFile(machineFile('b'.repeat(64), t, 3600), PUBLIC_HEX, FP)).toThrow(/another computer/)
    expect(() => readMachineFile(machineFile(FP, t, 3600, privateKey, 'aes-256-gcm+ed25519'), PUBLIC_HEX, FP)).toThrow(
      /Unsupported/
    )
    expect(() => readMachineFile('-----BEGIN MACHINE FILE-----\nnope\n', PUBLIC_HEX, FP)).toThrow(/damaged/)
    // Tampering with the payload breaks the signature.
    const genuine = machineFile(FP, t, 3600)
    const outer = JSON.parse(
      Buffer.from(genuine.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''), 'base64').toString()
    ) as { enc: string; sig: string; alg: string }
    const payload = JSON.parse(Buffer.from(outer.enc, 'base64').toString()) as { meta: { expiry: string } }
    payload.meta.expiry = '2099-01-01T00:00:00Z'
    outer.enc = Buffer.from(JSON.stringify(payload)).toString('base64')
    const forged = Buffer.from(JSON.stringify(outer)).toString('base64')
    expect(() => readMachineFile(forged, PUBLIC_HEX, FP)).toThrow(/not genuine/)
  })
})

describe('trial', () => {
  it('a build without a licensing account restricts nothing', () => {
    const { lic } = setup({ configured: false })
    expect(lic.status()).toEqual({ state: 'disabled' })
    expect(() => lic.assertUsable()).not.toThrow()
  })

  it('runs 14 days from first start, then blocks connecting', () => {
    const { lic, clock, disk, make } = setup()
    expect(lic.status()).toMatchObject({ state: 'trial', daysLeft: 14 })
    clock.t += 13.5 * DAY
    expect(make().status()).toMatchObject({ state: 'trial', daysLeft: 1 })
    clock.t += DAY
    const later = make()
    expect(later.status()).toMatchObject({ state: 'expired', reason: 'Your 14-day trial has ended.' })
    expect(() => later.assertUsable()).toThrow(/Help → License/)
    expect(disk.file?.trialStartedAt).toBe(Date.parse('2027-01-01T00:00:00Z'))
  })

  it('setting the clock back does not extend it', () => {
    const { clock, make } = setup()
    clock.t += 20 * DAY
    make()
    clock.t -= 19 * DAY
    expect(make().status().state).toBe('expired')
  })
})

describe('activation', () => {
  it('activates this computer, works offline within the grace period, and renews online', async () => {
    const { lic, clock, server, make } = setup()
    const s = await lic.activate(`  ${KEY} `)
    expect(s).toMatchObject({ state: 'licensed', name: 'Team license', licenseExpiry: '2030-01-01T00:00:00.000Z' })
    expect(s.state === 'licensed' && s.key.endsWith('H-5678')).toBe(true)
    expect(s.state === 'licensed' && s.key.includes('ABCD')).toBe(false)
    expect(server.machines.has(FP)).toBe(true)

    // Offline for 10 days: still licensed.
    server.offline = true
    clock.t += 10 * DAY
    const offline = make()
    expect((await offline.refresh()).state).toBe('licensed')

    // Online again on day 13: the certificate is renewed for another 14 days.
    server.offline = false
    clock.t += 3 * DAY
    await make().refresh()
    clock.t += 13 * DAY
    server.offline = true
    expect(make().status().state).toBe('licensed')

    // Past the grace period without reaching the server: blocked, with a reason.
    clock.t += 2 * DAY
    const late = make()
    expect(late.status()).toMatchObject({ state: 'expired', reason: expect.stringMatching(/14 days/) })
    // Once back online it recovers on its own.
    server.offline = false
    expect((await late.refresh()).state).toBe('licensed')
  })

  it('reactivating on an already-activated computer does not use another seat', async () => {
    const { lic, server } = setup()
    await lic.activate(KEY)
    await lic.activate(KEY)
    expect(server.machines.size).toBe(1)
    expect(server.requests.filter((r) => r === 'POST /machines')).toHaveLength(1)
  })

  it('explains refused keys and full licenses', async () => {
    const { lic, server } = setup()
    await expect(lic.activate('WRONG-KEY')).rejects.toThrow(/not found/)
    server.machines.add('c'.repeat(64))
    await expect(lic.activate(KEY)).rejects.toThrow(/exceeded maximum/)
    server.licenseCode = 'EXPIRED'
    await expect(lic.activate(KEY)).rejects.toThrow(/has expired/)
    server.offline = true
    await expect(lic.activate(KEY)).rejects.toThrow(/internet connection/)
    expect(lic.status().state).toBe('trial')
  })

  it('a license suspended or deactivated elsewhere stops at the next online check', async () => {
    const { lic, server, make } = setup()
    await lic.activate(KEY)
    server.licenseCode = 'SUSPENDED'
    const s = await make().refresh()
    // The trial still has days left, so the app falls back to it; the problem is remembered.
    expect(s.state).toBe('trial')

    const b = setup({ start: Date.parse('2027-01-01T00:00:00Z') })
    await b.lic.activate(KEY)
    b.server.machines.clear()
    b.clock.t += 30 * DAY
    expect(await b.make().refresh()).toMatchObject({ state: 'expired', reason: expect.stringMatching(/deactivated/) })
  })

  it('deactivation frees the seat and forgets the key', async () => {
    const { lic, server, disk } = setup()
    await lic.activate(KEY)
    const s = await lic.deactivate()
    expect(s.state).toBe('trial')
    expect(server.machines.size).toBe(0)
    expect(disk.file?.key).toBeUndefined()
    // Offline deactivation fails rather than silently keeping the seat taken.
    await lic.activate(KEY)
    server.offline = true
    await expect(lic.deactivate()).rejects.toThrow(/internet/)
    expect(lic.status().state).toBe('licensed')
  })

  it('stores the key only through the keychain encryption', async () => {
    const { lic, disk } = setup()
    await lic.activate(KEY)
    expect(disk.file?.key).toBe(`enc:${KEY}`)
  })
})
