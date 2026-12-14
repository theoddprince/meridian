import { create } from 'zustand'
import type { LockInfo, ServerMetric, ServerSession, TopStatement } from '@meridian/core'
import { call, message } from '../api'
import { choose } from '../editor/editors'
import { useStore, type Load } from '../store'

export type MonitorView = 'dashboard' | 'sessions' | 'locks' | 'top'

/** One poll of the server's statistics. */
export interface Sample {
  at: number
  values: Record<string, number>
}

export interface MonitorTabState {
  id: string
  connectionId: string
  view: MonitorView
  session: { status: 'none' | 'opening' | 'ready' | 'error'; sessionId?: string; error?: string }
  sessions: Load<ServerSession[]> | null
  locks: Load<LockInfo[]> | null
  top: Load<TopStatement[]> | null
  /** The metrics of the last poll, in the engine's order. */
  metrics: ServerMetric[]
  samples: Sample[]
  metricsError?: string
  paused: boolean
  /** Refresh the session and lock lists on their own. */
  autoRefresh: boolean
}

/** How long the dashboard keeps, and how often it polls. */
export const WINDOW_MS = 3 * 60_000
export const POLL_MS = 2000

interface MonitorState {
  tabs: Record<string, MonitorTabState>
  init(tabId: string): void
  setView(tabId: string, view: MonitorView): void
  refresh(tabId: string, what: 'sessions' | 'locks' | 'top'): Promise<void>
  poll(tabId: string): Promise<void>
  setPaused(tabId: string, paused: boolean): void
  setAutoRefresh(tabId: string, on: boolean): void
  kill(tabId: string, target: ServerSession, what: 'query' | 'session'): Promise<void>
}

export const useMonitor = create<MonitorState>()((set, get) => {
  const patch = (tabId: string, p: Partial<MonitorTabState>): void =>
    set((s) => {
      const t = s.tabs[tabId]
      return t ? { tabs: { ...s.tabs, [tabId]: { ...t, ...p } } } : s
    })

  /** The monitor's own session, so reading the server's state never waits behind other work. */
  const opening = new Map<string, Promise<string | null>>()
  function session(tabId: string): Promise<string | null> {
    const t = get().tabs[tabId]
    if (!t) return Promise.resolve(null)
    if (t.session.status === 'ready' && t.session.sessionId) return Promise.resolve(t.session.sessionId)
    const pending = opening.get(tabId)
    if (pending) return pending
    const p = (async () => {
      patch(tabId, { session: { status: 'opening' } })
      try {
        const info = await call('session:open', t.connectionId)
        if (!get().tabs[tabId]) {
          await call('session:close', info.sessionId).catch(() => undefined)
          return null
        }
        patch(tabId, { session: { status: 'ready', sessionId: info.sessionId } })
        return info.sessionId
      } catch (e) {
        patch(tabId, { session: { status: 'error', error: message(e) } })
        return null
      } finally {
        opening.delete(tabId)
      }
    })()
    opening.set(tabId, p)
    return p
  }

  return {
    tabs: {},

    init(tabId) {
      if (get().tabs[tabId]) return
      const tab = useStore.getState().tabs.find((t) => t.id === tabId)
      if (tab?.kind !== 'monitor') return
      set((s) => ({
        tabs: {
          ...s.tabs,
          [tabId]: {
            id: tabId,
            connectionId: tab.connectionId,
            view: 'dashboard',
            session: { status: 'none' },
            sessions: null,
            locks: null,
            top: null,
            metrics: [],
            samples: [],
            paused: false,
            autoRefresh: true
          }
        }
      }))
    },

    setView(tabId, view) {
      patch(tabId, { view })
      const t = get().tabs[tabId]
      if (view !== 'dashboard' && t && !t[view]) void get().refresh(tabId, view)
    },

    async refresh(tabId, what) {
      const t = get().tabs[tabId]
      if (!t) return
      // Keep the rows on screen while refreshing; show "loading" only the first time.
      if (!t[what] || t[what]?.status === 'error') patch(tabId, { [what]: { status: 'loading' } })
      const sessionId = await session(tabId)
      if (!sessionId) {
        patch(tabId, { [what]: { status: 'error', error: get().tabs[tabId]?.session.error ?? 'Not connected' } })
        return
      }
      try {
        const items =
          what === 'sessions'
            ? await call('monitor:sessions', sessionId)
            : what === 'locks'
              ? await call('monitor:locks', sessionId)
              : await call('monitor:top', sessionId, 50)
        patch(tabId, { [what]: { status: 'ready', items } })
      } catch (e) {
        patch(tabId, { [what]: { status: 'error', error: message(e) } })
      }
    },

    async poll(tabId) {
      const t = get().tabs[tabId]
      if (!t || t.paused) return
      const sessionId = await session(tabId)
      if (!sessionId) {
        patch(tabId, { metricsError: get().tabs[tabId]?.session.error })
        return
      }
      try {
        const metrics = await call('monitor:metrics', sessionId)
        const now = Date.now()
        const cur = get().tabs[tabId]
        if (!cur) return
        const sample: Sample = { at: now, values: Object.fromEntries(metrics.map((m) => [m.key, m.value])) }
        patch(tabId, {
          metrics,
          metricsError: undefined,
          samples: [...cur.samples.filter((x) => x.at >= now - WINDOW_MS - POLL_MS * 2), sample]
        })
      } catch (e) {
        patch(tabId, { metricsError: message(e) })
      }
    },

    setPaused(tabId, paused) {
      patch(tabId, { paused })
    },

    setAutoRefresh(tabId, autoRefresh) {
      patch(tabId, { autoRefresh })
    },

    async kill(tabId, target, what) {
      const t = get().tabs[tabId]
      const conn = useStore.getState().connections.find((c) => c.id === t?.connectionId)
      if (!t || !conn) return
      const who = [target.user, target.program, target.client].filter(Boolean).join(' · ')
      const answer = await choose(
        what === 'query' ? 'Cancel statement' : 'End session',
        (what === 'query'
          ? `Cancel the statement running in session ${target.id}${who ? ` (${who})` : ''}?`
          : `End session ${target.id}${who ? ` (${who})` : ''}? Its uncommitted work is rolled back.`) +
          (conn.environment === 'prod' ? ` ${conn.name} is a PRODUCTION connection.` : ''),
        [{ label: what === 'query' ? 'Cancel statement' : 'End session', value: 'yes', style: 'danger' }]
      )
      if (answer !== 'yes') return
      const sessionId = await session(tabId)
      if (!sessionId) return
      try {
        await call('monitor:kill', sessionId, target.id, what)
        useStore
          .getState()
          .notify(
            'info',
            what === 'query' ? `Cancelled the statement of session ${target.id}.` : `Ended session ${target.id}.`
          )
      } catch (e) {
        useStore.getState().notify('error', message(e))
      }
      await get().refresh(tabId, 'sessions')
    }
  }
})

// A monitor tab that closes (by the user, a disconnect or a worker restart) takes its session with it.
useStore.subscribe((s) => {
  const open = new Set(s.tabs.map((t) => t.id))
  const gone = Object.values(useMonitor.getState().tabs).filter((t) => !open.has(t.id))
  if (!gone.length) return
  useMonitor.setState((m) => {
    const tabs = { ...m.tabs }
    for (const t of gone) delete tabs[t.id]
    return { tabs }
  })
  for (const t of gone) if (t.session.sessionId) void call('session:close', t.session.sessionId).catch(() => undefined)
})

/** The value of a metric over time: counters become a rate per second. */
export function seriesOf(samples: Sample[], m: ServerMetric): { at: number; value: number }[] {
  if (m.kind === 'gauge')
    return samples.filter((s) => m.key in s.values).map((s) => ({ at: s.at, value: s.values[m.key] as number }))
  const out: { at: number; value: number }[] = []
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1] as Sample
    const b = samples[i] as Sample
    const va = a.values[m.key]
    const vb = b.values[m.key]
    if (va === undefined || vb === undefined) continue
    const seconds = (b.at - a.at) / 1000
    // A counter that went down was reset (server restart): skip that interval.
    if (seconds > 0 && vb >= va) out.push({ at: b.at, value: (vb - va) / seconds })
  }
  return out
}
