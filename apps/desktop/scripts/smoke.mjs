// Launches the built app in smoke-test mode (see src/main/smoke.ts) on any OS.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const electron = createRequire(import.meta.url)('electron')
const out = resolve(process.argv[2] ?? 'smoke.png')
const child = spawn(electron, ['.'], { stdio: 'inherit', env: { ...process.env, MERIDIAN_SMOKE: out } })
child.on('exit', (code) => process.exit(code ?? 1))
