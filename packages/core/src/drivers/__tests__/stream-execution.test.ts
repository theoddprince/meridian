import { describe, expect, it } from 'vitest'
import { StreamExecution } from '../types'

/**
 * A source that delivers rows while it is not paused, the way a driver keeps streaming after an abort
 * is requested and before the server stops.
 */
function source(rows: number, start = false): { exec: StreamExecution; pauses: () => number } {
  let paused = false
  let pauses = 0
  let sent = 0
  let finished: () => void = () => undefined
  const done = new Promise<void>((r) => (finished = r))
  const pump = (): void => {
    while (!paused && sent < rows) exec.push({ type: 'row', row: [String(++sent)] })
    if (sent === rows) {
      exec.push({ type: 'end' })
      finished()
    }
  }
  const exec: StreamExecution = new StreamExecution({
    pause: () => {
      paused = true
      pauses++
    },
    resume: () => {
      paused = false
      setImmediate(pump)
    },
    // The abort only ends once the source has run to its end.
    abort: async () => {
      setImmediate(pump)
      await done
    }
  })
  exec.push({ type: 'columns', columns: [{ name: 'n', kind: 'number' }] })
  if (start) setImmediate(pump)
  return { exec, pauses: () => pauses }
}

describe('StreamExecution', () => {
  it('closes while rows are still arriving, without pausing the stream again', async () => {
    const { exec, pauses } = source(5000)
    const r = await exec.next()
    exec.push({ type: 'row', row: ['0'] })
    expect(await r!.fetch!(1)).toHaveLength(1)
    await exec.close()
    expect(pauses()).toBe(0)
    expect(exec.finished).toBe(true)
  })

  it('resumes a paused stream when it is closed', async () => {
    const { exec, pauses } = source(5000, true)
    await exec.next()
    await new Promise((r) => setImmediate(r))
    // The first burst filled the buffer and paused the source.
    expect(pauses()).toBe(1)
    await exec.close()
    expect(exec.finished).toBe(true)
  })
})
