import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { KeychainNeeded } from '../secrets'
import type { Connection } from '../ssh/command'
import { WORKER_PROTOCOL } from '../worker'
import { Unreachable } from './client'
import { SshTransport } from './sshTransport'

it.skipIf(process.platform === 'win32')('tries a machine it cannot reach again for three hours, then gives up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ssh-transport-'))
  // A port nothing listens on, so ssh's connection is refused at once.
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  let now = 0
  const transport = new SshTransport(
    { kind: 'ssh', host: '127.0.0.1', port, user: 'root', dataDir: '/data', node: '/data/node', worker: '/data/worker' },
    {
      connection: async () => ({
        target: { host: '127.0.0.1', port, user: 'root', alias: 'm-test000000', knownHosts: join(dir, 'known_hosts') },
        agent: join(dir, 'agent'),
        askpass: { helper: join(dir, 'askpass'), grant: () => ({ env: {}, revoke: () => undefined }) },
        ask: async () => null,
      }),
      workerArgs: [],
      gateway: { haltAllowed: false },
      now: () => now,
    },
  )
  try {
    const first = await transport.connect().catch((error: unknown) => error)
    now = 3 * 60 * 60 * 1000 - 1
    const within = await transport.connect().catch((error: unknown) => error)
    now = 3 * 60 * 60 * 1000
    const after = await transport.connect().catch((error: unknown) => error)

    expect([first, within].map((error) => error instanceof Unreachable)).toEqual([true, true])
    expect(after).not.toBeInstanceOf(Unreachable)
    expect(after).toMatchObject({ message: expect.stringContaining('三小时内一直连不上远程机器') })
  } finally {
    await transport.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each<[string, number | null, string]>([
  ['speaks another protocol', WORKER_PROTOCOL - 1, '服务器由 PiCreation 服务器管理，请先更新服务器'],
  ['is not running', null, '服务器的 worker 没有在运行'],
])('never starts, uploads to or replaces a worker a server’s gateway runs that %s', async (_, protocol, said) => {
  const scripts: string[] = []
  const uploads: string[] = []
  const worker = protocol === null ? '' : JSON.stringify({ port: 4242, token: 't', protocol, version: '0.9.0', pid: 7 })
  const transport = new SshTransport(
    { kind: 'ssh', host: 'gpu.example', port: 22, user: 'root', dataDir: '/data', node: '/data/node', worker: '/data/worker' },
    {
      connection: async () => ({}) as Connection,
      workerArgs: [],
      gateway: { haltAllowed: false },
      bundle: async () => ({ file: '/bundle.tar', sha256: 'b'.repeat(64), size: 1 }),
      remote: () => ({
        sh: async (script) => {
          scripts.push(script)
          return script.includes('gateway.json') ? `gateway\n${worker}\n/opt/picreation-server` : ''
        },
        upload: async (from) => void uploads.push(from),
      }),
    },
  )

  await expect(transport.connect()).rejects.toThrow(said)
  expect(await transport.updates?.stale()).toBe(false)
  await expect(transport.updates?.upload()).rejects.toThrow('服务器由 PiCreation 服务器管理，请先更新服务器')
  await expect(transport.updates?.replace()).rejects.toThrow('服务器由 PiCreation 服务器管理，请先更新服务器')
  expect(scripts).toHaveLength(1)
  expect(uploads).toEqual([])
})

it('starts the server again on the worker’s folder, never a worker, on a machine opened to several people where none runs', async () => {
  const ran: string[][] = []
  let started = false
  const older = JSON.stringify({ port: 4242, token: 't', protocol: WORKER_PROTOCOL - 1, version: '0.9.0', pid: 7 })
  const transport = new SshTransport(
    {
      kind: 'ssh',
      host: 'gpu.example',
      port: 22,
      user: 'root',
      dataDir: '/data',
      node: '/data/node',
      worker: '/data/worker',
      server: { install: '/data/server', root: '/data/server-root', port: 47610, tls: { mode: 'ssh' }, name: 'gpu' },
    },
    {
      connection: async () => ({}) as Connection,
      workerArgs: [],
      gateway: { haltAllowed: false },
      remote: () => ({
        sh: async (_script, args = []) => {
          ran.push([...args])
          if (args.includes('serve')) started = true
          // The worker the server starts speaks another protocol, so the connect ends there, before any tunnel.
          return started ? `gateway\n${older}\n/data/server/app/kernel` : 'gateway\n'
        },
        upload: () => Promise.reject(new Error('nothing is uploaded')),
      }),
    },
  )

  await expect(transport.connect()).rejects.toThrow('服务器由 PiCreation 服务器管理，请先更新服务器')
  expect(ran.map((args) => args.slice(0, 2))).toEqual([
    ['/data/server-root/worker'],
    ['/data/server-root', '/data/worker-data'],
    ['/data/server-root/worker'],
  ])
  expect(ran[1]).toEqual(expect.arrayContaining(['/data/server/run.sh', 'serve', '--root', '/data/server-root']))
})

it('fails for good, saying why, when the app’s key is locked in a keychain this start has not got', async () => {
  const transport = new SshTransport(
    { kind: 'ssh', host: '127.0.0.1', port: 22, user: 'root', dataDir: '/data', node: '/data/node', worker: '/data/worker' },
    { connection: () => Promise.reject(new KeychainNeeded()), workerArgs: [], gateway: { haltAllowed: false } },
  )

  const failed = await transport.connect().catch((error: unknown) => error)

  expect(failed).not.toBeInstanceOf(Unreachable)
  expect(failed).toMatchObject({ message: new KeychainNeeded().message })
})
