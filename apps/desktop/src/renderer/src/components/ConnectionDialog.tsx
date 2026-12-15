import { useMemo, useState } from 'react'
import { CircleCheck, FolderOpen, LoaderCircle, TriangleAlert } from 'lucide-react'
import { textOn } from '../color'
import {
  ENGINE_IDS,
  ENGINES,
  ENVIRONMENTS,
  type ConnectionConfig,
  type ConnectionSummary,
  type EngineId,
  type Environment,
  type OracleOptions,
  type SslMode,
  type TestResult
} from '@meridian/core'
import type { SecretChanges } from '@meridian/ipc-contract'
import { call, message } from '../api'
import { key, useStore } from '../store'
import { Field, Modal } from './Modal'

type TabId = 'general' | 'ssl' | 'ssh'
type SecretField = 'password' | 'sshPassword' | 'sshPassphrase'

const SSL_MODES: { id: SslMode; label: string }[] = [
  { id: 'disable', label: 'Disabled' },
  { id: 'require', label: 'Require (no certificate check)' },
  { id: 'verify-ca', label: 'Verify CA' },
  { id: 'verify-full', label: 'Verify CA and host name' }
]

function blank(engine: EngineId): ConnectionConfig {
  return {
    id: '',
    name: '',
    engine,
    environment: 'dev',
    host: 'localhost',
    port: ENGINES[engine].defaultPort,
    user: ENGINES[engine].defaultUser ?? '',
    savePassword: true,
    ssl: { mode: engine === 'mssql' ? 'require' : 'disable' },
    oracle: engine === 'oracle' ? { connectionType: 'basic', serviceName: 'FREEPDB1', privilege: 'none' } : undefined
  }
}

/** Name used when the user leaves the name empty, e.g. "postgres@db1/sales". */
export function suggestedName(c: ConnectionConfig): string {
  if (c.engine === 'sqlite') return c.filePath?.split(/[\\/]/).pop() || 'SQLite'
  if (c.engine === 'oracle' && c.oracle?.connectionType === 'tns')
    return `${c.user || '?'}@${c.oracle.tnsAlias || 'TNS'}`
  const target = c.engine === 'oracle' ? c.oracle?.serviceName || c.oracle?.sid : c.database
  return `${c.user || ENGINES[c.engine].label}@${c.host || 'localhost'}${target ? `/${target}` : ''}`
}

export function ConnectionDialog({ editing }: { editing?: ConnectionSummary }): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const loadConnections = useStore((s) => s.loadConnections)
  const connect = useStore((s) => s.connect)
  const connections = useStore((s) => s.connections)
  const groups = useMemo(() => [...new Set(connections.map((c) => c.group).filter(Boolean))] as string[], [connections])

  const [form, setForm] = useState<ConnectionConfig>(() => (editing ? structuredClone(editing) : blank('postgres')))
  const [secrets, setSecrets] = useState<Partial<Record<SecretField, string>>>({})
  const [tab, setTab] = useState<TabId>('general')
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<TestResult | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const engine = form.engine
  const isSqlite = engine === 'sqlite'
  const oracle: OracleOptions = form.oracle ?? { connectionType: 'basic' }
  const usesHost = !isSqlite && !(engine === 'oracle' && oracle.connectionType !== 'basic')

  const update = (patch: Partial<ConnectionConfig>): void => {
    setForm((f) => ({ ...f, ...patch }))
    setTest(null)
  }
  const updateOracle = (patch: Partial<OracleOptions>): void => update({ oracle: { ...oracle, ...patch } })

  function changeEngine(next: EngineId): void {
    if (editing) return
    const fresh = blank(next)
    setForm((f) => ({
      ...fresh,
      name: f.name,
      group: f.group,
      environment: f.environment,
      savePassword: f.savePassword
    }))
    setTest(null)
  }

  /** Only secrets the user typed are sent; untouched ones keep their stored value. */
  const secretChanges = useMemo((): SecretChanges => {
    const out: SecretChanges = {}
    for (const [k, v] of Object.entries(secrets) as [SecretField, string | undefined][]) {
      if (v !== undefined) out[k] = v
    }
    // A new connection with an empty password field saves an empty password, so it is not prompted for.
    if (!editing && !isSqlite && out.password === undefined) out.password = ''
    return out
  }, [secrets, editing, isSqlite])

  function finalConfig(): ConnectionConfig {
    return { ...form, name: form.name.trim() || suggestedName(form) }
  }

  async function runTest(): Promise<void> {
    setTesting(true)
    setTest(null)
    setError(null)
    try {
      setTest(await call('connections:test', finalConfig(), secretChanges))
    } catch (e) {
      setTest({ ok: false, error: message(e), elapsedMs: 0 })
    } finally {
      setTesting(false)
    }
  }

  async function save(andConnect: boolean): Promise<void> {
    setSaving(true)
    setError(null)
    try {
      const saved = await call('connections:save', finalConfig(), secretChanges)
      await loadConnections()
      // Select the saved connection so the toolbar (Connect, SQL Editor) acts on it.
      useStore.getState().select(key('c', saved.id))
      closeDialog()
      if (andConnect) {
        // Passwords that were not saved are passed straight through for this session.
        const prompted = form.savePassword
          ? undefined
          : { password: secrets.password ?? '', sshPassword: secrets.sshPassword }
        await connect(saved.id, prompted)
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setSaving(false)
    }
  }

  async function browse(
    field: 'filePath' | 'caFile' | 'certFile' | 'keyFile' | 'privateKeyFile' | 'configDir'
  ): Promise<void> {
    const path = await call('dialog:openFile', {
      title: 'Choose file',
      directory: field === 'configDir',
      filters:
        field === 'filePath'
          ? [
              { name: 'SQLite databases', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
              { name: 'All files', extensions: ['*'] }
            ]
          : undefined
    })
    if (!path) return
    if (field === 'filePath') update({ filePath: path })
    else if (field === 'configDir') updateOracle({ configDir: path })
    else if (field === 'privateKeyFile') update({ ssh: { ...sshDefaults(), ...form.ssh, privateKeyFile: path } })
    else update({ ssl: { mode: form.ssl?.mode ?? 'require', ...form.ssl, [field]: path } })
  }

  function sshDefaults(): NonNullable<ConnectionConfig['ssh']> {
    return { enabled: false, host: '', port: 22, user: '', auth: 'password' }
  }
  const ssh = form.ssh ?? sshDefaults()
  const updateSsh = (patch: Partial<typeof ssh>): void => update({ ssh: { ...ssh, ...patch } })

  function secretInput(field: SecretField, stored: boolean, label: string, disabled = false): React.JSX.Element {
    return (
      <Field label={label}>
        <input
          type="password"
          autoComplete="off"
          disabled={disabled}
          value={secrets[field] ?? ''}
          placeholder={stored && form.savePassword ? '•••••••• (saved, unchanged)' : ''}
          onChange={(e) => {
            const value = e.target.value
            setSecrets((s) => ({ ...s, [field]: value }))
            setTest(null)
          }}
        />
      </Field>
    )
  }

  const tabs: { id: TabId; label: string; hidden?: boolean }[] = [
    { id: 'general', label: 'General' },
    { id: 'ssl', label: 'SSL / TLS', hidden: isSqlite },
    { id: 'ssh', label: 'SSH Tunnel', hidden: isSqlite }
  ]

  return (
    <Modal
      title={editing ? `Edit Connection — ${editing.name}` : 'New Connection'}
      width={620}
      onClose={closeDialog}
      onSubmit={() => void save(false)}
      footer={
        <>
          <button type="button" onClick={() => void runTest()} disabled={testing || saving}>
            {testing && <LoaderCircle size={13} className="spin" />} Test Connection
          </button>
          <span className="spacer" />
          <button type="button" onClick={closeDialog}>
            Cancel
          </button>
          <button type="button" onClick={() => void save(true)} disabled={saving}>
            Save &amp; Connect
          </button>
          <button type="submit" className="primary" disabled={saving}>
            Save
          </button>
        </>
      }
    >
      <div className="engine-picker" role="radiogroup" aria-label="Database type">
        {ENGINE_IDS.map((id) => (
          <button
            type="button"
            key={id}
            role="radio"
            aria-checked={engine === id}
            className={engine === id ? 'active' : ''}
            disabled={Boolean(editing) && engine !== id}
            onClick={() => changeEngine(id)}
          >
            {ENGINES[id].label}
          </button>
        ))}
      </div>

      <div className="tabs-inline" role="tablist">
        {tabs
          .filter((t) => !t.hidden)
          .map((t) => (
            <button
              type="button"
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? 'active' : ''}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.id === 'ssh' && form.ssh?.enabled ? ' •' : ''}
              {t.id === 'ssl' && form.ssl && form.ssl.mode !== 'disable' ? ' •' : ''}
            </button>
          ))}
      </div>

      {tab === 'general' && (
        <div className="form-grid">
          <Field label="Connection name" wide>
            <input
              value={form.name}
              placeholder={suggestedName(form)}
              onChange={(e) => update({ name: e.target.value })}
            />
          </Field>
          <Field label="Environment" group>
            <div className="env-picker">
              {(Object.keys(ENVIRONMENTS) as Environment[]).map((env) => (
                <button
                  type="button"
                  key={env}
                  className={form.environment === env ? 'active' : ''}
                  aria-pressed={form.environment === env}
                  style={
                    {
                      '--env': ENVIRONMENTS[env].color,
                      '--env-text': textOn(ENVIRONMENTS[env].color)
                    } as React.CSSProperties
                  }
                  onClick={() => update({ environment: env })}
                >
                  {ENVIRONMENTS[env].label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Group">
            <input
              list="connection-groups"
              value={form.group ?? ''}
              placeholder="(none)"
              onChange={(e) => update({ group: e.target.value })}
            />
            <datalist id="connection-groups">
              {groups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </Field>

          {isSqlite && (
            <Field label="Database file" wide>
              <div className="input-with-button">
                <input value={form.filePath ?? ''} onChange={(e) => update({ filePath: e.target.value })} />
                <button type="button" onClick={() => void browse('filePath')}>
                  <FolderOpen size={14} /> Browse…
                </button>
              </div>
            </Field>
          )}

          {engine === 'oracle' && (
            <Field label="Connection type" wide group>
              <div className="segmented">
                {(['basic', 'tns', 'custom'] as const).map((t) => (
                  <button
                    type="button"
                    key={t}
                    className={oracle.connectionType === t ? 'active' : ''}
                    aria-pressed={oracle.connectionType === t}
                    onClick={() => updateOracle({ connectionType: t })}
                  >
                    {{ basic: 'Basic', tns: 'TNS', custom: 'Connect string' }[t]}
                  </button>
                ))}
              </div>
            </Field>
          )}

          {usesHost && (
            <>
              <Field label={engine === 'mssql' ? 'Server' : 'Host'}>
                <input value={form.host ?? ''} onChange={(e) => update({ host: e.target.value })} />
              </Field>
              <Field label="Port">
                <input
                  inputMode="numeric"
                  disabled={engine === 'mssql' && Boolean(form.mssql?.instanceName)}
                  value={form.port ?? ''}
                  onChange={(e) =>
                    update({ port: e.target.value ? Number(e.target.value.replace(/\D/g, '')) : undefined })
                  }
                />
              </Field>
            </>
          )}

          {engine === 'oracle' && oracle.connectionType === 'basic' && (
            <>
              <Field label="Service name">
                <input
                  value={oracle.serviceName ?? ''}
                  disabled={Boolean(oracle.sid)}
                  onChange={(e) => updateOracle({ serviceName: e.target.value })}
                />
              </Field>
              <Field label="SID (instead of service)">
                <input value={oracle.sid ?? ''} onChange={(e) => updateOracle({ sid: e.target.value })} />
              </Field>
            </>
          )}
          {engine === 'oracle' && oracle.connectionType === 'tns' && (
            <>
              <Field label="TNS alias">
                <input value={oracle.tnsAlias ?? ''} onChange={(e) => updateOracle({ tnsAlias: e.target.value })} />
              </Field>
              <Field label="TNS_ADMIN folder" hint="Folder that contains tnsnames.ora">
                <div className="input-with-button">
                  <input value={oracle.configDir ?? ''} onChange={(e) => updateOracle({ configDir: e.target.value })} />
                  <button type="button" onClick={() => void browse('configDir')}>
                    <FolderOpen size={14} />
                  </button>
                </div>
              </Field>
            </>
          )}
          {engine === 'oracle' && oracle.connectionType === 'custom' && (
            <Field
              label="Connect string"
              wide
              hint="Easy Connect (host:port/service) or a full (DESCRIPTION=…) descriptor"
            >
              <textarea
                rows={3}
                value={oracle.connectString ?? ''}
                onChange={(e) => updateOracle({ connectString: e.target.value })}
              />
            </Field>
          )}

          {!isSqlite && engine !== 'oracle' && (
            <Field label={engine === 'mysql' ? 'Default database' : 'Database'}>
              <input
                value={form.database ?? ''}
                placeholder={engine === 'postgres' ? 'postgres' : '(default)'}
                onChange={(e) => update({ database: e.target.value })}
              />
            </Field>
          )}
          {ENGINES[engine].databases && (
            <label className="checkbox wide">
              <input
                type="checkbox"
                checked={form.showAllDatabases !== false}
                onChange={(e) => update({ showAllDatabases: e.target.checked })}
              />
              Show all databases on the server, not only this one
            </label>
          )}
          {engine === 'mssql' && (
            <Field label="Instance name" hint="Leave empty to connect by port">
              <input
                value={form.mssql?.instanceName ?? ''}
                onChange={(e) => update({ mssql: { ...form.mssql, instanceName: e.target.value } })}
              />
            </Field>
          )}

          {!isSqlite && (
            <>
              <Field label="User">
                <input value={form.user ?? ''} autoComplete="off" onChange={(e) => update({ user: e.target.value })} />
              </Field>
              {secretInput('password', Boolean(editing?.hasPassword), 'Password')}
              {engine === 'oracle' && (
                <Field label="Connect as">
                  <select
                    value={oracle.privilege ?? 'none'}
                    onChange={(e) => updateOracle({ privilege: e.target.value as OracleOptions['privilege'] })}
                  >
                    <option value="none">Normal</option>
                    {['SYSDBA', 'SYSOPER', 'SYSBACKUP', 'SYSDG', 'SYSKM'].map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </Field>
              )}
              <label className="checkbox wide">
                <input
                  type="checkbox"
                  checked={form.savePassword}
                  onChange={(e) => update({ savePassword: e.target.checked })}
                />
                Save password in the{' '}
                {navigator.userAgent.includes('Mac') ? 'macOS Keychain' : 'system credential store'}
              </label>
            </>
          )}
        </div>
      )}

      {tab === 'ssl' && (
        <div className="form-grid">
          <Field label="SSL / TLS mode" wide>
            <select
              value={form.ssl?.mode ?? 'disable'}
              onChange={(e) => update({ ssl: { ...form.ssl, mode: e.target.value as SslMode } })}
            >
              {SSL_MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </Field>
          {(engine === 'postgres' || engine === 'mysql') && form.ssl?.mode !== 'disable' && (
            <>
              {(['caFile', 'certFile', 'keyFile'] as const).map((f) => (
                <Field
                  key={f}
                  wide
                  label={
                    {
                      caFile: 'CA certificate (PEM)',
                      certFile: 'Client certificate (PEM)',
                      keyFile: 'Client key (PEM)'
                    }[f]
                  }
                >
                  <div className="input-with-button">
                    <input
                      value={form.ssl?.[f] ?? ''}
                      onChange={(e) => update({ ssl: { mode: 'require', ...form.ssl, [f]: e.target.value } })}
                    />
                    <button type="button" onClick={() => void browse(f)}>
                      <FolderOpen size={14} />
                    </button>
                  </div>
                </Field>
              ))}
            </>
          )}
          {engine === 'mssql' && (
            <label className="checkbox wide">
              <input
                type="checkbox"
                checked={Boolean(form.mssql?.trustServerCertificate)}
                onChange={(e) => update({ mssql: { ...form.mssql, trustServerCertificate: e.target.checked } })}
              />
              Trust server certificate (skip validation)
            </label>
          )}
          {engine === 'oracle' && (
            <p className="note wide">
              Oracle uses TCPS when SSL is enabled. “Verify CA and host name” also checks the server certificate’s DN.
            </p>
          )}
        </div>
      )}

      {tab === 'ssh' && (
        <div className="form-grid">
          <label className="checkbox wide">
            <input type="checkbox" checked={ssh.enabled} onChange={(e) => updateSsh({ enabled: e.target.checked })} />
            Connect through an SSH tunnel
          </label>
          <Field label="SSH host">
            <input disabled={!ssh.enabled} value={ssh.host} onChange={(e) => updateSsh({ host: e.target.value })} />
          </Field>
          <Field label="SSH port">
            <input
              disabled={!ssh.enabled}
              inputMode="numeric"
              value={ssh.port}
              onChange={(e) => updateSsh({ port: Number(e.target.value.replace(/\D/g, '')) || 22 })}
            />
          </Field>
          <Field label="SSH user">
            <input disabled={!ssh.enabled} value={ssh.user} onChange={(e) => updateSsh({ user: e.target.value })} />
          </Field>
          <Field label="Authentication">
            <select
              disabled={!ssh.enabled}
              value={ssh.auth}
              onChange={(e) => updateSsh({ auth: e.target.value as typeof ssh.auth })}
            >
              <option value="password">Password</option>
              <option value="key">Private key</option>
              <option value="agent">SSH agent{navigator.userAgent.includes('Windows') ? ' (Pageant)' : ''}</option>
            </select>
          </Field>
          {ssh.auth === 'password' &&
            secretInput('sshPassword', Boolean(editing?.hasSshPassword), 'SSH password', !ssh.enabled)}
          {ssh.auth === 'key' && (
            <>
              <Field label="Private key file" wide>
                <div className="input-with-button">
                  <input
                    disabled={!ssh.enabled}
                    value={ssh.privateKeyFile ?? ''}
                    onChange={(e) => updateSsh({ privateKeyFile: e.target.value })}
                  />
                  <button type="button" disabled={!ssh.enabled} onClick={() => void browse('privateKeyFile')}>
                    <FolderOpen size={14} />
                  </button>
                </div>
              </Field>
              {secretInput('sshPassphrase', Boolean(editing?.hasSshPassphrase), 'Key passphrase', !ssh.enabled)}
            </>
          )}
        </div>
      )}

      {test && (
        <div className={`test-result ${test.ok ? 'ok' : 'err'}`} role="status">
          {test.ok ? <CircleCheck size={15} /> : <TriangleAlert size={15} />}
          <span>{test.ok ? `Connected — ${test.serverVersion} (${Math.round(test.elapsedMs)} ms)` : test.error}</span>
        </div>
      )}
      {error && (
        <div className="test-result err" role="alert">
          <TriangleAlert size={15} />
          <span>{error}</span>
        </div>
      )}
    </Modal>
  )
}
