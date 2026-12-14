import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, Download, KeyRound, RefreshCw } from 'lucide-react'
import type { AppInfo, LegalDocument, LicenseStatus } from '@meridian/ipc-contract'
import { call, message } from '../api'
import { Field, Modal } from '../components/Modal'
import { Logo } from '../Logo'
import { useStore } from '../store'
import { licenseText, updateText, useRelease } from './release'

const PURCHASE_URL = 'https://github.com/theoddprince/meridian#licensing'

function useClose(): () => void {
  return useStore((s) => s.closeDialog)
}

export function SettingsDialog(): React.JSX.Element {
  const close = useClose()
  const { settings, capabilities, update, saveSettings } = useRelease()
  const [busy, setBusy] = useState(false)
  const save = (changes: Parameters<typeof saveSettings>[0]): void =>
    void saveSettings(changes).catch((e: unknown) => useStore.getState().notify('error', message(e)))
  const check = (): void => {
    setBusy(true)
    void call('update:check')
      .then((u) => useRelease.setState({ update: u }))
      .catch((e: unknown) => useStore.getState().notify('error', message(e)))
      .finally(() => setBusy(false))
  }
  const crashChanged = capabilities && settings && settings.crashReports !== capabilities.crashReportingActive

  return (
    <Modal
      title="Settings"
      width={520}
      onClose={close}
      footer={
        <>
          <span className="spacer" />
          <button type="button" className="primary" onClick={close}>
            Done
          </button>
        </>
      }
    >
      {!settings || !capabilities ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="settings">
          <section aria-labelledby="set-updates">
            <h3 id="set-updates">Updates</h3>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={settings.autoUpdate}
                disabled={!capabilities.updates}
                onChange={(e) => save({ autoUpdate: e.target.checked })}
              />
              Check for updates automatically and download them in the background
            </label>
            <div className="update-row">
              <span role="status">{update ? updateText(update) : '…'}</span>
              <span className="spacer" />
              {update?.state === 'ready' ? (
                <button type="button" className="primary" onClick={() => void call('update:install')}>
                  <Download size={14} /> Restart to update
                </button>
              ) : (
                <button
                  type="button"
                  onClick={check}
                  disabled={!capabilities.updates || busy || update?.state === 'downloading'}
                >
                  <RefreshCw size={14} /> Check now
                </button>
              )}
            </div>
          </section>

          <section aria-labelledby="set-crash">
            <h3 id="set-crash">Crash reports</h3>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={settings.crashReports}
                disabled={!capabilities.crashReporting}
                onChange={(e) => save({ crashReports: e.target.checked })}
              />
              Send crash and error reports to help fix problems
            </label>
            <p className="note">
              {capabilities.crashReporting
                ? 'Reports contain the error, where it happened in Meridian SQL, and the app and system versions. They never contain your queries, data, connection details, file names or user name.'
                : 'This build was made without a crash-report destination, so nothing can be sent.'}{' '}
              <button
                type="button"
                className="link"
                onClick={() => useStore.getState().openDialog({ kind: 'about', doc: 'privacy' })}
              >
                Privacy details
              </button>
            </p>
            {crashChanged && <p className="note">Takes effect the next time Meridian SQL starts.</p>}
          </section>
        </div>
      )}
    </Modal>
  )
}

function LicenseSummary({ license }: { license: LicenseStatus }): React.JSX.Element {
  switch (license.state) {
    case 'disabled':
      return (
        <p className="license-state">
          <CheckCircle2 size={16} aria-hidden /> This build of Meridian SQL does not need a license.
        </p>
      )
    case 'trial':
      return (
        <p className="license-state">
          <Clock size={16} aria-hidden /> You are using the free trial: {license.daysLeft}{' '}
          {license.daysLeft === 1 ? 'day' : 'days'} left (until {new Date(license.endsAt).toLocaleDateString()}).
        </p>
      )
    case 'expired':
      return (
        <p className="license-state bad" role="alert">
          <AlertTriangle size={16} aria-hidden /> {license.reason} Connecting to databases is paused until you enter a
          license key. Your connections, scripts and history are kept.
        </p>
      )
    case 'licensed':
      return (
        <dl className="license-facts">
          <dt>Status</dt>
          <dd>
            <CheckCircle2 size={14} aria-hidden /> Licensed{license.name ? ` to ${license.name}` : ''}
          </dd>
          <dt>Key</dt>
          <dd className="mono">{license.key}</dd>
          <dt>Valid until</dt>
          <dd>{license.licenseExpiry ? new Date(license.licenseExpiry).toLocaleDateString() : 'No end date'}</dd>
          <dt>Last checked</dt>
          <dd>
            {new Date(license.checkedAt).toLocaleString()} · works offline until{' '}
            {new Date(license.offlineUntil).toLocaleDateString()}
          </dd>
        </dl>
      )
  }
}

export function LicenseDialog(): React.JSX.Element {
  const close = useClose()
  const license = useRelease((s) => s.license)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = (fn: () => Promise<LicenseStatus>): void => {
    setBusy(true)
    setError(null)
    void fn()
      .then((l) => {
        useRelease.setState({ license: l })
        setKey('')
      })
      .catch((e: unknown) => setError(message(e)))
      .finally(() => setBusy(false))
  }
  const activate = (): void => run(() => call('license:activate', key))
  const deactivate = (): void => run(() => call('license:deactivate'))
  const canEnter = license && license.state !== 'disabled' && license.state !== 'licensed'

  return (
    <Modal
      title="License"
      width={520}
      onClose={close}
      onSubmit={canEnter && key.trim() && !busy ? activate : undefined}
      footer={
        <>
          {license?.state === 'licensed' && (
            <button type="button" onClick={deactivate} disabled={busy}>
              Deactivate on this computer
            </button>
          )}
          <span className="spacer" />
          <button type="button" onClick={close}>
            Close
          </button>
          {canEnter && (
            <button type="submit" className="primary" disabled={busy || !key.trim()}>
              <KeyRound size={14} /> {busy ? 'Activating…' : 'Activate'}
            </button>
          )}
        </>
      }
    >
      {!license ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="form-grid single">
          <LicenseSummary license={license} />
          {canEnter && (
            <>
              <Field
                label="License key"
                hint="Activation registers this computer with the license; it needs the internet once."
              >
                <input
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  className="mono"
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                />
              </Field>
              <p className="note">
                No key yet?{' '}
                <button type="button" className="link" onClick={() => void call('app:open-external', PURCHASE_URL)}>
                  Buy a license
                </button>
              </p>
            </>
          )}
          {license.state === 'licensed' && (
            <p className="note">
              Deactivating frees this computer&apos;s place on the license so you can use it on another computer.
            </p>
          )}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Modal>
  )
}

const DOCS: { id: 'about' | LegalDocument; label: string }[] = [
  { id: 'about', label: 'About' },
  { id: 'eula', label: 'License Agreement' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'notices', label: 'Third-Party Notices' }
]

export function AboutDialog({ doc }: { doc?: LegalDocument }): React.JSX.Element {
  const close = useClose()
  const [view, setView] = useState<'about' | LegalDocument>(doc ?? 'about')
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [texts, setTexts] = useState<Partial<Record<LegalDocument, string>>>({})
  const license = useRelease((s) => s.license)
  const update = useRelease((s) => s.update)

  useEffect(() => {
    void call('app:info').then(setInfo)
  }, [])
  useEffect(() => {
    if (view === 'about' || texts[view] !== undefined) return
    void call('app:legal', view).then(
      (t) => setTexts((x) => ({ ...x, [view]: t })),
      (e: unknown) => setTexts((x) => ({ ...x, [view]: message(e) }))
    )
  }, [view, texts])

  return (
    <Modal
      title="About Meridian SQL"
      width={640}
      onClose={close}
      footer={
        <>
          <span className="spacer" />
          <button type="button" className="primary" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div className="tabs-inline" role="tablist" aria-label="About">
        {DOCS.map((d) => (
          <button
            key={d.id}
            type="button"
            role="tab"
            aria-selected={view === d.id}
            className={view === d.id ? 'active' : ''}
            onClick={() => setView(d.id)}
          >
            {d.label}
          </button>
        ))}
      </div>
      {view === 'about' ? (
        <div className="about" role="tabpanel" aria-label="About">
          <Logo size={48} />
          <div>
            <h3>Meridian SQL {info ? info.version : ''}</h3>
            <p className="muted">One IDE for Oracle, PostgreSQL, SQL Server, MySQL and SQLite.</p>
            {info && (
              <p className="small muted">
                Electron {info.electron} · Node {info.node} · {info.platform}/{info.arch}
              </p>
            )}
            {license && <p className="small">{licenseText(license)}</p>}
            {update && <p className="small muted">{updateText(update)}</p>}
            <p className="small muted">Copyright © 2026 Meridian SQL. All rights reserved.</p>
          </div>
        </div>
      ) : (
        <pre className="legal-text" role="tabpanel" aria-label={DOCS.find((d) => d.id === view)?.label} tabIndex={0}>
          {texts[view] ?? 'Loading…'}
        </pre>
      )}
    </Modal>
  )
}

/** Status-bar items: the license state and a ready update. */
export function ReleaseStatus(): React.JSX.Element | null {
  const license = useRelease((s) => s.license)
  const update = useRelease((s) => s.update)
  const open = useStore((s) => s.openDialog)
  return (
    <>
      {update?.state === 'ready' && (
        <button type="button" className="status-button update" onClick={() => void call('update:install')}>
          <Download size={12} aria-hidden /> Restart to update to {update.version}
        </button>
      )}
      {license && license.state !== 'disabled' && license.state !== 'licensed' && (
        <button
          type="button"
          className={`status-button ${license.state === 'expired' ? 'bad' : ''}`}
          onClick={() => open({ kind: 'license' })}
        >
          {license.state === 'expired' ? <AlertTriangle size={12} aria-hidden /> : <Clock size={12} aria-hidden />}{' '}
          {license.state === 'expired' ? 'License needed' : licenseText(license)}
        </button>
      )}
    </>
  )
}
