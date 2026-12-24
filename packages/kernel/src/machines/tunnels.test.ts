import { connect, createServer, type Server } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import type { SshServer } from '../shared/calls/machines'
import type { Connection } from '../ssh/command'
import { freePort } from './sshTransport'
import { ServerTunnels, type TunnelsDeps } from './tunnels'

const server: SshServer = { alias: 'm-abcdefghij', host: 'gpu.example', port: 22, user: 'root', remote: 8443 }
const HOST_KEY = 'Host key verification failed.\n'

/**
 * Stands in for ssh: the nth forward listens where it is told, as ssh does once logged in, and answers each connection
 * with `gateway <n>`, until `drop` ends it. One given an exit in `failing` exits with it at once instead.
 */
function fakeSsh() {
  const started: { drop(code: number, stderr: string): void }[] = []
  const failing: { code: number; stderr: string }[] = []
  const forward = vi.fn((_connection: Connection, via: number | string) => {
    const fails = failing.shift()
    if (fails) return { exited: Promise.resolve(fails), kill: () => undefined }
    const n = started.length + 1
    const listener = answering(`gateway ${n}`)
    let end = (_exit: { code: number; stderr: string }) => undefined as void
    const exited = new Promise<{ code: number; stderr: string }>((resolve) => (end = resolve))
    const drop = (code: number, stderr: string) => listener.close(() => end({ code, stderr }))
    listener.listen(via as number, '127.0.0.1')
    started.push({ drop })
    return { exited, kill: () => void drop(143, '') }
  })
  return { forward, started, failing }
}

/** Answers each connection with `text`; one the other side drops at once, as `accepts` does, is left. */
const answering = (text: string) => createServer((socket) => socket.on('error', () => socket.destroy()).end(text))

/** What the tunnel's port of this computer answers. */
const read = (port: number) =>
  new Promise<string>((resolve, reject) => {
    let got = ''
    connect(port, '127.0.0.1')
      .on('data', (chunk) => (got += chunk.toString()))
      .on('end', () => resolve(got))
      .on('error', reject)
  })

const closing: (ServerTunnels | Server)[] = []
afterEach(async () => {
  for (const open of closing.splice(0)) await (open instanceof ServerTunnels ? open.closeAll() : new Promise((done) => open.close(done)))
})

function tunnels(forward: NonNullable<TunnelsDeps['forward']>, retryMs: TunnelsDeps['retryMs'] = () => 0) {
  const made = new ServerTunnels({ connection: async () => ({}) as Connection, via: freePort, retryMs, log: () => undefined, forward })
  closing.push(made)
  return made
}

it('serves a dropped tunnel again on the same port, through the next ssh', async () => {
  const ssh = fakeSsh()
  const local = await tunnels(ssh.forward).open(server)
  expect(await read(local)).toBe('gateway 1')

  ssh.started[0]?.drop(255, 'client_loop: send disconnect: Broken pipe')

  await vi.waitFor(async () => expect(await read(local)).toBe('gateway 2'))
})

it('keeps its port while it is down, so no other program can listen there for the page’s requests', async () => {
  const ssh = fakeSsh()
  const retryMs = vi.fn((_attempt: number) => 60_000)
  const local = await tunnels(ssh.forward, retryMs).open(server)
  ssh.started[0]?.drop(255, 'client_loop: send disconnect: Broken pipe')
  await vi.waitFor(() => expect(retryMs).toHaveBeenCalled())

  const squatter = answering('squatter')
  const listening = new Promise((resolve, reject) =>
    squatter.once('error', reject).listen(local, '127.0.0.1', () => resolve(closing.push(squatter))),
  )

  await expect(listening).rejects.toMatchObject({ code: 'EADDRINUSE' })
})

it('waits longer before each try to open again a tunnel that keeps dropping as soon as it is up', async () => {
  const ssh = fakeSsh()
  const retryMs = vi.fn((_attempt: number) => 0)
  await tunnels(ssh.forward, retryMs).open(server)

  for (let n = 1; n <= 3; n++) {
    await vi.waitFor(() => expect(ssh.started).toHaveLength(n))
    ssh.started[n - 1]?.drop(255, 'Connection closed by remote host')
  }

  await vi.waitFor(() => expect(retryMs.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 3]))
})

it.each([
  ['whose host key changed', HOST_KEY, 'conflict', /^服务器的主机密钥和添加时核对的不同.*重新添加$/],
  ['that takes the key no more', 'root@203.0.113.7: Permission denied (publickey).\n', 'refused', /^服务器不再接受这台电脑的密钥$/],
  ['that is off', 'ssh: connect to host 203.0.113.7 port 22: No route to host\n', 'unavailable', /^连不上服务器：网络不通，请检查网络$/],
])('refuses the tunnel to a server %s in words, with what ssh said behind them', async (_, stderr, code, message) => {
  const ssh = fakeSsh()
  ssh.failing.push({ code: 255, stderr })

  await expect(tunnels(ssh.forward).open(server)).rejects.toMatchObject({
    code,
    message: expect.stringMatching(message) as unknown,
    cause: { message: stderr.trim() },
  })
})

it('tells why a tunnel that was up closed for good once the host key changed on a try to open it again', async () => {
  const ssh = fakeSsh()
  const made = tunnels(ssh.forward)
  await made.open(server)
  ssh.failing.push({ code: 255, stderr: HOST_KEY })

  ssh.started[0]?.drop(255, 'client_loop: send disconnect: Broken pipe')

  await vi.waitFor(() =>
    expect(() => made.check(server.alias)).toThrow(
      expect.objectContaining({ code: 'conflict', message: expect.stringContaining('主机密钥') }),
    ),
  )
})
