// Updates of a server installed in a temporary folder, from tarballs made here with `tar`. The gateway is either a
// child process that only answers SIGUSR2 or its own part, `serveUntil`, on signals emitted here; the worker it waits
// for is a fake that only says which jobs run.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCK, takeLock } from '../lock'
import { system } from '../processMark'
import type { JobList } from '../shared/calls/worker'
import { DEFAULT_NET } from '../shared/prefs'
import { answerRequest, finishJobs, serverNet, serveUntil, updateCommand, UpdateAsks, type UpdateRequest } from './update'

/** The install's own scripts, which only run the version's. */
const SERVER = fileURLToPath(new URL('../../../../tools/server/', import.meta.url))

let dir: string
let install: string
let root: string
let gateway: ChildProcess | undefined

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-update-'))
  install = join(dir, 'install')
  root = join(dir, 'root')
  await mkdir(root)
  for (const script of ['bin/picreation-server', 'run.sh']) await cp(join(SERVER, script), join(install, script))
  await release(install, 'v1')
})
afterEach(async () => {
  vi.useRealTimers()
  gateway?.kill('SIGKILL')
  gateway = undefined
  await rm(dir, { recursive: true, force: true })
})

/** A release's executables: by default a Node that answers `--version` as `node` does and a command that says its version and arguments. */
interface Scripts {
  node?: string
  command?: string
  run?: string
}

/** Lays out release `version` under `top`: its `app/`. */
async function release(top: string, version: string, scripts: Scripts = {}): Promise<void> {
  const app = join(top, 'app')
  await mkdir(join(app, 'node', 'bin'), { recursive: true })
  await mkdir(join(app, 'kernel', 'dist'), { recursive: true })
  await mkdir(join(app, 'bin'), { recursive: true })
  await writeFile(join(app, 'node', 'bin', 'node'), scripts.node ?? '#!/bin/sh\necho v26.13.1\n', { mode: 0o755 })
  await writeFile(join(app, 'bin', 'picreation-server'), scripts.command ?? `#!/bin/sh\necho ${version} "$@"\n`, { mode: 0o755 })
  await writeFile(join(app, 'run.sh'), scripts.run ?? (await readFile(join(SERVER, 'app', 'run.sh'))), { mode: 0o755 })
  await writeFile(join(app, 'kernel', 'dist', 'cli.js'), `// ${version}\n`)
}

/** The tarball of release `version`, laid out as `pnpm build:server` makes it. */
async function tarball(version: string, scripts?: Scripts): Promise<string> {
  const name = `picreation-server-${version}-linux-x64`
  await release(join(dir, 'build', name), version, scripts)
  const file = join(dir, `${name}.tar.gz`)
  await promisify(execFile)('tar', ['-czf', file, '-C', join(dir, 'build'), name])
  return file
}

const update = (...args: string[]) => updateCommand(['--install', install, '--root', root, ...args], () => undefined)
const versionIn = (folder: string) => readFile(join(install, folder, 'kernel', 'dist', 'cli.js'), 'utf8')

it('update keeps the version before, and --rollback puts it back', async () => {
  await update(await tarball('v2'))
  expect(await versionIn('app')).toBe('// v2\n')
  expect(await versionIn('app.previous')).toBe('// v1\n')

  await update('--rollback')
  expect(await versionIn('app')).toBe('// v1\n')
  expect(await versionIn('app.previous')).toBe('// v2\n')
})

const run = async (script: string, ...args: string[]) => (await promisify(execFile)(join(install, script), args)).stdout

it('the install’s command is the command of the version an update put in place', async () => {
  await update(await tarball('v2'))

  expect(await run('bin/picreation-server', 'serve', '--root', root)).toBe(`v2 serve --root ${root}\n`)
})

it('run.sh starts a server stopped for an update again with the run.sh of the version put in place', async () => {
  // v1's server does what the gateway does for an update: puts the staged version in place, then exits with 75.
  await release(install, 'v1', {
    command:
      '#!/bin/sh\napp=$(dirname "$(dirname "$(readlink -f "$0")")")\nmv "$app" "$app.previous" && mv "$(dirname "$app")/.staged/app" "$app"\nexit 75\n',
  })
  await release(join(install, '.staged'), 'v2', { run: '#!/bin/sh\necho "v2 run.sh $*"\n' })

  expect(await run('run.sh', 'serve', '--root', root)).toBe(`v2 run.sh serve --root ${root}\n`)
})

it.each([
  [
    'cut short',
    async () => {
      const file = await tarball('v3')
      const bytes = await readFile(file)
      await writeFile(file, bytes.subarray(0, bytes.length >> 1))
      return file
    },
  ],
  [
    'unlike its .sha256',
    async () => {
      const file = await tarball('v3')
      await writeFile(`${file}.sha256`, `${'0'.repeat(64)}  picreation-server-v3-linux-x64.tar.gz\n`)
      return file
    },
  ],
  ['whose Node does not run here', () => tarball('v3', { node: '#!/bin/sh\nexit 126\n' })],
])('a tarball %s changes nothing', async (_, damaged) => {
  await update(await tarball('v2'))

  await expect(update(await damaged())).rejects.toThrow(/什么都没有改/)
  expect(await versionIn('app')).toBe('// v2\n')
  expect(await versionIn('app.previous')).toBe('// v1\n')
  await expect(access(join(install, '.staged'))).rejects.toThrow(/ENOENT/)
})

/** A worker whose one job runs until `endsAt`, recording the calls it is asked to make. */
function worker(endsAt: number) {
  const calls: string[] = []
  const call = async <T>(name: string): Promise<T> => {
    calls.push(name)
    const running = Date.now() < endsAt
    return {
      jobs: [],
      queue: running ? [{ id: 'j1', account: { id: 'a', name: 'A' }, kind: 'image', model: 'm', state: 'running' }] : [],
    } as JobList as T
  }
  return { calls, call }
}

it('the gateway stopping for an update pauses the queue and waits until no job runs', async () => {
  vi.useFakeTimers({ now: 0 })
  const { calls, call } = worker(60_000)
  let finished = false
  const films = () => 0
  void finishJobs(call, films, true, () => undefined).then(() => (finished = true))

  await vi.advanceTimersByTimeAsync(55_000)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(finished).toBe(true)
  expect(calls[0]).toBe('queuePause')
})

it.each([
  ['runs no job', worker(0).call],
  ['does not answer', () => Promise.reject(new Error('fetch failed'))],
])('the gateway stopping for an update waits until no film is made, also while the worker %s', async (_, call) => {
  vi.useFakeTimers({ now: 0 })
  let finished = false
  const films = () => (Date.now() < 60_000 ? 1 : 0)
  void finishJobs(call, films, true, () => undefined).then(() => (finished = true))

  await vi.advanceTimersByTimeAsync(55_000)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(finished).toBe(true)
})

it('--now stops without waiting for the job running or the film being made', async () => {
  const { calls, call } = worker(Infinity)

  const films = () => 1
  await finishJobs(call, films, false, () => undefined)
  expect(calls).toEqual(['queuePause'])
})

it('the gateway stops for an update after 10 minutes with a job still running and a film still being made', async () => {
  vi.useFakeTimers({ now: 0 })
  const { call } = worker(Infinity)
  const lines: string[] = []
  let finished = false
  const films = () => 1
  void finishJobs(call, films, true, (line) => lines.push(line)).then(() => (finished = true))

  await vi.advanceTimersByTimeAsync(9 * 60_000)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  expect(finished).toBe(true)
  expect(lines).toEqual([expect.stringContaining('2 jobs still running')])
})

const asking = (request: Partial<UpdateRequest> = {}) =>
  writeFile(join(root, 'update.json'), JSON.stringify({ install, rollback: false, now: false, ...request }))
const never = new Promise<void>(() => undefined)

it.each([
  ['an update with no release staged', false],
  ['a rollback with no version before', true],
])('a gateway that cannot make %s keeps the version in place and says why', async (_, rollback) => {
  const request = { install, rollback, now: false }

  const error = await answerRequest(root, request)
  expect(error).toMatch(/ENOENT/)
  expect(await versionIn('app')).toBe('// v1\n')
  expect(JSON.parse(await readFile(join(root, 'update.json'), 'utf8'))).toEqual({ ...request, done: true, error })
})

it('an update asked while the gateway starts is acted on once it serves', async () => {
  const signals = new EventEmitter()
  const asks = new UpdateAsks(signals)
  await asking()
  signals.emit('SIGUSR2')

  expect(
    await serveUntil(
      root,
      never,
      asks,
      async () => undefined,
      () => undefined,
    ),
  ).toEqual({ install, rollback: false, now: false })
})

it('a gateway asked to update without a request serves on', async () => {
  const signals = new EventEmitter()
  const lines: string[] = []
  let request: UpdateRequest | null | undefined
  const serving = serveUntil(
    root,
    never,
    new UpdateAsks(signals),
    async () => undefined,
    (line) => lines.push(line),
  )
  void serving.then((answer) => (request = answer))

  signals.emit('SIGUSR2')
  await vi.waitFor(() => expect(lines).toEqual([expect.stringContaining('without a request')]))
  expect(request).toBeUndefined()
  await asking({ now: true })
  signals.emit('SIGUSR2')
  expect(await serving).toEqual({ install, rollback: false, now: true })
})

it('a gateway stopped while it waits for the jobs does not update', async () => {
  const signals = new EventEmitter()
  const stopped = Promise.withResolvers<void>()
  const lines: string[] = []
  const waits: boolean[] = []
  const finish = (wait: boolean) => {
    waits.push(wait)
    return never
  }
  const serving = serveUntil(root, stopped.promise, new UpdateAsks(signals), finish, (line) => lines.push(line))
  await asking()

  signals.emit('SIGUSR2')
  await vi.waitFor(() => expect(waits).toEqual([true]))
  stopped.resolve()
  expect(await serving).toBeNull()
  expect(lines).toEqual(['stopping for an update'])
})

/**
 * A gateway holding `root`'s lock that, on SIGUSR2, exits without answering (`gone`) or answers that it could not put
 * the release in place (`error`). Without `marked`, its lock is one from before locks told a process from another.
 */
async function fakeGateway(answer: 'gone' | 'error', marked = true): Promise<void> {
  const script = `
    const { readFileSync, renameSync, writeFileSync } = process.getBuiltinModule('node:fs')
    const [file, answer] = process.argv.slice(1)
    process.on('SIGUSR2', () => {
      // Whole, as the gateway's answerRequest writes it: update polls the file and would read it half written.
      if (answer === 'error') {
        writeFileSync(file + '.tmp', JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), done: true, error: 'disk full' }))
        renameSync(file + '.tmp', file)
      }
      process.exit(answer === 'error' ? 75 : 0)
    })
    setInterval(() => undefined, 60_000)
    console.log('ready')`
  const child = spawn(process.execPath, ['-e', script, join(root, 'update.json'), answer], { stdio: ['ignore', 'pipe', 'inherit'] })
  gateway = child
  await new Promise((resolve) => child.stdout.once('data', resolve))
  // The lock as the gateway's start leaves it: as this process's, with the gateway's pid and mark.
  const lock = join(root, LOCK)
  const unlock = await takeLock(lock)
  const held = await readFile(lock, 'utf8')
  await unlock()
  const mark = marked ? ` ${await system.mark(child.pid!)}` : ''
  await writeFile(lock, held.replace(/^\d+/, String(child.pid)).replace(/^(\d+) .*$/m, `$1${mark}`))
}

it('update asks nothing of a process that may be another program than the gateway, which its signal would end', async () => {
  await fakeGateway('gone', false)

  await expect(update(await tarball('v2'), '--now')).rejects.toThrow(`无法确认进程 ${gateway!.pid} 是不是服务器`)
  await expect(readFile(join(root, 'update.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('update leaves an install whose server another computer may run, as its disk may be shared', async () => {
  await writeFile(join(root, LOCK), '104\nstudio-id\n0 server\nstudio\n')

  await expect(update(await tarball('v2'), '--now')).rejects.toThrow(/无法确认「studio」上的服务器是否还在运行.*\.lock/)
  expect(await versionIn('app')).toBe('// v1\n')
})

it.each([
  ['exits without answering', 'gone' as const, { message: expect.stringContaining('没有换版本就退出了') as unknown }],
  ['cannot put the release in place', 'error' as const, { message: '服务器无法换用这个版本，仍用原来的', cause: 'disk full' }],
])('update with a gateway that %s fails and leaves the version in place', async (_, answer, said) => {
  await fakeGateway(answer)

  await expect(update(await tarball('v2'), '--now')).rejects.toMatchObject(said)
  expect(await versionIn('app')).toBe('// v1\n')
  await expect(access(join(install, '.staged'))).rejects.toThrow(/ENOENT/)
  await expect(access(join(root, 'update.json'))).rejects.toThrow(/ENOENT/)
})

it.each([
  ['through the mirror the server’s settings pick', {}, 'https://ghfast.top/https://github.com/'],
  ['from GitHub when the owner turned the mirrors plugin off', { disabledPlugins: ['picreation.mirrors'] }, 'https://github.com/'],
])('update --latest downloads a release %s', async (_, prefs, from) => {
  const mirrors = fileURLToPath(new URL('../../../../plugins/mirrors', import.meta.url))
  await cp(mirrors, join(install, 'app', 'plugins', 'mirrors'), { recursive: true })
  await mkdir(join(root, 'worker'))
  await writeFile(join(root, 'worker', 'prefs.json'), JSON.stringify({ net: { ...DEFAULT_NET, picks: { github: 'ghfast' } }, ...prefs }))
  const asset = 'https://github.com/ShallowElec/PiCreation/releases/download/v2/picreation-server-v2-linux-x64.tar.gz'

  const net = await serverNet(install, root, () => undefined)
  expect(await net.resolve(asset)).toBe(asset.replace('https://github.com/', from))
})
