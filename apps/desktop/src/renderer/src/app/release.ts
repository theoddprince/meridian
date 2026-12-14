import { create } from 'zustand'
import type { AppCapabilities, AppSettings, LicenseStatus, UpdateStatus } from '@meridian/ipc-contract'
import { call, message, on } from '../api'
import { useStore } from '../store'

interface ReleaseState {
  license: LicenseStatus | null
  update: UpdateStatus | null
  settings: AppSettings | null
  capabilities: AppCapabilities | null
  /** Loads the state and follows changes pushed by the main process; returns the unsubscribe. */
  start(): () => void
  saveSettings(changes: Partial<AppSettings>): Promise<void>
}

export const useRelease = create<ReleaseState>((set) => ({
  license: null,
  update: null,
  settings: null,
  capabilities: null,

  start() {
    const fail = (e: unknown): void => useStore.getState().notify('error', message(e))
    let shownExpired = false
    const onLicense = (license: LicenseStatus): void => {
      set({ license })
      // Once per start: an ended trial or license explains itself instead of failing at the next connect.
      if (license.state === 'expired' && !shownExpired && !useStore.getState().dialog) {
        shownExpired = true
        useStore.getState().openDialog({ kind: 'license' })
      }
    }
    call('license:status').then(onLicense, fail)
    call('update:status').then((update) => set({ update }), fail)
    call('settings:get').then((r) => set({ settings: r.settings, capabilities: r.capabilities }), fail)
    const offs = [
      on('license:status', onLicense),
      on('update:status', (update) => set({ update })),
      on('menu:settings', () => useStore.getState().openDialog({ kind: 'settings' })),
      on('menu:license', () => useStore.getState().openDialog({ kind: 'license' })),
      on('menu:about', () => useStore.getState().openDialog({ kind: 'about' }))
    ]
    return () => offs.forEach((off) => off())
  },

  async saveSettings(changes) {
    const settings = await call('settings:set', changes)
    set({ settings })
  }
}))

export function updateText(u: UpdateStatus): string {
  switch (u.state) {
    case 'unsupported':
      return u.reason
    case 'idle':
      return 'Not checked yet.'
    case 'checking':
      return 'Checking for updates…'
    case 'available':
      return `Version ${u.version} is available.`
    case 'none':
      return `Meridian SQL is up to date (checked ${new Date(u.checkedAt).toLocaleTimeString()}).`
    case 'downloading':
      return `Downloading version ${u.version}… ${u.percent}%`
    case 'ready':
      return `Version ${u.version} is ready to install.`
    case 'error':
      return `Update check failed: ${u.message}`
  }
}

export function licenseText(l: LicenseStatus): string {
  switch (l.state) {
    case 'disabled':
      return 'This build does not require a license.'
    case 'trial':
      return `Trial: ${l.daysLeft} ${l.daysLeft === 1 ? 'day' : 'days'} left`
    case 'expired':
      return 'No valid license'
    case 'licensed':
      return l.name ? `Licensed: ${l.name}` : 'Licensed'
  }
}

/** Reports an error the renderer could not handle; the main process drops it unless the user opted in. */
export function reportRendererError(source: string, e: unknown): void {
  const err = e instanceof Error ? e : new Error(String(e))
  void call('app:report-error', { source, message: err.message, stack: err.stack }).catch(() => undefined)
}
