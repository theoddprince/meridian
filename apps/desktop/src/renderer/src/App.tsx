import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  Blocks,
  Eye,
  GitCompareArrows,
  EyeOff,
  FileCode2,
  FolderOpen,
  Network,
  Plug,
  Workflow,
  Plus,
  RefreshCw,
  Search,
  Unplug,
  X
} from 'lucide-react'
import type { AppInfo, WorkerHealth } from '@meridian/ipc-contract'
import { ENGINE_IDS, ENGINES, ENVIRONMENTS } from '@meridian/core'
import { call, message, on } from './api'
import { ConnectionTree } from './components/ConnectionTree'
import { Dialogs } from './components/Dialogs'
import { EngineBadge } from './components/icons'
import { MonitorTab } from './monitor/MonitorTab'
import { BuilderTab } from './tools/BuilderTab'
import { CompareTab } from './tools/CompareTab'
import { ErdTab } from './tools/ErdTab'
import './tools/cleanup'
import { ObjectTab } from './objects/ObjectTab'
import { tabDirty, useObjects } from './objects/objects'
import { useEditors } from './editor/editors'
import { registerSqlLanguageServices } from './editor/language'
import { SqlEditor } from './editor/SqlEditor'
import { Logo } from './Logo'
import { useRelease } from './app/release'
import { ReleaseStatus } from './app/ReleaseDialogs'
import { useStore } from './store'

const SEP = '\u0001'

/** Connection the user is currently working with: the active tab's, else the selected tree node's. */
function useActiveConnectionId(): string | undefined {
  return useStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTab)
    if (tab && tab.kind !== 'welcome') return tab.connectionId
    const parts = s.selectedId?.split(SEP)
    return parts && parts[0] !== 'g' ? parts[1] : undefined
  })
}

export function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [health, setHealth] = useState<WorkerHealth | null>(null)
  const [workerError, setWorkerError] = useState<string | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(300)

  const st = useStore()
  const activeConnectionId = useActiveConnectionId()
  const selectedConnectionId = useStore((s) => {
    const parts = s.selectedId?.split(SEP)
    return parts && parts[0] !== 'g' ? parts[1] : undefined
  })
  // New editors open on the connection picked in the tree, else on the active tab's connection.
  const editorTarget = st.connections.find((c) => c.id === (selectedConnectionId ?? activeConnectionId))
  const active = st.connections.find((c) => c.id === activeConnectionId)
  const activeSession = active ? st.sessions[active.id] : undefined
  const filterRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void call('app:info').then(setInfo)
    useStore
      .getState()
      .loadConnections()
      .catch((e: unknown) => useStore.getState().notify('error', message(e)))
    const ping = (): void => {
      call('worker:ping')
        .then((h) => {
          setHealth(h)
          setWorkerError(null)
        })
        .catch((e: unknown) => setWorkerError(message(e)))
    }
    ping()
    const t = setInterval(ping, 5000)
    registerSqlLanguageServices()
    const offRelease = useRelease.getState().start()
    const offMenu = on('menu:new-connection', () => useStore.getState().openDialog({ kind: 'connection' }))
    const offReset = on('sessions:reset', (reason) => useStore.getState().resetSessions(reason))
    const activeConnection = (): string | undefined => {
      const s = useStore.getState()
      const parts = s.selectedId?.split(SEP)
      if (parts && parts[0] !== 'g' && parts[1]) return parts[1]
      const tab = s.tabs.find((t) => t.id === s.activeTab)
      return tab && tab.kind !== 'welcome' ? tab.connectionId : undefined
    }
    const activeEditor = (): string | undefined => {
      const s = useStore.getState()
      return s.tabs.find((t) => t.id === s.activeTab && t.kind === 'sql')?.id
    }
    const offEditor = on('menu:new-editor', () => {
      const id = activeConnection()
      if (id) useStore.getState().openEditor(id)
      else useStore.getState().notify('info', 'Select a connection to open a SQL editor on.')
    })
    const offOpen = on('menu:open-file', () => {
      const id = activeConnection()
      if (id && useStore.getState().sessions[id]) void useEditors.getState().openFile(id)
      else
        useStore
          .getState()
          .notify('info', 'Connect to a database first; the file opens in an editor on that connection.')
    })
    const offSave = on('menu:save-file', () => {
      const id = activeEditor()
      if (id) return void useEditors.getState().save(id)
      // In an object tab, Save means what the current view saves: data edits, source or the design.
      const s = useStore.getState()
      const objectTab = useObjects.getState().tabs[s.activeTab]
      if (!objectTab) return
      const objects = useObjects.getState()
      if (objectTab.view === 'data') void objects.saveData(objectTab.id)
      else if (objectTab.view === 'source') void objects.compile(objectTab.id)
      else if (objectTab.view === 'design') void objects.applyDesign(objectTab.id)
    })
    /** The schema a File-menu tool opens on: the selected one in the tree, else the connection's default. */
    const toolTarget = (): { connectionId: string; schema: string } | undefined => {
      const id = activeConnection()
      const s = useStore.getState()
      if (!id || !s.sessions[id]) {
        s.notify('info', 'Connect to a database first.')
        return undefined
      }
      const parts = s.selectedId?.split(SEP)
      const picked = parts && parts[0] !== 'c' && parts[0] !== 'g' && parts[1] === id ? parts[2] : undefined
      const schemas = s.schemas[id]
      const fallback =
        schemas?.status === 'ready' ? (schemas.items.find((x) => x.isDefault) ?? schemas.items[0])?.name : undefined
      const schema = picked ?? fallback
      return schema ? { connectionId: id, schema } : undefined
    }
    const offImport = on('menu:import', () => {
      const t = toolTarget()
      if (t) useStore.getState().openDialog({ kind: 'import', ...t })
    })
    const offCompare = on('menu:compare', () => {
      const t = toolTarget()
      if (t) useStore.getState().openTool('compare', t.connectionId, t.schema)
    })
    const offSaveAs = on('menu:save-file-as', () => {
      const id = activeEditor()
      if (id) void useEditors.getState().save(id, true)
    })
    // Closing the window with uncommitted transactions or unsaved scripts asks first. The main process
    // closes the window anyway if this renderer does not answer, so an error here can never trap the user.
    const offClose = on('app:close-requested', () => {
      void (async () => {
        try {
          const editors = Object.values(useEditors.getState().editors)
          const objects = Object.values(useObjects.getState().tabs)
          if (!editors.some((x) => x.txOpen || x.dirty) && !objects.some(tabDirty)) {
            return void (await call('app:close-reply', 'close'))
          }
          await call('app:close-reply', 'pending')
          const ok =
            (await useEditors.getState().requestClose(editors.map((x) => x.id))) &&
            (await useObjects.getState().requestClose(objects.map((x) => x.id)))
          await call('app:close-reply', ok ? 'close' : 'cancel')
        } catch {
          await call('app:close-reply', 'close').catch(() => undefined)
        }
      })()
    })
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        filterRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      clearInterval(t)
      offMenu()
      offReset()
      offEditor()
      offOpen()
      offSave()
      offSaveAs()
      offImport()
      offCompare()
      window.removeEventListener('keydown', onKey)
      offClose()
      offRelease()
    }
  }, [])

  // Notices fade out on their own.
  useEffect(() => {
    if (!st.notice) return
    const t = setTimeout(() => useStore.setState({ notice: null }), st.notice.kind === 'error' ? 8000 : 4000)
    return () => clearTimeout(t)
  }, [st.notice])

  useEffect(() => {
    document.title = active ? `${active.name} — Meridian SQL` : 'Meridian SQL'
  }, [active])

  function startResize(e: React.MouseEvent): void {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidth
    const move = (ev: MouseEvent): void => setSidebarWidth(Math.min(600, Math.max(200, startW + ev.clientX - startX)))
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const isMac = info?.platform === 'darwin'
  const activeTab = st.tabs.find((t) => t.id === st.activeTab) ?? st.tabs[0]
  const prodActive = active?.environment === 'prod' && Boolean(activeSession)

  return (
    <div
      className={`shell ${isMac ? 'mac' : ''} ${prodActive ? 'prod-active' : ''}`}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
      <header className="titlebar">
        <Logo size={18} />
        <span className="brand">Meridian SQL</span>
        <nav className="toolbar" aria-label="Main toolbar">
          <button onClick={() => st.openDialog({ kind: 'connection' })} title="New Connection (Ctrl+Shift+N)">
            <Plus size={14} /> New Connection
          </button>
          {active && activeSession ? (
            <button onClick={() => void st.disconnect(active.id)} title={`Disconnect ${active.name}`}>
              <Unplug size={14} /> Disconnect
            </button>
          ) : (
            <button
              disabled={!active || st.connecting[active.id]}
              onClick={() => active && void st.connect(active.id)}
              title={active ? `Connect ${active.name}` : 'Select a connection'}
            >
              <Plug size={14} /> Connect
            </button>
          )}
          <span className="toolbar-sep" />
          <button
            disabled={!editorTarget || st.connecting[editorTarget.id]}
            onClick={() => editorTarget && st.openEditor(editorTarget.id)}
            title={editorTarget ? `New SQL editor on ${editorTarget.name} (Ctrl+N)` : 'Select a connection'}
          >
            <FileCode2 size={14} /> SQL Editor
          </button>
          <button
            disabled={!editorTarget || !st.sessions[editorTarget.id]}
            onClick={() => editorTarget && void useEditors.getState().openFile(editorTarget.id)}
            title={
              editorTarget && st.sessions[editorTarget.id]
                ? `Open a SQL file on ${editorTarget.name} (Ctrl+O)`
                : 'Connect first'
            }
          >
            <FolderOpen size={14} /> Open
          </button>
          <button
            disabled={activeTab?.kind !== 'sql'}
            onClick={() => activeTab?.kind === 'sql' && void useEditors.getState().explain(activeTab.id, false)}
            title={
              activeTab?.kind === 'sql'
                ? 'Show the plan of the statement at the cursor (Ctrl+E)'
                : 'Open a SQL editor to explain a statement'
            }
          >
            <Network size={14} /> Explain Plan
          </button>
          <button
            disabled={!editorTarget || !st.sessions[editorTarget.id] || !ENGINES[editorTarget.engine].monitor}
            onClick={() => editorTarget && st.openMonitor(editorTarget.id)}
            title={
              editorTarget && !ENGINES[editorTarget.engine].monitor
                ? 'SQLite has no server to monitor'
                : editorTarget && st.sessions[editorTarget.id]
                  ? `Sessions, locks, top SQL and live statistics of ${editorTarget.name}`
                  : 'Connect first'
            }
          >
            <Activity size={14} /> Monitor
          </button>
        </nav>
      </header>

      <aside className="explorer" aria-label="Object explorer">
        <div className="panel-header">
          <span className="panel-title">Connections</span>
          <span className="spacer" />
          <button
            className="icon-button"
            title={st.showSystem ? 'Hide system schemas' : 'Show system schemas'}
            aria-pressed={st.showSystem}
            onClick={() => st.setShowSystem(!st.showSystem)}
          >
            {st.showSystem ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
          <button
            className="icon-button"
            title="Refresh selected connection"
            disabled={!activeSession}
            onClick={() => active && st.refreshConnection(active.id)}
          >
            <RefreshCw size={14} />
          </button>
          <button className="icon-button" title="New Connection" onClick={() => st.openDialog({ kind: 'connection' })}>
            <Plus size={14} />
          </button>
        </div>
        <div className="filter-box">
          <Search size={13} className="muted" />
          <input
            ref={filterRef}
            value={st.filter}
            placeholder="Filter connections and objects"
            aria-label="Filter"
            onChange={(e) => st.setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && st.setFilter('')}
          />
          {st.filter && (
            <button className="icon-button" aria-label="Clear filter" onClick={() => st.setFilter('')}>
              <X size={12} />
            </button>
          )}
        </div>
        <ConnectionTree />
      </aside>
      <div className="resizer" onMouseDown={startResize} role="separator" aria-orientation="vertical" />

      <main className="workspace">
        <div className="tabs" role="tablist" aria-label="Open tabs">
          {st.tabs.map((t) => (
            // The tab and its close button are siblings: a control inside a tab is unreachable for screen readers.
            <div
              key={t.id}
              role="presentation"
              className={`tab ${t.id === st.activeTab ? 'active' : ''}`}
              onClick={() => st.setActiveTab(t.id)}
              onMouseDown={(e) => e.button === 1 && st.closeTab(t.id)}
              title={
                t.kind === 'object'
                  ? `${t.object.schema}.${t.object.name}`
                  : t.kind === 'sql'
                    ? editorTitle(t.id)
                    : t.kind === 'design'
                      ? `New table in ${t.schema}`
                      : t.kind === 'monitor'
                        ? 'Server monitor'
                        : t.kind === 'compare' || t.kind === 'erd' || t.kind === 'builder'
                          ? `${t.kind === 'compare' ? 'Compare' : t.kind === 'erd' ? 'ER diagram of' : 'Query builder on'} ${t.schema}`
                          : undefined
              }
            >
              <button
                type="button"
                role="tab"
                className="tab-label"
                aria-selected={t.id === st.activeTab}
                tabIndex={t.id === st.activeTab ? 0 : -1}
                aria-keyshortcuts={t.kind === 'welcome' ? undefined : 'Delete'}
                onKeyDown={(e) => {
                  if (e.key === 'Delete' && t.kind !== 'welcome') return st.closeTab(t.id)
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
                  const i = st.tabs.findIndex((x) => x.id === t.id)
                  const next = st.tabs[(i + (e.key === 'ArrowRight' ? 1 : st.tabs.length - 1)) % st.tabs.length]
                  if (!next) return
                  st.setActiveTab(next.id)
                  const row = e.currentTarget.closest('[role=tablist]')
                  requestAnimationFrame(() => row?.querySelector<HTMLElement>('.tab.active [role=tab]')?.focus())
                }}
              >
                {t.kind !== 'welcome' && <TabEnv connectionId={t.connectionId} />}
                {t.kind === 'welcome' ? (
                  'Welcome'
                ) : t.kind === 'sql' ? (
                  <EditorTabLabel id={t.id} />
                ) : t.kind === 'monitor' ? (
                  <>
                    <Activity size={12} /> Monitor
                  </>
                ) : t.kind === 'compare' ? (
                  <>
                    <GitCompareArrows size={12} /> Compare
                  </>
                ) : t.kind === 'erd' ? (
                  <>
                    <Workflow size={12} /> {t.schema} diagram
                  </>
                ) : t.kind === 'builder' ? (
                  <>
                    <Blocks size={12} /> Query builder
                  </>
                ) : (
                  <ObjectTabLabel id={t.id} label={t.kind === 'object' ? t.object.name : 'New table'} />
                )}
              </button>
              {t.kind !== 'welcome' && (
                // Out of the tab order (a tab list may hold only tabs); keyboard users press Delete on the tab.
                <button
                  type="button"
                  className="tab-close"
                  tabIndex={-1}
                  aria-hidden="true"
                  aria-label="Close tab"
                  onClick={(e) => {
                    e.stopPropagation()
                    st.closeTab(t.id)
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="tab-body">
          {activeTab?.kind === 'sql' ? (
            <SqlEditor key={activeTab.id} tabId={activeTab.id} />
          ) : activeTab?.kind === 'compare' ? (
            <CompareTab key={activeTab.id} tabId={activeTab.id} />
          ) : activeTab?.kind === 'erd' ? (
            <ErdTab key={activeTab.id} tabId={activeTab.id} />
          ) : activeTab?.kind === 'builder' ? (
            <BuilderTab key={activeTab.id} tabId={activeTab.id} />
          ) : activeTab?.kind === 'monitor' ? (
            <MonitorTab key={activeTab.id} tabId={activeTab.id} />
          ) : activeTab?.kind === 'object' || activeTab?.kind === 'design' ? (
            <ObjectTab key={activeTab.id} tabId={activeTab.id} />
          ) : (
            <section className="welcome">
              <Logo size={64} />
              <h1>Meridian SQL</h1>
              <p className="tagline">Professional database development &amp; administration</p>
              <div className="engines">
                {ENGINE_IDS.map((id) => (
                  <span key={id} className="engine-chip">
                    <EngineBadge engine={id} /> {ENGINES[id].label}
                  </span>
                ))}
              </div>
              <button className="primary large" onClick={() => st.openDialog({ kind: 'connection' })}>
                <Plus size={15} /> New Connection
              </button>
            </section>
          )}
        </div>
      </main>

      <footer className="statusbar">
        <span>
          <span className={`dot ${health?.ok ? 'ok' : workerError ? 'err' : ''}`} />
          {workerError ? `DB worker: ${workerError}` : health ? 'DB worker ready' : 'Starting DB worker…'}
        </span>
        {active && (
          <span className="status-conn">
            <span className="env-dot" style={{ background: ENVIRONMENTS[active.environment].color }} />
            {active.name}
            {activeSession ? ` · ${activeSession.serverVersion}` : ' · not connected'}
          </span>
        )}
        <span className="spacer" />
        <ReleaseStatus />
        {info && (
          <span>
            v{info.version} · {info.platform}/{info.arch}
          </span>
        )}
      </footer>

      {st.notice && (
        <div className={`toast ${st.notice.kind}`} role="alert" onClick={() => useStore.setState({ notice: null })}>
          {st.notice.text}
        </div>
      )}
      <Dialogs />
    </div>
  )
}

function editorTitle(id: string): string | undefined {
  const e = useEditors.getState().editors[id]
  return e?.filePath ?? e?.title
}

function EditorTabLabel({ id }: { id: string }): React.JSX.Element {
  const title = useEditors((s) => s.editors[id]?.title ?? 'SQL')
  const dirty = useEditors((s) => s.editors[id]?.dirty ?? false)
  const tx = useEditors((s) => s.editors[id]?.txOpen ?? false)
  const running = useEditors((s) => s.editors[id]?.running ?? false)
  return (
    <>
      {title}
      {dirty && <span className="dirty-dot" aria-label="unsaved" />}
      {tx && <span className="tx-dot" title="Uncommitted transaction" aria-label="uncommitted transaction" />}
      {running && <span className="spin-dot" aria-label="running" />}
    </>
  )
}

function ObjectTabLabel({ id, label }: { id: string; label: string }): React.JSX.Element {
  const dirty = useObjects((s) => tabDirty(s.tabs[id]))
  return (
    <>
      {label}
      {dirty && <span className="dirty-dot" aria-label="unsaved changes" />}
    </>
  )
}

function TabEnv({ connectionId }: { connectionId: string }): React.JSX.Element | null {
  const env = useStore((s) => s.connections.find((c) => c.id === connectionId)?.environment)
  return env ? <span className="tab-env" style={{ background: ENVIRONMENTS[env].color }} /> : null
}
