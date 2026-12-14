import { app, BrowserWindow, nativeTheme, safeStorage, shell } from 'electron'
import { join } from 'node:path'
import { AppStore } from './app-store'
import { guardClose } from './close-guard'
import { ConnectionStore } from './connection-store'
import { DbWorker } from './db-worker'
import { registerIpc } from './ipc'
import { buildMenu } from './menu'
import { runSmokeTest } from './smoke'

const isMac = process.platform === 'darwin'
let mainWindow: BrowserWindow | null = null
const worker = new DbWorker(join(__dirname, 'worker.js'))

app.setName('Meridian SQL')
// Lets tests and multiple profiles run against an isolated settings folder.
if (process.env['MERIDIAN_USER_DATA']) app.setPath('userData', process.env['MERIDIAN_USER_DATA'])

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
  worker.start()
  registerIpc(store, worker, appStore)
  buildMenu()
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
