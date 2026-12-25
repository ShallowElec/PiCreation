// Adding a machine over SSH and running on it, against a real OpenSSH server: an unprivileged sshd on 127.0.0.1 and a
// worker of this process behind it. The "remote" Node the add flow installs is a stand-in that writes the worker.json
// of that worker, as the real kernel would on the machine. Linux only, where the remote machines are; skipped where
// sshd is not installed.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, Made } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { OWNER } from '../auth'
import { Backends } from '../backend'
import { serve, type Server } from '../http'
import { createKernel, type WorkerKernel } from '../kernel'
import { RequestFolders } from '../requestFolders'
import type { BackendInfo } from '../shared/api'
import { AWAY, type MachineInstallStep } from '../shared/calls/machines'
import { defaultRecipe } from '../shared/image'
import { sshRemote, status, stop } from '../ssh/bootstrap'
import { run } from '../ssh/command'
import { parseKnownHosts, repinHostKeys } from '../ssh/hostKeys'
import { MachineDrafts } from './adding'
import { makeBundle } from './bundle'
import { Unreachable } from './client'
import { Machines } from './machines'
import { SshHome } from './ssh'
import { SshTransport, workerData } from './sshTransport'

const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find((path) => existsSync(path))
const TOKEN = 'ssh-client-token'
const MODEL = 'moss-image-sft'
const WAIT = { timeout: 10_000, interval: 20 }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** The ssh processes this process started whose command line matches `args`. */
async function sshChildren(args: RegExp): Promise<number[]> {
  const listed = await run('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)])
  return listed.stdout
    .split('\n')
    .filter((line) => args.test(` ${line.trim()}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
}

/** The ssh processes this process started that forward a port: the machines' tunnels. */
const tunnels = () => sshChildren(/ ssh .* -N .*-L 127\.0\.0\.1:/)

const LOCAL: BackendCatalog = {
  ready: true,
  models: [{ id: 'local-model', name: '本机模型', tiers: ['high'] }],
  capabilities: ['text-to-image'],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
}

// On Linux only, and skipped without sshd. Each test installs or starts programs, and may wait `WAIT` for one to come up.
describe.skipIf(process.platform !== 'linux' || !sshd)('machines over SSH against a real sshd', { timeout: 30_000 }, () => {
  let dir: string
  let sshdProcess: ChildProcess | undefined
  let sshdLog = ''
  let port: number
  let worker: WorkerKernel
  let workerServer: Server
  let requests: RequestFolders
  let backends: Backends
  let home: SshHome
  let machines: Machines
  let adding: MachineDrafts
  const steps: MachineInstallStep[] = []
  const vault = new Map<string, Record<string, string>>()
  const vaultOf = (name: string) => ({
    get: async () => ({ ...vault.get(name) }),
    set: async (entries: Record<string, string>) => void vault.set(name, entries),
  })
  const target = () => ({ name: '机房', host: '127.0.0.1', port, user: userInfo().username })
  let machineId = ''

  beforeAll(async () => {
    process.env['PICREATION_MOCK_STEP_MS'] = '20'
    dir = await mkdtemp(join(tmpdir(), 'machines-ssh-'))
    // The worker the stand-in Node points at.
    await mkdir(join(dir, 'plugins'))
    await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
    worker = await createKernel({
      dataDir: join(dir, 'worker'),
      worker: true,
      version: '1.2.3',
      token: TOKEN,
      pluginDirs: [join(dir, 'plugins')],
      fakeBackend: true,
    })
    const ready = new Promise<void>((resolve) => worker.on('backend', (b) => b.backends.some((x) => x.ready) && resolve()))
    workerServer = await serve(worker, { host: '127.0.0.1', port: 0 })
    await ready

    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'host_key')])
    await writeFile(join(dir, 'authorized_keys'), '')
    port = await freePort()
    await writeFile(
      join(dir, 'sshd_config'),
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${join(dir, 'host_key')}`,
        `PidFile ${join(dir, 'sshd.pid')}`,
        `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
        'StrictModes no',
        // Offered, as a rented box offers it; an unprivileged sshd cannot read the password database to accept one.
        'PasswordAuthentication yes',
        'KbdInteractiveAuthentication no',
        'UsePAM no',
        'Subsystem sftp internal-sftp',
      ].join('\n'),
    )
    // The wrong password below would get this address refused for a while by an sshd that penalises failed logins
    // (OpenSSH 9.8 on); an older one does not know the option.
    const penalties = `${await readFile(join(dir, 'sshd_config'), 'utf8')}\nPerSourcePenalties no\n`
    await writeFile(join(dir, 'sshd_config.penalties'), penalties)
    if ((await run(sshd ?? 'sshd', ['-t', '-f', join(dir, 'sshd_config.penalties')])).code === 0)
      await writeFile(join(dir, 'sshd_config'), penalties)
    sshdProcess = spawn(sshd ?? 'sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] })
    await new Promise<void>((resolve, reject) => {
      sshdProcess?.stderr?.on('data', (chunk: Buffer) => {
        sshdLog += chunk.toString()
        if (sshdLog.includes('Server listening on 127.0.0.1')) resolve()
      })
      sshdProcess?.once('exit', (code) => reject(new Error(`sshd exited with ${code}: ${sshdLog}`)))
    })

    // Node as the add flow fetches it: a stand-in that tells its version, as the install checks it runs, and runs as the
    // worker would, writing its worker.json.
    const nodeTree = join(dir, 'node-tree', 'node-v26.0.0-linux-x64', 'bin')
    await mkdir(nodeTree, { recursive: true })
    await writeFile(
      join(nodeTree, 'node'),
      `#!/bin/sh
if [ "$1" = --version ]; then echo v26.0.0; exit 0; fi
data= previous=
for arg; do [ "$previous" = --data ] && data=$arg; previous=$arg; done
mkdir -p "$data"
printf '{"port":${workerServer.port},"token":"${TOKEN}","protocol":1,"version":"1.2.3","pid":%s}' $$ > "$data/worker.json"
trap 'kill $! 2>/dev/null; exit 0' TERM
sleep 600 & wait
`,
      { mode: 0o755 },
    )
    const nodeArchive = join(dir, 'node.tar.gz')
    await run('tar', ['-czf', nodeArchive, '-C', join(dir, 'node-tree'), '.'])
    const nodeSha256 = createHash('sha256')
      .update(await readFile(nodeArchive))
      .digest('hex')
    await mkdir(join(dir, 'kernel'))
    await writeFile(join(dir, 'kernel', 'cli.js'), '')

    requests = await RequestFolders.create(join(dir, 'requests'))
    backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.remember({ get: () => ({}), save: async () => undefined })
    backends.attach([{ id: 'local', name: '本机', plugin: 'local', version: '1' }], {
      check: async () => ({ ok: true }),
      describe: async () => null,
      balance: async () => null,
      libraryCall: async () => undefined,
      generate: () => Promise.reject(new Error('not this one')),
    })
    backends.catalog('local', LOCAL)
    home = new SshHome(join(dir, 'ssh'), vaultOf('key'), () => undefined)
    const ssh = {
      home,
      workerArgs: ['--fake-backend'],
      bundle: () => makeBundle(join(dir, 'bundles'), { kernel: join(dir, 'kernel'), plugins: [] }),
    }
    await writeFile(join(dir, 'machines.json'), JSON.stringify({ client: 'A', machines: [] }))
    machines = new Machines({
      file: join(dir, 'machines.json'),
      tokens: vaultOf('tokens'),
      keyProtection: 'vault',
      ssh,
      backends,
      held: () => undefined,
      model: () => undefined,
      mirrors: () => 'auto',
      project: () => undefined,
      charge: async () => undefined,
      approve: async (spend) => void (await spend.spend()),
      budget: () => null,
      downloadsChanged: () => undefined,
      enabled: () => true,
      emit: () => undefined,
      log: () => undefined,
      retryMs: () => 50,
    })
    await machines.sync()
    adding = new MachineDrafts({
      ...ssh,
      machines,
      probeUrls: async () => [],
      node: async () => ({ urls: [`file://${nodeArchive}`], sha256: nodeSha256 }),
      progress: (step) => steps.push(step),
      enabled: () => true,
      authorizedKeys: join(dir, 'authorized_keys'),
    })
  }, 60_000)

  afterAll(async () => {
    await machines?.close()
    if (machineId)
      await stop(sshRemote(await home.connection(machineId, target())), workerData({ dataDir: join(dir, 'persist', 'picreation') }))
    await home?.close()
    await requests?.close()
    if (sshdProcess && sshdProcess.exitCode === null) {
      const exited = new Promise((resolve) => sshdProcess?.once('exit', resolve))
      sshdProcess.kill()
      await exited
    }
    await workerServer?.close()
    await worker?.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** Makes a picture of the fake's model on the machine, its progress heard by `progress`. */
  function generate(progress: () => void = () => undefined) {
    const made: Made[] = []
    const phases: string[] = []
    const recipe = {
      ...defaultRecipe({ model: MODEL, tier: 'turbo', width: 64, height: 64, count: 1 }, {
        backends: [],
        models: [],
        runsOn: {},
      } as BackendInfo),
      model: MODEL,
      tier: 'turbo',
      steps: 30,
      seed: 1,
    }
    const done = backends
      .runner(() => null)
      .generate(
        { node: 'n', recipe, inputs: [] },
        {
          signal: new AbortController().signal,
          progress: (p) => {
            if (p.phase) phases.push(p.phase)
            progress()
          },
          preview: () => undefined,
          submitted: () => undefined,
          made: async (_, m) => void made.push(m),
        },
      )
    return { made, phases, done }
  }

  const state = () => machines.list().find((m) => m.id === machineId)?.state

  it('asks for the password when the app’s key does not log in yet, and hands it to the server', async () => {
    const { draft } = await adding.scan(target())

    await expect(adding.trust(draft)).rejects.toThrow('需要输入一次密码')
    // The server cannot check a password, being unprivileged, so it refuses it: after hearing it, once.
    await expect(adding.trust(draft, 'hunter2')).rejects.toMatchObject({ code: 'refused' })
    expect(sshdLog.split(`Failed password for ${userInfo().username}`)).toHaveLength(2)
  })

  it('adds a machine whose login takes the app’s key: installs, starts and connects to its worker through a tunnel', async () => {
    // What a password that worked would have done.
    await writeFile(join(dir, 'authorized_keys'), `${await home.authorizedKey()}\n`)
    const { draft, keys } = await adding.scan(target())
    const [own] = parseKnownHosts(`server ${await readFile(join(dir, 'host_key.pub'), 'utf8')}`)
    expect(keys.map((key) => key.fingerprint)).toContain(own?.fingerprint)

    await adding.trust(draft)
    const found = await adding.probe(draft)
    const added = await adding.install(draft, { dataDir: join(dir, 'persist', 'picreation'), idleMinutes: 15 })
    machineId = added.id

    expect(found.arch).toBe((await run('uname', ['-m'])).stdout.trim())
    expect(added).toMatchObject({ id: draft, transport: { kind: 'ssh', host: '127.0.0.1', port }, billed: false, idleMinutes: 15 })
    // Each step begins and ends, and tells on the way where Node comes from and how much of the bundle was sent.
    const told = steps.map((s) => `${s.step} ${s.state}`)
    expect(told.filter((s, i) => s !== told[i - 1])).toEqual([
      'node running',
      'node done',
      'bundle running',
      'bundle done',
      'start running',
      'start done',
    ])
    expect(steps.find((s) => s.step === 'node' && s.state === 'done')?.source).toContain('node.tar.gz')
    const size = steps.find((s) => s.step === 'bundle')?.size
    expect(steps.filter((s) => s.step === 'bundle' && s.sent !== undefined).at(-1)).toMatchObject({ sent: size, size })
    await vi.waitFor(() => expect(backends.info(OWNER).backends.find((b) => b.id === `fake@${draft}`)?.ready).toBe(true), WAIT)
    expect(await tunnels()).toHaveLength(1)
    const { made, done } = generate()
    await done
    expect(made).toHaveLength(1)
  })

  it('reconnects through a new tunnel when the old one’s ssh is killed, and a run on the machine goes on', async () => {
    let killed = false
    const { made, phases, done } = generate(() => {
      if (killed) return
      killed = true
      void tunnels().then((pids) => pids.forEach((pid) => process.kill(pid)))
    })

    await done

    expect(phases).toContain(AWAY)
    expect(made).toHaveLength(1)
    expect(await tunnels()).toHaveLength(1)
  })

  it('stops for good when the machine’s host key is not the one pinned', async () => {
    await machines.disconnect(machineId)
    const pinned = home.knownHosts(machineId)
    const kept = await readFile(pinned, 'utf8')
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'other_key')])
    await repinHostKeys(pinned, machineId, parseKnownHosts(`server ${await readFile(join(dir, 'other_key.pub'), 'utf8')}`))

    await machines.connect(machineId)

    await vi.waitFor(() => expect(state()).toMatchObject({ state: 'failed', reason: expect.stringContaining('主机密钥') }), WAIT)
    expect(await tunnels()).toEqual([])
    await writeFile(pinned, kept)
    await machines.connect(machineId)
    await vi.waitFor(() => expect(state()).toEqual({ state: 'connected' }), WAIT)
  })

  it('replaces the worker with this app’s new bundle once it has no job, removing the old bundle', async () => {
    const dataDir = join(dir, 'persist', 'picreation')
    await machines.disconnect(machineId)
    // The app was updated: its kernel, and so its bundle, are not those the machine runs.
    await writeFile(join(dir, 'kernel', 'cli.js'), '// 2')
    const { sha256 } = await makeBundle(join(dir, 'bundles'), { kernel: join(dir, 'kernel'), plugins: [] })

    await machines.connect(machineId)

    await vi.waitFor(async () => expect(await readdir(join(dataDir, 'worker'))).toEqual([sha256]), WAIT)
    await vi.waitFor(() => expect([state(), machines.list()[0]?.update]).toEqual([{ state: 'connected' }, undefined]), WAIT)
    const running = await status(sshRemote(await home.connection(machineId, target())), workerData({ dataDir }))
    expect(running.worker?.bundle).toBe(join(dataDir, 'worker', sha256))
    const { made, done } = generate()
    await done
    expect(made).toHaveLength(1)
  })

  it('leaves no tunnel running once the kernel stops', async () => {
    expect(await tunnels()).toHaveLength(1)

    await machines.close()

    expect(await tunnels()).toEqual([])
  })

  it('opens no tunnel for a connect that a disconnect overtook while ssh was reading the worker’s state', async () => {
    const transport = new SshTransport(
      { kind: 'ssh', ...target(), dataDir: join(dir, 'persist', 'picreation'), node: 'node', worker: 'worker' },
      { connection: () => home.connection(machineId, target()), workerArgs: [], gateway: { haltAllowed: false } },
    )
    // A stopped sshd holds ssh at its greeting, so the close comes while the connect still waits on status().
    sshdProcess?.kill('SIGSTOP')
    try {
      const connecting = transport.connect().catch((error: unknown) => error)
      await vi.waitFor(async () => expect(await sshChildren(/ ssh .* -T -- /)).not.toEqual([]), WAIT)
      await transport.close()
      sshdProcess?.kill('SIGCONT')

      expect(await connecting).toBeInstanceOf(Unreachable)
    } finally {
      sshdProcess?.kill('SIGCONT')
    }
    expect(await tunnels()).toEqual([])
  })
})
