import { app } from 'electron'
import type { LicenseConfig } from './licensing'

const TRIAL_DAYS = 14
const GRACE_DAYS = 14

/**
 * Licensing account, from the build. Unpackaged (development and test) runs may point it elsewhere
 * with MERIDIAN_LICENSE_* variables; a packaged app only ever uses what it was built with.
 */
export function licenseConfig(): LicenseConfig | null {
  const env = !app.isPackaged ? process.env : {}
  const account = env['MERIDIAN_LICENSE_ACCOUNT'] ?? import.meta.env.MAIN_VITE_KEYGEN_ACCOUNT
  const publicKey = env['MERIDIAN_LICENSE_PUBLIC_KEY'] ?? import.meta.env.MAIN_VITE_KEYGEN_PUBLIC_KEY
  if (!account || !publicKey) return null
  return {
    account,
    publicKey,
    trialDays: TRIAL_DAYS,
    graceDays: GRACE_DAYS,
    apiBase: env['MERIDIAN_LICENSE_API']
  }
}

/** Crash-report destination, from the build; unpackaged runs may set MERIDIAN_SENTRY_DSN (tests). */
export function sentryDsn(): string | undefined {
  const dev = !app.isPackaged ? process.env['MERIDIAN_SENTRY_DSN'] : undefined
  return dev || import.meta.env.MAIN_VITE_SENTRY_DSN || undefined
}
