/** Local stand-ins for the licensing (Keygen) and crash-report (Sentry) services used by the e2e tests. */
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

export const LICENSE_KEY = 'MERI-DIAN-TEST-0001'

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)))
}

async function body(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const raw = Buffer.concat(chunks)
  return req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw
}

export async function startKeygen(): Promise<{
  url: string
  account: string
  publicKey: string
  machines: Set<string>
  close: () => void
}> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const machines = new Set<string>()
  const certificate = (fingerprint: string, ttl: number): string => {
    const now = Date.now()
    const payload = {
      meta: { issued: new Date(now).toISOString(), expiry: new Date(now + ttl * 1000).toISOString(), ttl },
      data: { type: 'machines', id: 'm1', attributes: { fingerprint } },
      included: [{ type: 'licenses', id: 'l1', attributes: { name: 'E2E Team', expiry: '2031-01-01T00:00:00.000Z' } }]
    }
    const enc = Buffer.from(JSON.stringify(payload)).toString('base64')
    const sig = sign(null, Buffer.from(`machine/${enc}`), privateKey).toString('base64')
    const b64 = Buffer.from(JSON.stringify({ enc, sig, alg: 'base64+ed25519' })).toString('base64')
    return `-----BEGIN MACHINE FILE-----\n${b64.match(/.{1,80}/g)!.join('\n')}\n-----END MACHINE FILE-----\n`
  }
  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://x')
      const path = u.pathname.replace('/v1/accounts/acct-e2e', '')
      const reply = (status: number, json?: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/vnd.api+json' })
        res.end(json === undefined ? undefined : JSON.stringify(json))
      }
      const text = (await body(req)).toString('utf8')
      if (path === '/licenses/actions/validate-key') {
        const b = JSON.parse(text) as { meta: { key: string; scope: { fingerprint: string } } }
        if (b.meta.key !== LICENSE_KEY) return reply(200, { meta: { valid: false, code: 'NOT_FOUND' }, data: null })
        const ok = machines.has(b.meta.scope.fingerprint)
        return reply(200, { meta: { valid: ok, code: ok ? 'VALID' : 'NO_MACHINE' }, data: { id: 'l1' } })
      }
      if (req.headers.authorization !== `License ${LICENSE_KEY}`)
        return reply(401, { errors: [{ title: 'Unauthorized' }] })
      if (path === '/machines' && req.method === 'POST') {
        const b = JSON.parse(text) as { data: { attributes: { fingerprint: string } } }
        machines.add(b.data.attributes.fingerprint)
        return reply(201, { data: { id: 'm1' } })
      }
      const m = /^\/machines\/([^/]+)(\/actions\/check-out)?$/.exec(path)
      if (m && machines.has(m[1]!)) {
        if (req.method === 'DELETE') {
          machines.delete(m[1]!)
          return reply(204)
        }
        return reply(200, {
          data: { attributes: { certificate: certificate(m[1]!, Number(u.searchParams.get('ttl'))) } }
        })
      }
      reply(404, { errors: [{ title: 'Not found' }] })
    })()
  })
  const port = await listen(server)
  return {
    url: `http://127.0.0.1:${port}/v1`,
    account: 'acct-e2e',
    publicKey: (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('hex'),
    machines,
    close: () => server.close()
  }
}

/** Collects Sentry envelopes (as text) sent to http://key@127.0.0.1:port/1. */
export async function startSentry(): Promise<{ dsn: string; envelopes: string[]; close: () => void }> {
  const envelopes: string[] = []
  const server = createServer((req, res) => {
    void body(req).then((b) => {
      envelopes.push(b.toString('utf8'))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
  })
  const port = await listen(server)
  return { dsn: `http://e2epublickey@127.0.0.1:${port}/1`, envelopes, close: () => server.close() }
}
