import type { UpdateStatus } from '@meridian/ipc-contract'

/** The part of electron-updater's AppUpdater used here, so the logic can be tested without it. */
export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  on(event: 'checking-for-update', fn: () => void): unknown
  on(event: 'update-available', fn: (info: { version: string }) => void): unknown
  on(event: 'update-not-available', fn: () => void): unknown
  on(event: 'download-progress', fn: (p: { percent: number }) => void): unknown
  on(event: 'update-downloaded', fn: (info: { version: string }) => void): unknown
  on(event: 'error', fn: (e: Error) => void): unknown
  checkForUpdates(): Promise<unknown>
  quitAndInstall(): void
}

const FIRST_CHECK_MS = 15_000
const EVERY_MS = 6 * 60 * 60_000

/**
 * Background updates from the release feed: checks at start-up and every six hours when automatic
 * updates are on, downloads in the background, and installs on the next quit or when the user
 * chooses "Restart to update". Nothing is installed without the app being closed.
 */
export class Updater {
  private status: UpdateStatus
  private timer: NodeJS.Timeout | undefined
  private first: NodeJS.Timeout | undefined

  constructor(
    private readonly updater: UpdaterLike | null,
    private readonly publish: (s: UpdateStatus) => void,
    unsupportedReason = 'Updates are installed by the packaged app only.'
  ) {
    this.status = updater ? { state: 'idle' } : { state: 'unsupported', reason: unsupportedReason }
    if (!updater) return
    updater.autoDownload = true
    updater.autoInstallOnAppQuit = true
    updater.on('checking-for-update', () => this.set({ state: 'checking' }))
    updater.on('update-available', (i) => this.set({ state: 'downloading', version: i.version, percent: 0 }))
    updater.on('update-not-available', () => this.set({ state: 'none', checkedAt: Date.now() }))
    updater.on('download-progress', (p) => {
      const s = this.status
      if (s.state === 'downloading') this.set({ ...s, percent: Math.round(p.percent) })
    })
    updater.on('update-downloaded', (i) => this.set({ state: 'ready', version: i.version }))
    updater.on('error', (e) => this.fail(e))
  }

  get(): UpdateStatus {
    return this.status
  }

  /** Turns the periodic background checks on or off. */
  schedule(auto: boolean): void {
    clearTimeout(this.first)
    clearInterval(this.timer)
    this.first = this.timer = undefined
    if (!this.updater || !auto) return
    this.first = setTimeout(() => void this.check(), FIRST_CHECK_MS)
    this.timer = setInterval(() => void this.check(), EVERY_MS)
  }

  async check(): Promise<UpdateStatus> {
    const u = this.updater
    const s = this.status.state
    if (!u || s === 'checking' || s === 'downloading' || s === 'ready') return this.status
    try {
      await u.checkForUpdates()
    } catch (e) {
      this.fail(e)
    }
    return this.status
  }

  install(): void {
    if (this.updater && this.status.state === 'ready') this.updater.quitAndInstall()
  }

  private fail(e: unknown): void {
    // A failed check must not hide an update that is already downloaded.
    if (this.status.state === 'ready') return
    // Before the first release the feed is empty: that is "up to date", not a failure.
    if (/No published versions/i.test(e instanceof Error ? e.message : String(e))) {
      this.set({ state: 'none', checkedAt: Date.now() })
    } else this.set({ state: 'error', message: friendly(e) })
  }

  private set(s: UpdateStatus): void {
    this.status = s
    this.publish(s)
  }
}

function friendly(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|net::/.test(msg)) {
    return 'Could not reach the update server. Check your internet connection.'
  }
  if (/code signature|not signed|signature/i.test(msg)) {
    return 'The downloaded update failed its signature check and was not installed.'
  }
  // electron-updater errors can be very long (whole HTTP responses); keep the first line.
  return msg.split('\n')[0]!.slice(0, 300)
}
