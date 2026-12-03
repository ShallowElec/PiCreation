import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { KeychainNeeded } from '../secrets'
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

it('fails for good, saying why, when the app’s key is locked in a keychain this start has not got', async () => {
  const transport = new SshTransport(
    { kind: 'ssh', host: '127.0.0.1', port: 22, user: 'root', dataDir: '/data', node: '/data/node', worker: '/data/worker' },
    { connection: () => Promise.reject(new KeychainNeeded()), workerArgs: [] },
  )

  const failed = await transport.connect().catch((error: unknown) => error)

  expect(failed).not.toBeInstanceOf(Unreachable)
  expect(failed).toMatchObject({ message: new KeychainNeeded().message })
})
