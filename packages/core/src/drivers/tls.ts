import { readFileSync } from 'node:fs'
import type { SslOptions } from '../index'

/** TLS settings accepted by both the pg and mysql2 drivers. */
export interface TlsSettings {
  rejectUnauthorized: boolean
  ca?: string
  cert?: string
  key?: string
  checkServerIdentity?: () => undefined
}

/** Maps an SslOptions block to TLS settings (used by the PostgreSQL and MySQL drivers). */
export function tlsOptions(ssl: SslOptions | undefined): TlsSettings | undefined {
  if (!ssl || ssl.mode === 'disable') return undefined
  const opts: TlsSettings = { rejectUnauthorized: ssl.mode !== 'require' }
  if (ssl.caFile) opts.ca = readFileSync(ssl.caFile, 'utf8')
  if (ssl.certFile) opts.cert = readFileSync(ssl.certFile, 'utf8')
  if (ssl.keyFile) opts.key = readFileSync(ssl.keyFile, 'utf8')
  // verify-ca checks the certificate chain but not the host name.
  if (ssl.mode === 'verify-ca') opts.checkServerIdentity = () => undefined
  return opts
}
