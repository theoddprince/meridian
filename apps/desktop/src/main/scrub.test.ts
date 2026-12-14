import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { scrub } from './scrub'

describe('crash report scrubbing', () => {
  it('hides the home folder and secrets', () => {
    expect(scrub(`ENOENT: ${join(homedir(), 'work', 'q.sql')}`)).toBe(`ENOENT: ${join('~', 'work', 'q.sql')}`)
    expect(scrub('Server=db;User Id=sa;Password=Hunter2;')).toBe('Server=db;User Id=sa;Password=<redacted>;')
    expect(scrub(`token: "abc def" key='x'`)).toBe('token: <redacted> key=<redacted>')
  })
})
