import { readFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { Client, type ConnectConfig } from 'ssh2'
import type { ConnectionSecrets, SshOptions } from '../index'

export interface Tunnel {
  host: string
  port: number
  close(): void
}

/**
 * Opens an SSH connection and a local TCP listener on 127.0.0.1 (random port) that
 * forwards each accepted socket to targetHost:targetPort on the remote side.
 */
export async function openTunnel(
  ssh: SshOptions,
  secrets: ConnectionSecrets,
  targetHost: string,
  targetPort: number
): Promise<Tunnel> {
  const client = new Client()
  const cfg: ConnectConfig = {
    host: ssh.host,
    port: ssh.port || 22,
    username: ssh.user,
    readyTimeout: 15_000,
    keepaliveInterval: 30_000
  }
  if (ssh.auth === 'password') cfg.password = secrets.sshPassword
  else if (ssh.auth === 'key') {
    if (!ssh.privateKeyFile) throw new Error('SSH private key file is not set')
    cfg.privateKey = readFileSync(ssh.privateKeyFile)
    if (secrets.sshPassphrase) cfg.passphrase = secrets.sshPassphrase
  } else {
    cfg.agent = process.platform === 'win32' ? 'pageant' : process.env['SSH_AUTH_SOCK']
  }

  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve).once('error', reject).connect(cfg)
  })

  const server = createServer((sock) => {
    client.forwardOut('127.0.0.1', sock.remotePort ?? 0, targetHost, targetPort, (err, stream) => {
      if (err) {
        sock.destroy(err)
        return
      }
      sock.pipe(stream).pipe(sock)
      stream.on('error', () => sock.destroy())
      sock.on('error', () => stream.destroy())
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve)
    })
  } catch (e) {
    client.end()
    throw e
  }

  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    close() {
      server.close()
      client.end()
    }
  }
}
