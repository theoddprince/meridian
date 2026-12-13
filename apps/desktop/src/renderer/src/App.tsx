import { useEffect, useState } from 'react'
import type { AppInfo, WorkerHealth } from '@meridian/ipc-contract'
import { ENGINES, type EngineId } from '@meridian/core'
import { Logo } from './Logo'

const TOOLBAR = ['New Connection', 'SQL Editor', 'Run', 'Explain Plan', 'Commit', 'Rollback'] as const

export function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [health, setHealth] = useState<WorkerHealth | null>(null)
  const [workerError, setWorkerError] = useState<string | null>(null)

  useEffect(() => {
    void window.meridian.invoke('app:info').then(setInfo)
    const ping = (): void => {
      window.meridian
        .invoke('worker:ping')
        .then((h) => {
          setHealth(h)
          setWorkerError(null)
        })
        .catch((e: Error) => setWorkerError(e.message))
    }
    ping()
    const t = setInterval(ping, 5000)
    return () => clearInterval(t)
  }, [])

  const isMac = info?.platform === 'darwin'

  return (
    <div className={`shell ${isMac ? 'mac' : ''}`}>
      <header className="titlebar">
        <Logo size={18} />
        <span className="brand">Meridian SQL</span>
        <nav className="toolbar" aria-label="Main toolbar">
          {TOOLBAR.map((t) => (
            <button key={t} disabled title={`${t} (coming soon)`}>
              {t}
            </button>
          ))}
        </nav>
      </header>

      <aside className="explorer" aria-label="Object explorer">
        <div className="panel-title">Connections</div>
        <div className="empty">
          <p>No connections yet.</p>
          <button className="primary" disabled>
            + New Connection
          </button>
        </div>
      </aside>

      <main className="workspace">
        <div className="tabs" role="tablist">
          <div className="tab active" role="tab" aria-selected="true">
            Welcome
          </div>
        </div>
        <section className="welcome">
          <Logo size={64} />
          <h1>Meridian SQL</h1>
          <p className="tagline">Professional database development &amp; administration</p>
          <div className="engines">
            {(Object.keys(ENGINES) as EngineId[]).map((id) => (
              <span key={id} className="engine-chip">
                {ENGINES[id].label}
              </span>
            ))}
          </div>
        </section>
      </main>

      <footer className="statusbar">
        <span>
          <span className={`dot ${health?.ok ? 'ok' : workerError ? 'err' : ''}`} />
          {workerError
            ? `DB worker: ${workerError}`
            : health
              ? `DB worker ready (pid ${health.pid})`
              : 'Starting DB worker…'}
        </span>
        <span className="spacer" />
        {info && (
          <span>
            v{info.version} · {info.platform}/{info.arch} · Electron {info.electron}
          </span>
        )}
      </footer>
    </div>
  )
}
