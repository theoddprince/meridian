import { type } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, nativeTheme, safeStorage, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import { registerAppIpc } from './app-ipc'
import { AppStore } from './app-store'
import { licenseConfig, sentryDsn } from './build-config'
import { guardClose } from './close-guard'
import { ConnectionStore } from './connection-store'
import { reportError, startCrashReporting } from './crash'
import { DbWorker } from './db-worker'
import { machineFingerprint } from './fingerprint'
import { registerIpc, send } from './ipc'
import { Licensing, type LicenseFile } from './licensing'
import { buildMenu } from './menu'
import { readJson, Settings, writeJson } from './settings'
import { runSmokeTest } from './smoke'
import { Updater } from './updater'

const isMac = process.platform === 'darwin'
let mainWindow: BrowserWindow | null = null
const worker = new DbWorker(join(__dirname, 'worker.js'))

app.setName('Meridian SQL')
// Lets tests and multiple profiles run against an isolated settings folder.
if (process.env['MERIDIAN_USER_DATA']) app.setPath('userData', process.env['MERIDIAN_USER_DATA'])

const settings = new Settings(join(app.getPath('userData'), 'settings.json'))
// Must start before the app is ready to catch start-up crashes; off unless the user opted in.
startCrashReporting(sentryDsn(), settings.get().crashReports, app.getVersion())

/** Secrets at rest go through the OS keychain when it is available (as for connection passwords). */
const keychain = {
  encrypt: (s: string): string =>
    safeStorage.isEncryptionAvailable() ? 'safe:' + safeStorage.encryptString(s).toString('base64') : 'plain:' + s,
  decrypt: (s: string): string =>
    s.startsWith('safe:') ? safeStorage.decryptString(Buffer.from(s.slice(5), 'base64')) : s.replace(/^plain:/, '')
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'Meridian SQL',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f6f7f9',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  const smokeOut = process.env['MERIDIAN_SMOKE']
  if (smokeOut) runSmokeTest(mainWindow, smokeOut)

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  guardClose(mainWindow)

  // Open external links in the user's browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

void app.whenReady().then(() => {
  const store = new ConnectionStore(join(app.getPath('userData'), 'connections.json'), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64'))
  })
  const appStore = new AppStore(join(app.getPath('userData'), 'meridian.db'))
  app.on('will-quit', () => appStore.close())

  const licenseFile = join(app.getPath('userData'), 'license.json')
  const licenseCfg = licenseConfig()
  const licensing = new Licensing(licenseCfg, {
    load: () => readJson<LicenseFile>(licenseFile),
    save: (f) => writeJson(licenseFile, f),
    ...keychain,
    fingerprint: licenseCfg ? machineFingerprint() : '',
    // Not the host name, which often contains a person's name.
    machineName: `Meridian SQL on ${type()}`,
    platform: `${process.platform}-${process.arch}`
  })
  const refreshLicense = (): void =>
    void licensing.refresh().then(
      (s) => send('license:status', s),
      (e: unknown) => console.error('[license]', e)
    )
  if (licensing.enabled) {
    refreshLicense()
    setInterval(refreshLicense, 12 * 3600_000).unref()
  }

  const updatesOff = !app.isPackaged
    ? 'Updates are installed by the packaged app only.'
    : process.env['MERIDIAN_DISABLE_UPDATES']
      ? 'Updates are turned off by the MERIDIAN_DISABLE_UPDATES setting.'
      : null
  const updater = new Updater(updatesOff ? null : autoUpdater, (s) => send('update:status', s), updatesOff ?? undefined)
  updater.schedule(settings.get().autoUpdate)

  worker.start()
  registerIpc(store, worker, appStore, () => licensing.assertUsable())
  // A worker crash is worth a report (when the user opted in); registerIpc handles the recovery.
  const recover = worker.onRestart
  worker.onRestart = (reason) => {
    reportError('worker', reason)
    recover(reason)
  }
  registerAppIpc({ settings, licensing, updater, crashReportingConfigured: !!sentryDsn() })
  buildMenu({ checkForUpdates: () => void updater.check() })
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})

// Not before-quit: a window may still cancel the quit (uncommitted work), and the sessions must survive that.
app.on('will-quit', () => worker.stop())
