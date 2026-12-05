// The module against a real OpenSSH server: an unprivileged sshd on 127.0.0.1 that knows only the key the kernel's agent
// holds. Linux only, where CI and the remote machines are; skipped where sshd is not installed.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startAgent, type Agent } from './agent'
import { startAskpass, type Askpass } from './askpass'
import { probe, start, status, stop, sshRemote } from './bootstrap'
import { forward, run, ssh, SshError, type Connection } from './command'
import { privateFolder, type PrivateFolder } from './folder'
import { parseKnownHosts, pinHostKeys, repinHostKeys, scanHostKeys } from './hostKeys'
import { authorizedKey, makeKey } from './keys'

const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((path) => existsSync(path))

/** What `at` sends before it closes, or the error connecting there. */
const read = (at: { host: string; port: number } | { path: string }) =>
  new Promise<string>((resolve, reject) => {
    let got = ''
    connect(at)
      .on('data', (chunk) => (got += chunk.toString()))
      .on('end', () => resolve(got))
      .on('error', reject)
  })

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

/** Starts sshd and waits for it to say it listens, which it prints once its socket is open. */
async function startSshd(config: string): Promise<ChildProcess> {
  const child = spawn(sshd ?? 'sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  await new Promise<void>((resolve, reject) => {
    child.stderr?.on('data', (chunk: Buffer) => {
      log += chunk.toString()
      if (log.includes('Server listening on 127.0.0.1')) resolve()
    })
    child.once('exit', (code) => reject(new Error(`sshd exited with ${code}: ${log}`)))
  })
  return child
}

describe.skipIf(process.platform !== 'linux' || !sshd)('ssh against a real sshd (Linux only; skipped without sshd)', () => {
  let dir: string
  let server: ChildProcess | undefined
  let folder: PrivateFolder
  let agent: Agent
  let askpass: Askpass
  let connection: Connection
  const ask = vi.fn(async () => null)

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sshd-'))
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'host_key')])
    const key = makeKey('PiCreation')
    await writeFile(join(dir, 'authorized_keys'), `${authorizedKey(key)}\n`)
    const port = await freePort()
    const config = join(dir, 'sshd_config')
    await writeFile(
      config,
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${join(dir, 'host_key')}`,
        `PidFile ${join(dir, 'sshd.pid')}`,
        `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
        // The temp folder is the test's, not a home folder sshd would check the rights of.
        'StrictModes no',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        // scp speaks SFTP since OpenSSH 9.0, as servers in their stock config offer it.
        'Subsystem sftp internal-sftp',
      ].join('\n'),
    )
    server = await startSshd(config)
    folder = await privateFolder()
    agent = await startAgent(folder.endpoint('agent'), [key])
    askpass = await startAskpass(folder, dir)
    const target = { host: '127.0.0.1', port, user: userInfo().username, alias: 'm-test000000', knownHosts: join(dir, 'known_hosts') }
    await pinHostKeys(target.knownHosts, target.alias, await scanHostKeys(target.host, target.port))
    connection = { target, agent: agent.endpoint, askpass, ask }
  })

  afterAll(async () => {
    await askpass?.close()
    await agent?.close()
    await folder?.remove()
    if (server && server.exitCode === null) {
      const exited = new Promise((resolve) => server?.once('exit', resolve))
      server.kill()
      await exited
    }
    await rm(dir, { recursive: true, force: true })
  })

  it('pins the key keyscan reads, which is the server’s own', async () => {
    const [pinned] = parseKnownHosts(await readFile(connection.target.knownHosts, 'utf8'))
    const [own] = parseKnownHosts(`server ${await readFile(join(dir, 'host_key.pub'), 'utf8')}`)

    expect(pinned?.fingerprint).toBe(own?.fingerprint)
  })

  it('logs in with the agent’s key, never asking the person', async () => {
    expect(await ssh(connection, ['echo', "it's me"])).toBe("it's me\n")
    expect(ask).not.toHaveBeenCalled()
  })

  it('probes the machine', async () => {
    const found = await probe(sshRemote(connection), { paths: [dir] })

    expect(found).toMatchObject({ arch: (await run('uname', ['-m'])).stdout.trim(), paths: [{ path: dir, exists: true }] })
  })

  it('uploads a file with scp', async () => {
    const from = join(dir, 'bundle.tar')
    await writeFile(from, 'bundle')

    await sshRemote(connection).upload(from, join(dir, 'uploaded with a space.tar'))

    expect(await readFile(join(dir, 'uploaded with a space.tar'), 'utf8')).toBe('bundle')
  })

  it('starts a command that runs on after its ssh session has closed', async () => {
    const remote = sshRemote(connection)
    const data = join(dir, 'worker data')
    const command = `printf '{"port":4242,"token":"t","protocol":1,"version":"0.1.0","pid":%s}' $$ > "$2/worker.json"; trap 'kill $! 2>/dev/null; exit' TERM; sleep 300 & wait`
    try {
      const started = await start(remote, data, ['sh', '-c', command, 'worker', '--data', data])

      // A command that is no bundle's `dist/cli.js` runs no bundle.
      expect(await status(remote, data)).toEqual({ gateway: false, worker: { ...started, bundle: null } })
    } finally {
      await stop(remote, data)
    }
  })

  it('forwards from 127.0.0.1 alone, not from the other addresses of this computer', async () => {
    const gateway = createServer((socket) => socket.end('gateway'))
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
    const local = await freePort()
    const tunnel = forward(connection, local, (gateway.address() as { port: number }).port)
    try {
      await vi.waitFor(async () => expect(await read({ host: '127.0.0.1', port: local })).toBe('gateway'), { timeout: 15_000 })

      // Linux routes all of 127.0.0.0/8 to this computer, so a listener on every address would answer here too.
      await expect(read({ host: '127.0.0.2', port: local })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    } finally {
      tunnel.kill()
      await tunnel.exited
      await new Promise((resolve) => gateway.close(resolve))
    }
  })

  it('forwards from a Unix socket, as a tunnel to a server listens where only the kernel reaches', async () => {
    const gateway = createServer((socket) => socket.end('gateway'))
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
    const path = join(dir, 'tunnel.sock')
    const tunnel = forward(connection, path, (gateway.address() as { port: number }).port)
    try {
      await vi.waitFor(async () => expect(await read({ path })).toBe('gateway'), { timeout: 15_000 })
    } finally {
      tunnel.kill()
      await tunnel.exited
      await new Promise((resolve) => gateway.close(resolve))
    }
  })

  it('refuses a host whose key differs from the pinned one as a host key failure', async () => {
    const other = join(dir, 'other_key')
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', other])
    const knownHosts = join(dir, 'known_hosts_changed')
    await repinHostKeys(knownHosts, connection.target.alias, parseKnownHosts(`server ${await readFile(`${other}.pub`, 'utf8')}`))

    const refused = await ssh({ ...connection, target: { ...connection.target, knownHosts } }, ['true']).catch((error: unknown) => error)

    expect(refused).toBeInstanceOf(SshError)
    expect(refused).toMatchObject({ kind: 'hostKey' })
  })
})
