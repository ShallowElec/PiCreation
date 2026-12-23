import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MachineServeStep, ServerTls, SshTransportConfig } from '../shared/calls/machines'
import { start, status, type Remote } from '../ssh/bootstrap'
import { run, SshError, type Connection } from '../ssh/command'
import { alive, fakeMachine } from '../ssh/testMachine'
import { Unreachable } from './client'
import type { MachineRecord } from './machine'
import { MachineServing } from './serving'
import { gatewayFile, SshTransport, workerArgv, workerData } from './sshTransport'

/**
 * A stand-in for the kernel as a worker, run as `node <cli.js> --worker --data <folder> …`: writes its worker.json in
 * the folder, then runs until TERM.
 */
const FAKE_NODE = `#!/bin/sh
while [ $# -gt 0 ]; do case $1 in --data) data=$2; shift ;; esac; shift; done
printf '{"port":4242,"token":"t","protocol":3,"version":"0.1.0","pid":%s}' $$ > "$data/worker.json"
trap 'kill $! 2>/dev/null; exit' TERM
sleep 300 & wait
`

/**
 * A stand-in for the server's run.sh, `run.sh serve --root <root> …`: writes the owner's invite and starts the worker on
 * `<root>/worker` as the gateway does, then runs until TERM.
 */
const FAKE_RUN = `#!/bin/sh
root=$3
printf 'PiCreation 服务器所有者的邀请：\\n  链接    https://127.0.0.1:47610/i/${'a'.repeat(32)}\\n  验证码  123456\\n  桌面应用指纹  ${'ABCD-'.repeat(7)}ABCD\\n' > "$root/owner-invite.txt"
"\${0%/*}/node" cli.js --worker --data "$root/worker" &
trap 'kill $! 2>/dev/null; exit' TERM
wait
`

let root: string
let data: string
let remote: Awaited<ReturnType<typeof fakeMachine>>
let config: SshTransportConfig
let tarball: { file: string; sha256: string }
let steps: MachineServeStep[]

/** Makes the server's release tarball, with `runSh` as its run.sh and a picreation-server that logs how it was run. */
async function release(runSh: string): Promise<void> {
  const top = join(root, 'release', 'picreation-server-0.1.0-linux-x64')
  await mkdir(join(top, 'bin'), { recursive: true })
  await writeFile(join(top, 'run.sh'), runSh, { mode: 0o755 })
  await writeFile(join(top, 'node'), FAKE_NODE, { mode: 0o755 })
  await writeFile(join(top, 'bin', 'picreation-server'), `#!/bin/sh\necho "$*" > "${join(root, 'server-ran')}"\necho 已更新\n`, {
    mode: 0o755,
  })
  const file = join(root, 'server.tar.gz')
  await run('tar', ['-czf', file, '-C', join(root, 'release'), 'picreation-server-0.1.0-linux-x64'])
  tarball = {
    file,
    sha256: createHash('sha256')
      .update(await readFile(file))
      .digest('hex'),
  }
}

/** Machine `config`, billed with `billing`, as the kernel keeps it; `rework` changes its transport as a machine does. */
function machineOf(billing: Partial<MachineRecord>) {
  const machine = {
    record: { id: 'm-test000000', name: '我的显卡', transport: config, billed: false, ...billing } as MachineRecord,
    rework: async (change: () => Promise<MachineRecord['transport']>) => {
      machine.record = { ...machine.record, transport: await change() }
    },
  }
  return machine
}

function serving(machine: ReturnType<typeof machineOf>, through: Remote = remote) {
  return new MachineServing({
    machines: { machine: () => machine },
    ssh: { home: { connection: async () => ({}) as Connection }, workerArgs: [] },
    release: async () => ({ urls: [`file://${tarball.file}`], sha256: tarball.sha256 }),
    progress: (step) => steps.push(step),
    remote: () => through,
  })
}

/**
 * The machine, whose SSH session drops once the server's start has started it, before the script that waited for it
 * could answer; the scripts after reach the machine again only if `back`. Keeps the server's pid in `started`.
 */
function dropsWhileStarting(back: boolean): Remote & { started?: number } {
  let dropped = false
  const machine: Remote & { started?: number } = {
    upload: (from, to, sent) => remote.upload(from, to, sent),
    sh: async (script, args = []) => {
      if (dropped && !back) throw new Error('ssh: connect to host gpu.example port 10309: Connection refused')
      const said = await remote.sh(script, args)
      if (!args.includes('serve')) return said
      dropped = true
      machine.started = Number(await readFile(join(serverRoot(), 'serve.pid'), 'utf8'))
      throw new Error('Connection to gpu.example closed by remote host.')
    },
  }
  return machine
}

/** The machine, whose SSH session drops before the server's start runs: that script and every one after fail. */
function dropsBeforeStarting(): Remote {
  let dropped = false
  return {
    upload: (from, to, sent) => remote.upload(from, to, sent),
    sh: async (script, args = []) => {
      dropped ||= args.includes('serve')
      if (dropped) throw new Error('ssh: connect to host gpu.example port 10309: Connection refused')
      return remote.sh(script, args)
    },
  }
}

/** Connects to machine `machine` as the kernel does after it was opened, the scripts run `through`. */
function reconnect(machine: ReturnType<typeof machineOf>, through: Remote = remote): Promise<unknown> {
  const transport = new SshTransport(machine.record.transport as SshTransportConfig, {
    connection: async () => ({}) as Connection,
    workerArgs: [],
    gateway: gatewayFile(machine.record),
    remote: () => through,
  })
  return transport.connect()
}

const billed = { billed: true, rate: { amount: 2, currency: 'CNY' }, cap: { amount: 50, currency: 'CNY' }, idleShutdown: true } as const
const gatewayJson = async () => JSON.parse(await readFile(join(data, 'worker-data', 'gateway.json'), 'utf8')) as unknown

const serverRoot = () => join(data, 'server-root')

/** Kills what a test started on the machine, with each process group, as the scripts start them in groups of their own. */
async function killStarted(): Promise<void> {
  for (const file of [join(serverRoot(), 'serve.pid'), join(data, 'worker-data', 'worker.json')]) {
    const text = await readFile(file, 'utf8').catch(() => '')
    const pid = Number(/"pid":(\d+)/.exec(text)?.[1] ?? text.trim())
    if (pid > 0) await run('kill', ['-KILL', '--', `-${pid}`])
  }
}

describe.skipIf(process.platform !== 'linux')('opening a machine to several people (Linux only, as the scripts read /proc)', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'serving-'))
    data = join(root, 'data')
    remote = await fakeMachine(root, ['curl'])
    steps = []
    const node = join(root, 'node')
    await writeFile(node, FAKE_NODE, { mode: 0o755 })
    config = { kind: 'ssh', host: 'gpu.example', port: 10309, user: 'root', dataDir: data, node, worker: join(data, 'worker', 'w') }
    await start(remote, workerData(config), workerArgv(config, []))
    await writeFile(join(data, 'worker-data', 'clients.json'), '{"clients":["kept"]}')
  })
  afterEach(async () => {
    await killStarted()
    await rm(root, { recursive: true, force: true })
  })

  it.each<[string, Partial<MachineRecord>, object]>([
    [
      'billed',
      { billed: true, rate: { amount: 2, currency: 'CNY' }, cap: { amount: 50, currency: 'CNY' }, idleShutdown: true, idleMinutes: 20 },
      { haltAllowed: true, rate: { amount: 2, currency: 'CNY' }, cap: { amount: 50, currency: 'CNY' }, idleMinutes: 20 },
    ],
    [
      'billed with idle shutdown off',
      { billed: true, rate: { amount: 2, currency: 'CNY' }, idleMinutes: 20 },
      { haltAllowed: true, rate: { amount: 2, currency: 'CNY' }, idleShutdown: false },
    ],
    ['not billed', { idleMinutes: 20 }, { haltAllowed: false }],
  ])('lets the gateway of a machine %s shut it down only as its billing says', async (_, billing, settings) => {
    await release(FAKE_RUN)

    await serving(machineOf(billing)).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })

    expect(JSON.parse(await readFile(join(data, 'worker-data', 'gateway.json'), 'utf8'))).toEqual(settings)
  })

  it('runs the worker under the gateway on the folder it had, its clients kept', async () => {
    await release(FAKE_RUN)
    const machine = machineOf({})

    await serving(machine).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })

    const server = join(serverRoot(), 'worker')
    expect(await realpath(server)).toBe(await realpath(join(data, 'worker-data')))
    expect(await readFile(join(server, 'clients.json'), 'utf8')).toBe('{"clients":["kept"]}')
    expect(await status(remote, server)).toMatchObject({ gateway: true, worker: { token: 't' } })
    expect((await status(remote, join(data, 'worker-data'))).worker).toBeNull()
    expect(workerData(machine.record.transport as SshTransportConfig)).toBe(server)
  })

  it.each<[ServerTls, object]>([
    [
      { mode: 'self-signed' },
      {
        invite: expect.stringContaining(`https://gpu.example:47610/i/${'a'.repeat(32)}`),
        address: 'https://gpu.example:47610',
        fingerprint: `${'ABCD-'.repeat(7)}ABCD`,
      },
    ],
    [{ mode: 'ssh' }, { ssh: { alias: 'm-test000000', host: 'gpu.example', port: 10309, user: 'root' } }],
  ])('answers the owner’s invite where this computer reaches a server reached as %j', async (tls, answer) => {
    await release(FAKE_RUN)

    expect(await serving(machineOf({})).open('m-test000000', { port: 47610, tls })).toMatchObject(answer)
  })

  it('answers the owner’s invite again until it was used', async () => {
    await release(FAKE_RUN)
    const opening = serving(machineOf({}))
    const first = await opening.open('m-test000000', { port: 47610, tls: { mode: 'self-signed' } })

    expect(await opening.ownerInvite('m-test000000')).toEqual(first)
    await rm(join(serverRoot(), 'owner-invite.txt'))
    await expect(opening.ownerInvite('m-test000000')).rejects.toThrow('已经用过了')
  })

  it('leaves the worker running as before when the server does not start', async () => {
    await release('#!/bin/sh\necho "openssl: not found" >&2\nexit 1\n')
    const machine = machineOf({ billed: true, rate: { amount: 2, currency: 'CNY' } })

    await expect(serving(machine).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })).rejects.toThrow(/openssl: not found/)

    expect(await status(remote, join(data, 'worker-data'))).toMatchObject({ gateway: false, worker: { token: 't' } })
    await expect(stat(join(serverRoot(), 'worker'))).rejects.toThrow()
    expect(machine.record.transport).toEqual(config)
    expect(steps.at(-1)).toMatchObject({ step: 'start', state: 'failed' })
  })

  it('tells and logs why a step failed, with the machine’s own words', async () => {
    const said = "mkdir: cannot create directory '/data': Permission denied"
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const refuses: Remote = { upload: remote.upload.bind(remote), sh: () => Promise.reject(new SshError('other', 1, said)) }

    await expect(serving(machineOf({}), refuses).open('m-test000000', { port: 47610, tls: { mode: 'self-signed' } })).rejects.toThrow(
      '没有权限写入这台机器上的「/data」',
    )

    expect(steps.at(-1)).toEqual({
      machine: 'm-test000000',
      step: 'bundle',
      state: 'failed',
      error: '没有权限写入这台机器上的「/data」',
      detail: said,
    })
    expect(warned.mock.calls).toEqual([[expect.stringContaining(said)]])
    warned.mockRestore()
  })

  it('stops a server whose start lost its session before the worker runs again as before', async () => {
    await release(FAKE_RUN)
    const machine = machineOf({ billed: true, rate: { amount: 2, currency: 'CNY' } })
    const dropping = dropsWhileStarting(true)

    await expect(serving(machine, dropping).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })).rejects.toThrow(/closed/)

    expect(await status(remote, join(data, 'worker-data'))).toMatchObject({ gateway: false, worker: { token: 't' } })
    // The stop waited until it ran no more; a zombie left for its parent to reap is not the kernel's to wait for.
    expect(alive(dropping.started!)).toBe(false)
    await expect(stat(join(serverRoot(), 'worker'))).rejects.toThrow()
    expect(machine.record.transport).toEqual(config)
  })

  it('takes a server whose start lost its session to run when the machine cannot be reached to stop it', async () => {
    await release(FAKE_RUN)
    const machine = machineOf({})

    await expect(serving(machine, dropsWhileStarting(false)).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })).rejects.toThrow(
      /closed/,
    )

    expect(machine.record.transport).toMatchObject({ server: { root: serverRoot() } })
    expect(await status(remote, join(serverRoot(), 'worker'))).toMatchObject({ gateway: true, worker: { token: 't' } })
  })

  it('gives a billed machine’s server its gateway.json when the next connect starts it after the start never ran', async () => {
    await release(FAKE_RUN)
    const machine = machineOf(billed)
    await expect(serving(machine, dropsBeforeStarting()).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })).rejects.toThrow(
      /refused/,
    )

    // The session drops again once the server runs, before any tunnel is opened.
    await expect(reconnect(machine, dropsWhileStarting(false))).rejects.toBeInstanceOf(Unreachable)

    expect(await gatewayJson()).toEqual({ haltAllowed: true, rate: billed.rate, cap: billed.cap })
  })

  it('keeps the gateway.json a machine was opened with when starting its server again fails', async () => {
    await release(FAKE_RUN)
    const machine = machineOf(billed)
    await serving(machine).open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })
    await killStarted()
    await writeFile(join(data, 'server', 'run.sh'), '#!/bin/sh\necho "openssl: not found" >&2\nexit 1\n', { mode: 0o755 })

    await expect(reconnect(machine)).rejects.toMatchObject({
      message: '连不上远程机器',
      cause: { message: expect.stringContaining('openssl: not found') as unknown },
    })

    expect(await gatewayJson()).toEqual({ haltAllowed: true, rate: billed.rate, cap: billed.cap })
  })

  it('updates the server through its own update with the bundle of this version, fetched once', async () => {
    await release(FAKE_RUN)
    const machine = machineOf({})
    const opening = serving(machine)
    await opening.open('m-test000000', { port: 47610, tls: { mode: 'ssh' } })
    await chmod(tarball.file, 0)

    await opening.update('m-test000000')

    const fetched = join(data, 'server-bundle', `${tarball.sha256}.tar.gz`)
    expect(await readFile(join(root, 'server-ran'), 'utf8')).toBe(`update ${fetched} --root ${serverRoot()}\n`)
  })
})
