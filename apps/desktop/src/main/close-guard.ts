import { app, dialog, ipcMain, type BrowserWindow } from 'electron'

/** How long the renderer has to acknowledge a close request before the window closes anyway. */
const REPLY_TIMEOUT_MS = 1500

interface Guard {
  reply(decision: 'pending' | 'close' | 'cancel'): void
}

const guards = new Map<number, Guard>()
let quitting = false
app.on('before-quit', () => {
  quitting = true
})

ipcMain.handle('app:close-reply', (e, decision: 'pending' | 'close' | 'cancel') => {
  guards.get(e.sender.id)?.reply(decision)
})

/**
 * Lets the renderer ask about uncommitted transactions and unsaved scripts before the window closes,
 * without ever trapping the user: the main process stays in charge.
 *
 * - A renderer that does not answer within 1.5 s (crashed, hung, or broken by an error) cannot block
 *   the close.
 * - Closing again while the renderer's prompt is open offers "Close anyway" in a native dialog.
 * - A cancelled quit does not leave the app half shut down.
 */
export function guardClose(win: BrowserWindow): void {
  const id = win.webContents.id
  let allowed = false
  let state: 'idle' | 'asking' | 'pending' = 'idle'
  let timer: NodeJS.Timeout | undefined

  const closeNow = (): void => {
    allowed = true
    clearTimeout(timer)
    if (win.isDestroyed()) return
    win.close()
    // A hung renderer can stall close() itself (it waits on the page's unload handlers).
    setTimeout(() => {
      if (!win.isDestroyed()) win.destroy()
    }, 2000)
  }

  guards.set(id, {
    reply(decision) {
      if (decision === 'pending') {
        clearTimeout(timer)
        state = 'pending'
      } else if (decision === 'close') closeNow()
      else {
        clearTimeout(timer)
        state = 'idle'
        quitting = false
      }
    }
  })

  win.on('close', (e) => {
    if (allowed || win.webContents.isCrashed()) return
    e.preventDefault()
    if (state !== 'idle') {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: ['Close anyway', 'Keep open'],
        defaultId: 1,
        cancelId: 1,
        title: 'Meridian SQL',
        message: 'Close Meridian SQL anyway?',
        detail:
          'The window is still waiting for your answer about uncommitted transactions or unsaved scripts. ' +
          'If you close anyway, uncommitted work is rolled back by the server and unsaved text is lost.'
      })
      if (choice === 0) closeNow()
      return
    }
    state = 'asking'
    win.webContents.send('app:close-requested')
    timer = setTimeout(() => {
      if (state === 'asking') closeNow()
    }, REPLY_TIMEOUT_MS)
  })

  win.on('closed', () => {
    guards.delete(id)
    clearTimeout(timer)
    // On macOS closing the last window does not quit on its own; finish a quit the guard paused.
    if (quitting) app.quit()
  })
}
