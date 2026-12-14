import { describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '../../index'
import { oracleConnectString } from '../oracle'

const base: ConnectionConfig = {
  id: 'o',
  name: 'o',
  engine: 'oracle',
  environment: 'dev',
  savePassword: false,
  host: 'db.example.com',
  port: 1522
}

describe('oracleConnectString', () => {
  it('builds a service-name descriptor', () => {
    expect(oracleConnectString({ ...base, oracle: { connectionType: 'basic', serviceName: 'ORCLPDB1' } })).toBe(
      '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example.com)(PORT=1522))(CONNECT_DATA=(SERVICE_NAME=ORCLPDB1)))'
    )
  })
  it('prefers SID when given', () => {
    expect(oracleConnectString({ ...base, oracle: { connectionType: 'basic', sid: 'ORCL' } })).toContain('(SID=ORCL)')
  })
  it('uses TCPS and DN matching for verify-full', () => {
    const s = oracleConnectString({ ...base, ssl: { mode: 'verify-full' }, oracle: { connectionType: 'basic' } })
    expect(s).toContain('(PROTOCOL=TCPS)')
    expect(s).toContain('(SSL_SERVER_DN_MATCH=ON)')
  })
  it('passes TNS aliases and custom strings through', () => {
    expect(oracleConnectString({ ...base, oracle: { connectionType: 'tns', tnsAlias: ' PROD ' } })).toBe('PROD')
    expect(oracleConnectString({ ...base, oracle: { connectionType: 'custom', connectString: 'h:1/s' } })).toBe('h:1/s')
  })
  it('rejects an empty TNS alias', () => {
    expect(() => oracleConnectString({ ...base, oracle: { connectionType: 'tns' } })).toThrow(/TNS alias/)
  })
})
