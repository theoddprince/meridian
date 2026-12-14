import * as Sentry from '@sentry/electron/main'
import type { ErrorEvent } from '@sentry/electron/main'
import { scrub } from './scrub'

let active = false

/** Whether crash reporting started in this session (it starts only at launch). */
export const crashReportingActive = (): boolean => active

/**
 * Starts crash and error reporting if this build has a destination and the user opted in.
 * Reports carry the error, its stack and the app/OS versions. No breadcrumbs (they can hold SQL or
 * file names), no user or machine names, no connection details.
 */
export function startCrashReporting(dsn: string | undefined, optedIn: boolean, release: string): void {
  if (!dsn || !optedIn) return
  Sentry.init({
    dsn,
    release: `meridian-sql@${release}`,
    environment: process.env['NODE_ENV'] === 'development' ? 'development' : 'production',
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    beforeSend: (event: ErrorEvent) => {
      delete event.user
      delete event.server_name
      delete event.request
      delete event.breadcrumbs
      for (const ex of event.exception?.values ?? []) {
        if (ex.value) ex.value = scrub(ex.value)
        for (const frame of ex.stacktrace?.frames ?? []) {
          if (frame.filename) frame.filename = scrub(frame.filename)
          if (frame.abs_path) frame.abs_path = scrub(frame.abs_path)
          delete frame.vars
        }
      }
      if (event.message) event.message = scrub(event.message)
      return event
    }
  })
  active = true
}

/** Sends an error from the renderer or the DB worker (only when reporting is active). */
export function reportError(source: string, message: string, stack?: string): void {
  if (!active) return
  const err = new Error(scrub(message))
  err.name = `${source} error`
  if (stack) err.stack = scrub(stack)
  Sentry.captureException(err, { tags: { source } })
}
