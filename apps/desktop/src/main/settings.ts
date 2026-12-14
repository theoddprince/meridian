import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { AppSettings } from '@meridian/ipc-contract'

export const DEFAULT_SETTINGS: AppSettings = { autoUpdate: true, crashReports: false }

/** Application preferences in a small JSON file; read synchronously because crash reporting starts before the app is ready. */
export class Settings {
  private value: AppSettings

  constructor(private readonly file: string) {
    this.value = { ...DEFAULT_SETTINGS }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppSettings>
      if (typeof raw.autoUpdate === 'boolean') this.value.autoUpdate = raw.autoUpdate
      if (typeof raw.crashReports === 'boolean') this.value.crashReports = raw.crashReports
    } catch {
      // First start, or an unreadable file: defaults. Crash reports stay off unless the user turns them on.
    }
  }

  get(): AppSettings {
    return { ...this.value }
  }

  set(changes: Partial<AppSettings>): AppSettings {
    const next = { ...this.value }
    if (typeof changes.autoUpdate === 'boolean') next.autoUpdate = changes.autoUpdate
    if (typeof changes.crashReports === 'boolean') next.crashReports = changes.crashReports
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2))
    renameSync(tmp, this.file)
    this.value = next
    return this.get()
  }
}

/** Reads a small JSON file, or null when it is missing or unreadable. */
export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, file)
}
