import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, shell } from 'electron'
import type { LegalDocument } from '@meridian/ipc-contract'
import { crashReportingActive, reportError } from './crash'
import { handle, send } from './ipc'
import type { Licensing } from './licensing'
import type { Settings } from './settings'
import type { Updater } from './updater'

const LEGAL_FILES: Record<LegalDocument, string> = {
  eula: 'EULA.txt',
  notices: 'THIRD_PARTY_NOTICES.txt',
  privacy: 'PRIVACY.txt'
}

/** Documents shipped with the app: in the installed app's resources, or the source tree in development. */
export function legalDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'legal') : join(app.getAppPath(), 'resources', 'legal')
}

export function registerAppIpc(deps: {
  settings: Settings
  licensing: Licensing
  updater: Updater
  crashReportingConfigured: boolean
}): void {
  const { settings, licensing, updater } = deps

  handle('settings:get', () => ({
    settings: settings.get(),
    capabilities: {
      crashReporting: deps.crashReportingConfigured,
      crashReportingActive: crashReportingActive(),
      licensing: licensing.enabled,
      updates: updater.get().state !== 'unsupported'
    }
  }))
  handle('settings:set', (changes) => {
    const next = settings.set(changes)
    if (changes.autoUpdate !== undefined) updater.schedule(next.autoUpdate)
    return next
  })

  const publish = <T>(s: T): T => {
    send('license:status', licensing.status())
    return s
  }
  handle('license:status', () => licensing.status())
  handle('license:activate', async (key) => publish(await licensing.activate(key)))
  handle('license:deactivate', async () => publish(await licensing.deactivate()))

  handle('update:status', () => updater.get())
  handle('update:check', () => updater.check())
  handle('update:install', () => updater.install())

  handle('app:legal', async (doc) => {
    const file = LEGAL_FILES[doc]
    if (!file) throw new Error('Unknown document')
    try {
      return await readFile(join(legalDir(), file), 'utf8')
    } catch {
      return doc === 'notices'
        ? 'The third-party notices are generated when the app is packaged (npm run notices).'
        : 'This document is missing from this build.'
    }
  })
  handle('app:report-error', (e) => reportError(String(e.source).slice(0, 40), String(e.message), e.stack))
  handle('app:open-external', async (url) => {
    if (!/^https:\/\//.test(url)) throw new Error('Only https links can be opened')
    await shell.openExternal(url)
  })
}
