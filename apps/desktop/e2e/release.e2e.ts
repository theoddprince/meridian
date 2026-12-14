/**
 * End-to-end: trial, license activation, settings, crash reports and the about box in the built app
 * (run `npm run build` first). Licensing and crash reporting talk to local fakes of Keygen and Sentry.
 */
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChildProcess } from 'node:child_process'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LICENSE_KEY, startKeygen, startSentry } from './fakes'

const appDir = resolve(__dirname, '..')
const electronPath = createRequire(import.meta.url)('electron') as unknown as string
const shots = process.env['MERIDIAN_E2E_SHOTS']
const DAY = 86_400_000

const work = mkdtempSync(join(tmpdir(), 'meridian-e2e-release-'))
const userData = join(work, 'userdata')
let keygen: Awaited<ReturnType<typeof startKeygen>>
let sentry: Awaited<ReturnType<typeof startSentry>>
let app: ElectronApplication | undefined
let proc: ChildProcess | undefined
let page: Page

async function launch(): Promise<void> {
  app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir],
    env: {
      ...process.env,
      MERIDIAN_USER_DATA: userData,
      MERIDIAN_LICENSE_ACCOUNT: keygen.account,
      MERIDIAN_LICENSE_PUBLIC_KEY: keygen.publicKey,
      MERIDIAN_LICENSE_API: keygen.url,
      MERIDIAN_SENTRY_DSN: sentry.dsn
    }
  })
  proc = app.process()
  page = await app.firstWindow()
  await page.locator('.statusbar .dot.ok').waitFor({ timeout: 20_000 })
}

async function quit(): Promise<void> {
  await app?.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined)
  if (proc && proc.exitCode === null) {
    const p = proc
    await new Promise<void>((r) => {
      const t = setTimeout(() => (p.kill(), r()), 5000)
      p.once('exit', () => (clearTimeout(t), r()))
    })
  }
  app = undefined
}

/** Sends a menu command the way the application menu does. */
async function menu(channel: 'menu:settings' | 'menu:license' | 'menu:about'): Promise<void> {
  await app!.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send(c), channel)
}

async function shot(name: string): Promise<void> {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) })
}

beforeAll(async () => {
  new DatabaseSync(join(work, 'local.db')).close()
  keygen = await startKeygen()
  sentry = await startSentry()
  // A trial that started 20 days ago: over.
  mkdirSync(userData, { recursive: true })
  const started = Date.now() - 20 * DAY
  writeFileSync(join(userData, 'license.json'), JSON.stringify({ trialStartedAt: started, lastSeenAt: started }))
  await launch()
}, 120_000)

afterAll(async () => {
  await quit()
  keygen?.close()
  sentry?.close()
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
})

describe('trial and license', () => {
  it('explains an ended trial at start-up and refuses new connections', async () => {
    const dialog = page.getByRole('dialog', { name: 'License' })
    await expect.poll(() => dialog.getByRole('alert').first().textContent()).toContain('Your 14-day trial has ended.')
    await shot('m6-01-trial-ended')
    await dialog.getByRole('button', { name: 'Close' }).last().click()
    await expect.poll(() => page.locator('.statusbar').textContent()).toContain('License needed')

    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Local')
    await page.getByLabel('Database file').fill(join(work, 'local.db'))
    await page.getByRole('button', { name: 'Test Connection' }).click()
    await expect.poll(() => page.getByRole('dialog').textContent()).toContain('Enter a license key in Help → License')
    await page.getByRole('button', { name: 'Cancel' }).click()
  })

  it('rejects an unknown key and activates a valid one', async () => {
    await page.locator('.statusbar').getByRole('button', { name: 'License needed' }).click()
    const dialog = page.getByRole('dialog', { name: 'License' })
    await dialog.getByLabel('License key').fill('NOPE-NOPE')
    await dialog.getByRole('button', { name: 'Activate' }).click()
    await expect.poll(() => dialog.locator('.error-text').textContent()).toContain('was not found')

    await dialog.getByLabel('License key').fill(LICENSE_KEY)
    await dialog.getByRole('button', { name: 'Activate' }).click()
    await expect.poll(() => dialog.textContent()).toContain('Licensed to E2E Team')
    expect(await dialog.textContent()).toContain('T-0001')
    expect(await dialog.textContent()).not.toContain('MERI-DIAN')
    expect(keygen.machines.size).toBe(1)
    await shot('m6-02-licensed')
    await dialog.getByRole('button', { name: 'Close' }).last().click()
    await expect.poll(() => page.locator('.statusbar').textContent()).not.toContain('License needed')
  })

  it('connects once licensed, and stays licensed after a restart', async () => {
    await page.getByRole('button', { name: 'New Connection' }).first().click()
    await page.getByRole('radio', { name: 'SQLite' }).click()
    await page.getByLabel('Connection name').fill('Local')
    await page.getByLabel('Database file').fill(join(work, 'local.db'))
    await page.getByRole('button', { name: 'Save & Connect' }).click()
    await page.locator('.tree-row[data-label="Local"]').waitFor()
    await page.locator('.tree-row[data-label="main"]').first().waitFor()

    await quit()
    await launch()
    await menu('menu:license')
    await expect
      .poll(() => page.getByRole('dialog', { name: 'License' }).textContent())
      .toContain('Licensed to E2E Team')
  })

  it('deactivation frees the seat and returns to the ended trial', async () => {
    const dialog = page.getByRole('dialog', { name: 'License' })
    await dialog.getByRole('button', { name: 'Deactivate on this computer' }).click()
    await expect.poll(() => dialog.textContent()).toContain('trial has ended')
    expect(keygen.machines.size).toBe(0)
    await dialog.getByRole('button', { name: 'Close' }).last().click()
  })
})

describe('settings, crash reports and about', () => {
  it('crash reports are off by default and send nothing', async () => {
    await page.evaluate(() =>
      window.meridian.invoke('app:report-error', { source: 'e2e', message: 'should not be sent' })
    )
    await menu('menu:settings')
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    expect(await dialog.getByText('Updates are installed by the packaged app only.').count()).toBe(1)
    const crash = dialog.getByLabel('Send crash and error reports to help fix problems')
    expect(await crash.isChecked()).toBe(false)
    await crash.check()
    await expect.poll(() => dialog.textContent()).toContain('Takes effect the next time Meridian SQL starts.')
    await shot('m6-03-settings')
    await dialog.getByRole('button', { name: 'Done' }).click()
    await new Promise((r) => setTimeout(r, 1000))
    expect(sentry.envelopes.join('\n')).not.toContain('should not be sent')
  })

  it('after opting in and restarting, reports arrive scrubbed of secrets and the home folder', async () => {
    await quit()
    await launch()
    const home = homedir()
    await page.evaluate(
      ([h]) =>
        window.meridian.invoke('app:report-error', {
          source: 'e2e',
          message: `Boom while reading ${h}/scripts/q.sql with Password=Hunter2;`,
          stack: `Error: Boom\n    at load (${h}/app/thing.js:1:1)`
        }),
      [home]
    )
    await expect.poll(() => sentry.envelopes.join('\n'), { timeout: 15_000 }).toContain('Boom while reading')
    const sent = sentry.envelopes.join('\n')
    expect(sent).toContain('Password=<redacted>')
    expect(sent).not.toContain('Hunter2')
    expect(sent).not.toContain(home.replace(/\\/g, '\\\\'))
    expect(sent).not.toContain(home)
  })

  it('shows the version, license agreement, privacy notice and third-party notices', async () => {
    await menu('menu:about')
    const dialog = page.getByRole('dialog', { name: 'About Meridian SQL' })
    await expect.poll(() => dialog.textContent()).toMatch(/Meridian SQL \d+\.\d+\.\d+/)
    await dialog.getByRole('tab', { name: 'License Agreement' }).click()
    await expect.poll(() => dialog.locator('.legal-text').textContent()).toContain('END USER LICENSE AGREEMENT')
    await dialog.getByRole('tab', { name: 'Privacy' }).click()
    await expect.poll(() => dialog.locator('.legal-text').textContent()).toContain('WHAT IS NEVER SENT')
    await dialog.getByRole('tab', { name: 'Third-Party Notices' }).click()
    await expect.poll(() => dialog.locator('.legal-text').textContent()).toContain('THIRD-PARTY NOTICES')
    expect(await dialog.locator('.legal-text').textContent()).toContain('react-dom')
    await shot('m6-04-about')
    await dialog.getByRole('button', { name: 'Close' }).last().click()
  })
})
