import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
import { WorkCancelled, workUnderWay } from './downloadWork'
import { PythonEnvs, type EnvSpec } from './pythonEnvs'
import type { EnvInfo } from './shared/api'

const TEST = fileURLToPath(new URL('../test/', import.meta.url))
const PLUGIN = 'picreation.test'
const PYPI = 'https://pypi.org/simple'
const TORCH = 'https://download.pytorch.org/whl/cu130'
const SPEC: EnvSpec = { id: 'diffusers', name: 'Diffusers 运行环境', project: 'python/', python: '3.12', torch: true }
const ADA: GpuDevice = {
  index: 0,
  name: 'NVIDIA GeForce RTX 4090 Laptop GPU',
  vendor: 'nvidia',
  driver: '580.95.05',
  computeCapability: '8.9',
  totalBytes: 16 * 2 ** 30,
}
/** What `uv export --extra cu130` prints for the fixture lock. */
const EXPORT = [
  "numpy==2.5.5 ; python_full_version >= '3.12' \\",
  '    --hash=sha256:aaaa',
  '    # via fixture-env',
  'pillow==12.0.0 \\',
  '    --hash=sha256:cccc',
  'torch==2.14.1+cu130 \\',
  '    --hash=sha256:dddd',
  '',
].join('\n')
/** What `uv lock` writes for a project derived from the fixture's cu130 pins with imageio added; `{pypi}` is the index it was resolved from. */
const DERIVED_LOCK = [
  'version = 1',
  ...[
    ['numpy', '2.5.5', '{pypi}'],
    ['pillow', '12.0.0', '{pypi}'],
    ['torch', '2.14.1+cu130', TORCH],
    ['imageio', '2.37.0', '{pypi}'],
  ].flatMap(([name, version, index]) => [
    '',
    '[[package]]',
    `name = "${name}"`,
    `version = "${version}"`,
    `source = { registry = "${index}" }`,
  ]),
  '',
].join('\n')
/** What `uv export` prints for that lock. */
const DERIVED_EXPORT = `${EXPORT}imageio==2.37.0 \\\n    --hash=sha256:ffff\n`

interface Call {
  args: string[]
  env: Record<string, string>
  requirements?: string
  pyproject?: string
}

let home: string
/** The app's Python: an empty file, since only the fake uv is ever run. */
let python: string
let children: ChildProcess[]
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'picreation-envs-'))
  children = []
  await cp(join(TEST, 'fixtures/envs'), join(home, 'plugin/python'), { recursive: true })
  python = join(await realpath(home), 'python/bin/python3.12')
  await mkdir(dirname(python), { recursive: true })
  await writeFile(python, '')
})
afterEach(async () => {
  for (const child of children) child.kill()
  await rm(home, { recursive: true, force: true })
})

/** Environments built by the fake uv: `fail` names indexes that fail, `stale` fails every install without --refresh. */
function make(
  options: {
    mirrors?: string[]
    fail?: string[]
    stale?: boolean
    hang?: boolean
    /** Why uv finds no solution for a derived project. */
    conflict?: string
    /** The version of the app's Python, 3.12.7 unless given. */
    version?: string
    started?: (child: ChildProcess) => void
    changed?: (list: EnvInfo[]) => void
    warn?: (message: string) => void
    /** What brings the app's Python and uv, there at once unless given. */
    brings?: (what: 'python' | 'uv') => Promise<void>
  } = {},
) {
  const envs = new PythonEnvs({
    root: join(home, 'envs'),
    cache: join(home, 'uv-cache'),
    python: async () => {
      await options.brings?.('python')
      return { path: python, version: options.version ?? '3.12.7' }
    },
    uv: async () => {
      await options.brings?.('uv')
      return 'uv'
    },
    net: {
      env: async () => ({ HTTPS_PROXY: 'http://proxy:8080' }),
      mirrors: async (index) => (index === PYPI && options.mirrors ? [...options.mirrors, PYPI] : [index]),
    },
    gpu: { devices: async () => [ADA] },
    spawn: (_uv, args, env) => {
      const child = spawn(process.execPath, [join(TEST, 'fake-uv.mjs'), ...args], {
        env: {
          ...env,
          FAKE_UV_LOG: join(home, 'uv.log'),
          FAKE_UV_EXPORT: EXPORT,
          FAKE_UV_DERIVED_EXPORT: DERIVED_EXPORT,
          FAKE_UV_LOCK: DERIVED_LOCK,
          ...(options.conflict ? { FAKE_UV_CONFLICT: options.conflict } : {}),
          FAKE_UV_FAIL: (options.fail ?? []).join(' '),
          ...(options.stale ? { FAKE_UV_STALE: '1' } : {}),
          ...(options.hang && args[0] === 'pip' ? { FAKE_UV_HANG: '1' } : {}),
        },
      })
      children.push(child)
      if (args[0] === 'pip') options.started?.(child)
      return child
    },
    changed: (list) => options.changed?.(list),
    warn: (message) => options.warn?.(message),
  })
  return { envs, declare: () => envs.declare(PLUGIN, [SPEC], join(home, 'plugin')) }
}

async function calls(): Promise<Call[]> {
  const log = await readFile(join(home, 'uv.log'), 'utf8').catch(() => '')
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call)
}

const pips = async () => (await calls()).filter((c) => c.args[0] === 'pip')
const indexOf = (call: Call) => call.args[call.args.indexOf('--index-url') + 1]
const state = (envs: PythonEnvs) => envs.list()[0]!.state
/** The directory of the environment whose python `python` is. */
const envDir = (python: string) => dirname(dirname(python))

it('checks the installed driver against the builds in the plugin lock without starting an install', async () => {
  const { envs, declare } = make()
  await declare()
  expect(await envs.installProblem(PLUGIN, SPEC.id, [{ ...ADA, driver: '400.0' }])).toContain('驱动')
  expect(await envs.installProblem(PLUGIN, SPEC.id, [ADA])).toBeUndefined()
  expect(await calls()).toEqual([])
})

it('installs with a venv, a hashed export and one hashed wheels-only pip install per index, in order, with the proxy', async () => {
  const { envs, declare } = make()
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  const own = envs.python(PLUGIN, 'diffusers')!
  const dir = envDir(own)
  const project = join(home, 'plugin/python/')
  const ran = await calls()
  expect(ran.map((c) => c.args)).toEqual([
    ['venv', '--python', python, dir],
    ['export', '--frozen', '--no-dev', '--no-emit-project', '--format', 'requirements-txt', '--extra', 'cu130', '--project', project],
    ['pip', 'install', '--require-hashes', '--no-build', '--no-deps', '--python', own, '--index-url', PYPI, '-r', expect.any(String)],
    ['pip', 'install', '--require-hashes', '--no-build', '--no-deps', '--python', own, '--index-url', TORCH, '-r', expect.any(String)],
    ['cache', 'prune'],
  ])
  const env = { UV_NO_CONFIG: '1', UV_CACHE_DIR: join(home, 'uv-cache'), UV_PYTHON_DOWNLOADS: 'never', HTTPS_PROXY: 'http://proxy:8080' }
  expect(ran.map((c) => c.env)).toEqual(ran.map(() => env))
  expect(state(envs)).toBe('ready')
})

it('installs each locked package from the index uv.lock locks it to', async () => {
  const { envs, declare } = make()
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  const installed = (await pips()).map((c) => [indexOf(c), c.requirements])
  expect(installed).toEqual([
    [PYPI, "numpy==2.5.5 ; python_full_version >= '3.12' --hash=sha256:aaaa\npillow==12.0.0 --hash=sha256:cccc\n"],
    [TORCH, 'torch==2.14.1+cu130 --hash=sha256:dddd\n'],
  ])
})

it('tries the next index when a mirror fails, the canonical one last', async () => {
  const mirrors = ['https://mirror-a.example/simple', 'https://mirror-b.example/simple']
  const { envs, declare } = make({ mirrors, fail: mirrors })
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  expect((await pips()).map(indexOf)).toEqual([...mirrors, PYPI, TORCH])
  expect(state(envs)).toBe('ready')
})

it.each([
  { call: 'an install', ask: (envs: PythonEnvs) => envs.install(PLUGIN, 'diffusers') },
  { call: 'a repair, whose second attempt fails too', ask: (envs: PythonEnvs) => envs.repair(PLUGIN, 'diffusers') },
])('rejects $call with why when the build fails, so that its caller does not take it for done', async ({ ask }) => {
  const { envs, declare } = make({ fail: [PYPI] })
  await declare()
  await expect(ask(envs)).rejects.toMatchObject({
    code: 'unavailable',
    message: expect.stringMatching(/^运行环境「Diffusers 运行环境」没有装好：下载源暂时出错/) as unknown,
  })
  expect(state(envs)).toBe('failed')
})

it.each([
  { change: 'its uv.lock changed', after: () => appendFile(join(home, 'plugin/python/uv.lock'), '\n') },
  { change: 'the Python it was made from is gone', after: () => rm(python) },
])('takes an environment as outdated and gives no python for it once $change', async ({ after }) => {
  const first = make()
  await first.declare()
  await first.envs.install(PLUGIN, 'diffusers')
  await after()
  const restarted = make()
  await restarted.declare()
  expect(state(restarted.envs)).toBe('outdated')
  expect(restarted.envs.python(PLUGIN, 'diffusers')).toBeNull()
})

it('refuses in words to build with a Python of another version than the environment names', async () => {
  const { envs, declare } = make({ version: '3.11.9' })
  await declare()
  await expect(envs.install(PLUGIN, 'diffusers')).rejects.toThrow()
  expect(envs.list()[0]).toMatchObject({ state: 'failed', problem: expect.stringMatching(/需要 Python 3\.12.*Python 3\.11\.9/) })
  expect(await calls()).toEqual([])
})

it('repairs by deleting the environment and building it again', async () => {
  const { envs, declare } = make()
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  const dir = envDir(envs.python(PLUGIN, 'diffusers')!)
  await writeFile(join(dir, 'damaged'), '')
  await envs.repair(PLUGIN, 'diffusers')
  expect(await readdir(dir)).not.toContain('damaged')
  expect((await calls()).filter((c) => c.args[0] === 'venv')).toHaveLength(2)
  expect(state(envs)).toBe('ready')
})

it('runs an install asked for between the attempts of a repair after it, not as a second build of the same directory', async () => {
  const asked: Promise<void>[] = []
  // Whoever follows the states asks for an install the moment the repair's first attempt is reported failed.
  const made = make({
    stale: true,
    changed: (list) => {
      if (list[0]!.state === 'failed' && !asked.length) asked.push(made.envs.install(PLUGIN, 'diffusers'))
    },
  })
  await made.declare()
  await made.envs.repair(PLUGIN, 'diffusers')
  await Promise.all(asked)
  expect(asked).toHaveLength(1)
  expect((await calls()).filter((c) => c.args[0] === 'venv')).toHaveLength(2)
  expect(state(made.envs)).toBe('ready')
})

it.each([
  { cache: 'a sound cache', stale: false, refreshed: [false, false] },
  { cache: 'a damaged cache', stale: true, refreshed: [false, true, true] },
])('repair adds --refresh only to a second attempt after a failed one, with $cache', async ({ stale, refreshed }) => {
  const { envs, declare } = make({ stale })
  await declare()
  await envs.repair(PLUGIN, 'diffusers')
  expect((await pips()).map((c) => c.args.includes('--refresh'))).toEqual(refreshed)
  expect(state(envs)).toBe('ready')
})

it('rolls back to the previous ready environment', async () => {
  const { envs, declare } = make()
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  const before = envs.python(PLUGIN, 'diffusers')
  await appendFile(join(home, 'plugin/python/uv.lock'), '\n')
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  expect(envs.python(PLUGIN, 'diffusers')).not.toBe(before)
  expect(envs.list()[0]!.previous).toBe(true)
  await envs.rollback(PLUGIN, 'diffusers')
  expect(envs.python(PLUGIN, 'diffusers')).toBe(before)
  expect(state(envs)).toBe('ready')
})

it('keeps giving a ready environment its Python while the plugins are read again during another install', async () => {
  const options: NonNullable<Parameters<typeof make>[0]> = {}
  const { envs } = make(options)
  const both = () => envs.declare(PLUGIN, [SPEC, { ...SPEC, id: 'other' }], join(home, 'plugin'))
  await both()
  await envs.install(PLUGIN, 'diffusers')
  const ready = envs.python(PLUGIN, 'diffusers')
  const seen = new Set<string | null>()
  // Every state the install reports is heard by the plugins, which tell a plugin whose Python changed.
  options.changed = () => seen.add(envs.python(PLUGIN, 'diffusers'))
  options.hang = true
  let started!: () => void
  const downloading = new Promise<void>((resolve) => (started = resolve))
  options.started = (child) => child.stderr!.once('data', () => started())
  const installing = envs.install(PLUGIN, 'other')
  await downloading
  let read = false
  const reading = both().finally(() => (read = true))
  // Looks once per turn of the event loop while the read waits on the disk.
  while (!read) {
    seen.add(envs.python(PLUGIN, 'diffusers'))
    await new Promise((resolve) => setImmediate(resolve))
  }
  await reading
  envs.cancel(PLUGIN, 'other')
  await installing
  expect([...seen]).toEqual([ready])
})

it('keeps a rollback that a read of the plugins overlaps', async () => {
  const { envs, declare } = make()
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  const before = envs.python(PLUGIN, 'diffusers')
  await appendFile(join(home, 'plugin/python/uv.lock'), '\n')
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  await Promise.all([envs.rollback(PLUGIN, 'diffusers'), declare()])
  expect(envs.python(PLUGIN, 'diffusers')).toBe(before)
})

it.each([true, false])('stops the agent’s environment install unless another caller joined it (shared: %s)', async (shared) => {
  const stop = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { envs, declare } = make({
    brings: async () => {
      started.resolve()
      await release.promise
    },
  })
  await declare()
  const watched: Promise<unknown>[] = []
  const installing = workUnderWay.run({ signal: stop.signal, agent: 'agent', file: () => {}, follow: (job) => watched.push(job) }, () =>
    envs.install(PLUGIN, 'diffusers'),
  )
  await started.promise
  const user = shared && envs.install(PLUGIN, 'diffusers')
  const outcome = Promise.allSettled(watched)
  stop.abort()
  release.resolve()
  await Promise.all([installing, user])
  expect(state(envs)).toBe(shared ? 'ready' : 'absent')
  expect(await outcome).toMatchObject([{ status: shared ? 'fulfilled' : 'rejected' }])
})

it.each([
  ['an agent install', 'install', true],
  ['a manual install', 'install', false],
  ['an agent repair', 'repair', true],
  ['a manual repair', 'repair', false],
] as const)('a starter joining %s shares one build and the agent follows it without owning cancellation', async (_, method, agentFirst) => {
  const stop = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { envs, declare } = make({
    brings: async () => {
      started.resolve()
      await release.promise
    },
  })
  await declare()
  const watched: Promise<unknown>[] = []
  const work = { signal: stop.signal, agent: 'agent', file: () => {}, follow: (job: Promise<unknown>) => watched.push(job) }
  const build = () => envs[method](PLUGIN, SPEC.id)
  const initial = agentFirst ? workUnderWay.run(work, build) : build()
  await started.promise
  const join = () => envs.joinInstall(PLUGIN, SPEC.id)
  if (agentFirst) join()
  else workUnderWay.run(work, join)
  const followed = Promise.allSettled(watched)
  stop.abort()
  release.resolve()
  await initial
  expect(await followed).toMatchObject([{ status: 'fulfilled' }])
  expect(state(envs)).toBe('ready')
  expect((await calls()).filter((c) => c.args[0] === 'venv')).toHaveLength(1)
})

it.each([true, false])('a repair being prepared can be stopped by its agent only until a starter joins (shared: %s)', async (shared) => {
  const { envs, declare } = make()
  await declare()
  const stop = new AbortController()
  const watched: Promise<unknown>[] = []
  const repair = workUnderWay.run({ signal: stop.signal, agent: 'agent', file: () => {}, follow: (job) => watched.push(job) }, () =>
    envs.repair(PLUGIN, SPEC.id),
  )
  // Let the queued repair enter its first filesystem operation, before it starts uv.
  await Promise.resolve()
  const user = shared && envs.install(PLUGIN, SPEC.id)
  const followed = Promise.allSettled(watched)
  stop.abort()
  await Promise.all([repair, user])
  expect(await followed).toMatchObject([{ status: shared ? 'fulfilled' : 'rejected' }])
  expect(state(envs)).toBe(shared ? 'ready' : 'absent')
  expect((await calls()).filter((c) => c.args[0] === 'venv')).toHaveLength(shared ? 1 : 0)
})

it('a starter joining a cancelled install never starts another build', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { envs, declare } = make({
    brings: () => {
      started.resolve()
      return release.promise
    },
  })
  await declare()
  const building = envs.install(PLUGIN, SPEC.id)
  await started.promise
  envs.cancel(PLUGIN, SPEC.id)
  release.resolve()
  expect(() => envs.joinInstall(PLUGIN, SPEC.id)).toThrow('已停止安装')
  await building
  expect(state(envs)).toBe('absent')
})

it.each([true, false])('cancelling model setup stops only an unshared environment build (shared: %s)', async (shared) => {
  const stop = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { envs, declare } = make({
    brings: async () => {
      started.resolve()
      await release.promise
    },
  })
  await declare()
  const installing = envs.install(PLUGIN, 'diffusers', stop.signal)
  await started.promise
  const other = shared && envs.install(PLUGIN, 'diffusers')
  stop.abort()
  release.resolve()
  await Promise.all([installing, other])
  expect(state(envs)).toBe(shared ? 'ready' : 'absent')
})

it('reports a page cancellation to an agent following the same install', async () => {
  const started = Promise.withResolvers<void>()
  const { envs, declare } = make({
    brings: async () => {
      started.resolve()
      await new Promise(() => {})
    },
  })
  await declare()
  const page = envs.install(PLUGIN, 'diffusers')
  await started.promise
  const watched: Promise<unknown>[] = []
  const agent = workUnderWay.run(
    { signal: new AbortController().signal, agent: 'agent', file: () => {}, follow: (job) => watched.push(job) },
    () => envs.install(PLUGIN, 'diffusers'),
  )
  const outcome = expect(watched[0]).rejects.toBeInstanceOf(WorkCancelled)
  envs.cancel(PLUGIN, 'diffusers')
  await Promise.all([page, agent, outcome])
  expect(state(envs)).toBe('absent')
})

it('treats removing the Python component during an environment install as cancellation, not a broken environment', async () => {
  const { envs, declare } = make({
    brings: async (what) => {
      if (what === 'python') throw new WorkCancelled()
    },
  })
  await declare()
  await envs.install(PLUGIN, 'diffusers')
  expect(state(envs)).toBe('absent')
  expect(envs.list()[0]).not.toHaveProperty('problem')
})

it('leaves no environment behind when an install is cancelled', async () => {
  let started!: () => void
  const downloading = new Promise<void>((resolve) => (started = resolve))
  const { envs, declare } = make({ hang: true, started: (child) => child.stderr!.once('data', () => started()) })
  await declare()
  const installing = envs.install(PLUGIN, 'diffusers')
  await downloading
  envs.cancel(PLUGIN, 'diffusers')
  await installing
  expect(state(envs)).toBe('absent')
  expect(await readdir(join(home, 'envs', PLUGIN))).toEqual([])
})

it.each(['python', 'uv'] as const)(
  'ends an install that is cancelled while %s is still being fetched, and starts anew when asked',
  async (what) => {
    let waits!: () => void
    const waiting = new Promise<void>((resolve) => (waits = resolve))
    let fetched = false
    const { envs, declare } = make({
      brings: (asked) => {
        if (asked !== what || fetched) return Promise.resolve()
        waits()
        return new Promise<void>(() => {})
      },
    })
    await declare()
    const first = envs.install(PLUGIN, 'diffusers')
    await waiting
    envs.cancel(PLUGIN, 'diffusers')
    fetched = true
    const again = envs.install(PLUGIN, 'diffusers')
    await first
    await again
    expect(state(envs)).toBe('ready')
  },
)

it('says why an install failed in a sentence, with what uv said beside it and in the log', async () => {
  const warned: string[] = []
  const { envs, declare } = make({ fail: [PYPI], warn: (message) => warned.push(message) })
  await declare()
  await envs.install(PLUGIN, 'diffusers').catch(() => undefined)
  const detail = `error: Failed to fetch: \`${PYPI}\`\nCaused by: HTTP status server error (502 Bad Gateway)`
  expect(envs.list()[0]).toMatchObject({ state: 'failed', problem: '下载源暂时出错：稍后重试或换源', detail })
  expect(warned).toEqual([`Python environment ${PLUGIN}/diffusers did not install: ${detail}`])
})

it('stops the install under way and the repair asked for after it when it closes, leaving no uv running and no directory', async () => {
  let started!: () => void
  const downloading = new Promise<void>((resolve) => (started = resolve))
  const { envs, declare } = make({ hang: true, started: (child) => child.stderr!.once('data', () => started()) })
  await declare()
  const installing = envs.install(PLUGIN, 'diffusers')
  await downloading
  const refused = expect(envs.repair(PLUGIN, 'diffusers')).rejects.toThrow('应用正在退出')
  await envs.close()
  expect(children.filter((child) => child.exitCode === null && child.signalCode === null)).toEqual([])
  expect(await readdir(join(home, 'envs', PLUGIN))).toEqual([])
  await installing
  await refused
})

it('deletes the directory of an install that did not finish when it starts', async () => {
  const unfinished = join(home, 'envs', PLUGIN, 'diffusers-0123456789ab')
  await mkdir(join(unfinished, 'bin'), { recursive: true })
  const { declare } = make()
  await declare()
  await expect(readdir(unfinished)).rejects.toThrow(/ENOENT/)
})

/** The index, with `plugins` found in folders of `home` declaring SPEC; each is turned on unless `off`. */
function index(plugins: { id: string; off?: boolean }[]): Contributions {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const { id, ...env } = SPEC
  contributions.rebuild(
    plugins.map((p) => ({
      manifest: {
        schemaVersion: 2,
        id: p.id,
        version: '1.0.0',
        name: p.id,
        engines: { '@picreation/plugin-api': '^0.1.0' },
        contributes: { pythonEnvs: [{ id, ...env }] },
      },
      builtIn: false,
      enabled: !p.off,
      dir: join(home, p.id === PLUGIN ? 'plugin' : p.id),
    })),
  )
  return contributions
}

it('reports each environment’s declared backend and installs only the one requested', async () => {
  const { envs } = make()
  await envs.declare(
    PLUGIN,
    [
      { ...SPEC, backend: 'paint' },
      { ...SPEC, id: 'read', backend: 'scan' },
    ],
    join(home, 'plugin'),
  )
  await envs.install(PLUGIN, 'read')
  expect(envs.list()).toMatchObject([
    { id: 'diffusers', backend: 'paint', state: 'absent' },
    { id: 'read', backend: 'scan', state: 'ready' },
  ])
  expect(envs.info(PLUGIN, 'read')?.backend).toBe('scan')
})

it('declares the environments of a plugin turned off too, so they can still be removed', async () => {
  const { envs } = make()
  await envs.read(index([{ id: PLUGIN, off: true }]))
  expect(envs.list()).toMatchObject([{ plugin: PLUGIN, id: 'diffusers', state: 'absent' }])
})

it('leaves out and logs an environment whose project links out of its plugin, declaring the others', async () => {
  await mkdir(join(home, 'picreation.linked'))
  await symlink(join(home, 'plugin/python'), join(home, 'picreation.linked/python'))
  const warned: string[] = []
  const { envs } = make({ warn: (message) => warned.push(message) })
  await envs.read(index([{ id: 'picreation.linked' }, { id: PLUGIN }]))
  expect(envs.list().map((e) => e.plugin)).toEqual([PLUGIN])
  expect(warned).toEqual([expect.stringContaining('picreation.linked/diffusers')])
})

describe('a derived environment', () => {
  const ADDED = { name: 'abc', requirements: ['imageio>=2'] }
  /** The fixture's environment, installed, and its Python. */
  async function installed(options: Parameters<typeof make>[0] = {}) {
    const made = make(options)
    await made.declare()
    await made.envs.install(PLUGIN, 'diffusers')
    return { ...made, base: made.envs.python(PLUGIN, 'diffusers')! }
  }
  const locks = async () => (await calls()).filter((c) => c.args[0] === 'lock')
  const derivedFiles = async () => (await readdir(join(home, 'envs', PLUGIN))).filter((name) => name.includes('+'))

  it('is locked from the base’s exact pins with the requirements added, and installed by index beside the base', async () => {
    const { envs, base } = await installed()
    expect(await envs.derive(PLUGIN, 'diffusers', ADDED)).toEqual({ added: [{ name: 'imageio', version: '2.37.0' }] })
    const [lock] = await locks()
    for (const line of [`"numpy==2.5.5 ; python_full_version >= '3.12'"`, '"torch==2.14.1+cu130"', '"imageio>=2"'])
      expect(lock!.pyproject).toContain(line)
    // PyPI has a torch 2.14.1 of its own, without CUDA.
    expect(lock!.pyproject).toContain('"torch" = [{ index = "index-1" }]')
    const derived = envs.python(PLUGIN, 'diffusers+abc')!
    const installs = (await pips()).filter((c) => c.args.includes(derived))
    expect(installs.map(indexOf)).toEqual([PYPI, TORCH])
    expect(installs[0]!.requirements).toContain('imageio==2.37.0')
    expect(envs.python(PLUGIN, 'diffusers')).toBe(base)
    expect(envs.list().map((e) => e.id)).toEqual(['diffusers'])
  })

  it('leaves out the base’s pins of the packages named to unpin, so the requirements choose their versions', async () => {
    const { envs } = await installed()
    await envs.derive(PLUGIN, 'diffusers', { name: 'abc', requirements: ['pillow>=12.1'], unpin: ['Pillow'] })
    const [lock] = await locks()
    expect(lock!.pyproject).not.toContain('pillow==12.0.0')
    for (const line of ['"pillow>=12.1"', `"numpy==2.5.5 ; python_full_version >= '3.12'"`, '"torch==2.14.1+cu130"'])
      expect(lock!.pyproject).toContain(line)
  })

  it('is resolved without building a source distribution, as building one runs the package’s own code', async () => {
    const { envs } = await installed()
    await envs.derive(PLUGIN, 'diffusers', ADDED)
    expect((await locks()).map((c) => c.args.includes('--no-build'))).toEqual([true])
  })

  it.each([
    ['the two derived last are kept', [], ['b', 'c']],
    ['one a server still runs from is kept too', ['a'], ['a', 'b', 'c']],
  ])('drops the third derived environment, with its files: %s', async (_, keep, kept) => {
    const { envs } = await installed()
    for (const name of ['a', 'b']) await envs.derive(PLUGIN, 'diffusers', { ...ADDED, name })
    await envs.derive(PLUGIN, 'diffusers', { ...ADDED, name: 'c', keep })
    expect(['a', 'b', 'c'].filter((name) => envs.info(PLUGIN, `diffusers+${name}`))).toEqual(kept)
    const names = new Set((await derivedFiles()).map((file) => /^diffusers\+([a-z])/.exec(file)?.[1]))
    expect([...names].sort()).toEqual(kept)
  })

  it('is refused with uv’s reason when the requirements cannot be resolved with the base’s pins, and nothing is built', async () => {
    const reason = 'Because you require torch==2.0.0 and torch==2.14.1+cu130, we can conclude that your requirements are unsatisfiable.'
    const { envs, base } = await installed({ conflict: reason })
    const before = (await pips()).length
    expect(await envs.derive(PLUGIN, 'diffusers', { name: 'abc', requirements: ['torch==2.0.0'] })).toEqual({
      conflict: expect.stringContaining(reason) as unknown,
    })
    expect(await pips()).toHaveLength(before)
    expect(envs.info(PLUGIN, 'diffusers+abc')).toBeUndefined()
    expect(await derivedFiles()).toEqual([])
    expect(envs.python(PLUGIN, 'diffusers')).toBe(base)
  })

  it('is resolved from each mirror in turn and locked against the canonical index', async () => {
    const [first, second] = ['https://one.example/simple', 'https://two.example/simple']
    const { envs } = await installed({ mirrors: [first!, second!], fail: [first!] })
    await envs.derive(PLUGIN, 'diffusers', ADDED)
    const resolved = (await locks()).map((c) => /^name = "pypi"\nurl = "(.+)"$/m.exec(c.pyproject!)?.[1])
    expect(resolved).toEqual([first, second])
    const lock = await readFile(join(home, 'envs', PLUGIN, 'diffusers+abc', 'uv.lock'), 'utf8')
    expect(lock).toContain(`registry = "${PYPI}"`)
    expect(lock).not.toContain(second)
  })

  it('is kept across a restart without being resolved again', async () => {
    const { envs } = await installed()
    await envs.derive(PLUGIN, 'diffusers', ADDED)
    const derived = envs.python(PLUGIN, 'diffusers+abc')
    const again = make()
    await again.declare()
    expect(again.envs.python(PLUGIN, 'diffusers+abc')).toBe(derived)
    await again.envs.derive(PLUGIN, 'diffusers', ADDED)
    expect(await locks()).toHaveLength(1)
  })

  it('is dropped once the base is built from another lock, as it pins what the base had', async () => {
    const { envs, declare } = await installed()
    await envs.derive(PLUGIN, 'diffusers', ADDED)
    await appendFile(join(home, 'plugin/python/uv.lock'), '\n')
    await declare()
    await envs.install(PLUGIN, 'diffusers')
    expect(envs.info(PLUGIN, 'diffusers+abc')).toBeUndefined()
    expect(await derivedFiles()).toEqual([])
  })
})
