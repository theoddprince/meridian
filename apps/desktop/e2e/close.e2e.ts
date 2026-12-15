/**
 * End-to-end: closing the window. The app asks before discarding unsaved scripts or uncommitted
 * work, but must never become impossible to close, even when the page is frozen.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-close-'))
const sqliteFile = join(work, 'c.db')
new DatabaseSync(sqliteFile).close()

let app: ElectronApplication
let page: Page
/** Kept from launch: Playwright cannot hand it out any more once the app has exited. */
let proc: ChildProcess

/** Starts the app with an SQLite connection and an editor holding unsaved text. */
async function launchWithUnsavedEditor(name: string): Promise<void> {
  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: { ...process.env, MERIDIAN_USER_DATA: join(work, name) }
  })
  proc = app.process()
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
  await page.getByRole('button', { name: 'New Connection' }).first().click()
  await page.getByRole('radio', { name: 'SQLite' }).click()
  await page.getByLabel('Connection name').fill('C')
  await page.getByLabel('Database file').fill(sqliteFile)
  await page.getByRole('button', { name: 'Save & Connect' }).click()
  await page.locator('.tree-row[data-label="main"]').waitFor()
  await page.getByRole('button', { name: 'SQL Editor' }).click()
  await page.locator('.sql-editor .monaco-editor').click()
  await page.keyboard.insertText('SELECT 1')
}

/** Asks the main process to close the window, as the title-bar button does. */
async function requestClose(): Promise<void> {
  // The app may be gone before evaluate() returns, which is the point of some tests.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close()).catch(() => undefined)
}

/**
 * The window has closed. Elsewhere that ends the app, so this waits for the process to exit (and
 * let go of its files); on macOS the app keeps running without windows, as Mac apps do.
 */
function windowClosed(): Promise<void> {
  return new Promise((r) => {
    if (proc.exitCode !== null || (process.platform === 'darwin' && page.isClosed())) return r()
    proc.once('exit', () => r())
    if (process.platform === 'darwin') page.once('close', () => r())
  })
}

afterEach(async () => {
  if (proc && proc.exitCode === null) proc.kill()
})

afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }))

describe('closing the window', () => {
  it('asks about unsaved scripts, and Cancel keeps the window open', async () => {
    await launchWithUnsavedEditor('a')
    await requestClose()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.textContent()).toContain('Unsaved changes in SQL 1')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await page.waitForTimeout(2500)
    expect(proc.exitCode).toBeNull()
    expect(page.isClosed()).toBe(false)

    // Asking again and confirming closes the app.
    await requestClose()
    await page.getByRole('dialog').getByRole('button', { name: 'Close without saving' }).click()
    await windowClosed()
  })

  it('closes even when the page is frozen', async () => {
    await launchWithUnsavedEditor('b')
    // Freeze the renderer: it can no longer answer the close request.
    void page
      .evaluate(() => {
        for (;;) {
          // busy loop
        }
      })
      .catch(() => undefined)
    await page.waitForTimeout(300)
    const started = Date.now()
    await requestClose()
    await windowClosed()
    expect(Date.now() - started).toBeLessThan(10_000)
  })
})
