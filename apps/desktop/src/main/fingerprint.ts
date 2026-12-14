import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'

/** Operating-system id of this computer: survives reinstalling the app, changes with the OS install. */
function machineId(): string {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000
      })
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(out)
      if (m) return m[1]!
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 })
      const m = /"IOPlatformUUID" = "([^"]+)"/.exec(out)
      if (m) return m[1]!
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const id = readFileSync(f, 'utf8').trim()
          if (id) return id
        } catch {
          // Try the next location.
        }
      }
    }
  } catch {
    // Fall through to the host name.
  }
  return `host:${hostname()}`
}

/**
 * Anonymous, stable identifier of this computer for license activation. The raw OS id never leaves
 * the computer: only a keyed hash of it does, which cannot be linked to other software's ids.
 */
export function machineFingerprint(): string {
  return createHmac('sha256', 'meridian-sql/license/v1').update(machineId()).digest('hex')
}
