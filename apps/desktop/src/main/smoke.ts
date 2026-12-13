import { app, type BrowserWindow } from 'electron'
import { writeFileSync } from 'node:fs'

/**
 * Smoke test (MERIDIAN_SMOKE=<png path>): waits until the renderer reports the
 * DB worker is ready, saves a screenshot, and exits 0, or exits 1 after a timeout.
 * Used locally and in CI on Windows and macOS.
 */
export function runSmokeTest(win: BrowserWindow, outPath: string): void {
  const deadline = Date.now() + 20_000
  win.webContents.once('did-finish-load', async () => {
    while (Date.now() < deadline) {
      const ready = await win.webContents.executeJavaScript(`document.querySelector('.statusbar .dot.ok') !== null`)
      if (ready) {
        await new Promise((r) => setTimeout(r, 300))
        writeFileSync(outPath, (await win.webContents.capturePage()).toPNG())
        console.log(`SMOKE OK: screenshot saved to ${outPath}`)
        app.exit(0)
        return
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    console.error('SMOKE FAILED: DB worker never reported ready')
    app.exit(1)
  })
}
