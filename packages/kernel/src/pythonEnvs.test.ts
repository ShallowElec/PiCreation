import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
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

interface Call {
  args: string[]
  env: Record<string, string>
  requirements?: string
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
    /** The version of the app's Python, 3.12.7 unless given. */
    version?: string
    started?: (child: ChildProcess) => void
    changed?: (list: EnvInfo[]) => void
    warn?: (message: string) => void
  } = {},
) {
  const envs = new PythonEnvs({
    root: join(home, 'envs'),
    cache: join(home, 'uv-cache'),
    python: async () => ({ path: python, version: options.version ?? '3.12.7' }),
    uv: async () => 'uv',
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
  await envs.install(PLUGIN, 'diffusers')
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
