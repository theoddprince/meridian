import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateStatus } from '@meridian/ipc-contract'
import { Updater, type UpdaterLike } from './updater'

function fake(): UpdaterLike & EventEmitter & { check: () => Promise<unknown>; installed: number } {
  const e = new EventEmitter() as UpdaterLike & EventEmitter & { check: () => Promise<unknown>; installed: number }
  e.autoDownload = false
  e.autoInstallOnAppQuit = false
  e.installed = 0
  e.check = async () => undefined
  e.checkForUpdates = () => e.check()
  e.quitAndInstall = () => void e.installed++
  return e
}

describe('updater', () => {
  it('is unsupported without an updater (development builds)', async () => {
    const u = new Updater(null, () => undefined)
    expect(u.get().state).toBe('unsupported')
    expect((await u.check()).state).toBe('unsupported')
  })

  it('reports checking, download progress and a ready update, then installs only when ready', async () => {
    const f = fake()
    const seen: UpdateStatus[] = []
    const u = new Updater(f, (s) => seen.push(s))
    expect(f.autoDownload).toBe(true)
    u.install()
    expect(f.installed).toBe(0)
    f.check = async () => {
      f.emit('checking-for-update')
      f.emit('update-available', { version: '1.2.0' })
      f.emit('download-progress', { percent: 41.6 })
    }
    await u.check()
    expect(u.get()).toEqual({ state: 'downloading', version: '1.2.0', percent: 42 })
    // A second check while downloading does nothing.
    f.check = vi.fn()
    await u.check()
    expect(f.check).not.toHaveBeenCalled()
    f.emit('update-downloaded', { version: '1.2.0' })
    f.emit('error', new Error('getaddrinfo ENOTFOUND github.com'))
    expect(u.get()).toEqual({ state: 'ready', version: '1.2.0' })
    u.install()
    expect(f.installed).toBe(1)
    expect(seen.map((s) => s.state)).toEqual(['checking', 'downloading', 'downloading', 'ready'])
  })

  it('turns network failures into a readable message', async () => {
    const f = fake()
    const u = new Updater(f, () => undefined)
    f.check = () => Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED\n<long response>'))
    expect(await u.check()).toEqual({
      state: 'error',
      message: 'Could not reach the update server. Check your internet connection.'
    })
  })

  it('an empty release feed means up to date', async () => {
    const f = fake()
    const u = new Updater(f, () => undefined)
    f.check = () => Promise.reject(new Error('No published versions on GitHub'))
    expect((await u.check()).state).toBe('none')
  })

  it('schedules background checks only when automatic updates are on', () => {
    vi.useFakeTimers()
    try {
      const f = fake()
      const spy = vi.fn(async () => undefined)
      f.check = spy
      const u = new Updater(f, () => undefined)
      u.schedule(false)
      vi.advanceTimersByTime(7 * 3600_000)
      expect(spy).not.toHaveBeenCalled()
      u.schedule(true)
      vi.advanceTimersByTime(15_000)
      expect(spy).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(6 * 3600_000)
      expect(spy).toHaveBeenCalledTimes(2)
      u.schedule(false)
      vi.advanceTimersByTime(24 * 3600_000)
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
