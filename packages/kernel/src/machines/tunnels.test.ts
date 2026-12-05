import { createServer } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import type { SshServer } from '../shared/calls/machines'
import type { Connection } from '../ssh/command'
import { ServerTunnels, type TunnelsDeps } from './tunnels'

const server: SshServer = { alias: 'm-abcdefghij', host: 'gpu.example', port: 22, user: 'root', remote: 8443 }

/** Stands in for ssh: each forward listens on its local port as ssh does once logged in, until `drop` ends it. */
function fakeSsh() {
  const started: { local: number; drop(code: number, stderr: string): void }[] = []
  const forward = vi.fn((_connection: Connection, local: number) => {
    const listener = createServer((socket) => socket.end())
    let end = (_exit: { code: number; stderr: string }) => undefined as void
    const exited = new Promise<{ code: number; stderr: string }>((resolve) => (end = resolve))
    const drop = (code: number, stderr: string) => listener.close(() => end({ code, stderr }))
    listener.listen(local, '127.0.0.1')
    started.push({ local, drop })
    return { exited, kill: () => void drop(143, '') }
  })
  return { forward, started }
}

const opened: ServerTunnels[] = []
afterEach(async () => {
  for (const tunnels of opened.splice(0)) await tunnels.closeAll()
})

function tunnels(forward: NonNullable<TunnelsDeps['forward']>) {
  const made = new ServerTunnels({ connection: async () => ({}) as Connection, retryMs: () => 0, log: () => undefined, forward })
  opened.push(made)
  return made
}

it('opens a dropped tunnel again on the same port', async () => {
  const ssh = fakeSsh()
  const made = tunnels(ssh.forward)
  const local = await made.open(server)

  ssh.started[0]?.drop(255, 'client_loop: send disconnect: Broken pipe')
  await vi.waitFor(() => expect(ssh.started).toHaveLength(2))

  expect(ssh.started[1]?.local).toBe(local)
})

it('refuses the tunnel to a server whose host key changed', async () => {
  const forward = vi.fn(() => ({
    exited: Promise.resolve({ code: 255, stderr: 'Host key verification failed.\n' }),
    kill: () => undefined,
  }))

  await expect(tunnels(forward).open(server)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('主机密钥') })
})
