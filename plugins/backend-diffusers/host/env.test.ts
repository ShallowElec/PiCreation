import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ComponentId } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flavourFor, PythonEnv, SyncProgress, type Gpu } from './env.ts'

/**
 * A uv that writes what it was asked and where to, fills its cache (with a folder that cannot be emptied when
 * FAKE_UV_LOCK_CACHE is set, as a virus scanner holding a file would leave it), says what it downloads as uv does, and
 * exits with FAKE_UV_EXIT, saying why as uv does.
 */
const FAKE_UV = `#!/usr/bin/env node
const fs = require('node:fs')
const { UV_PROJECT_ENVIRONMENT: env, UV_CACHE_DIR: cache, FAKE_UV_EXIT: exit } = process.env
const { UV_PYTHON_PREFERENCE: preference, UV_PYTHON_INSTALL_DIR: pythons } = process.env
fs.writeFileSync(process.env.FAKE_UV_ASKED, JSON.stringify({ args: process.argv.slice(2), env, cache, preference, pythons }))
fs.mkdirSync(cache + '/held', { recursive: true })
fs.writeFileSync(cache + '/held/torch.whl', '')
if (process.env.FAKE_UV_LOCK_CACHE) fs.chmodSync(cache + '/held', 0o555)
process.stderr.write('Downloading torch (528.9MiB)\\n Downloading torch\\n')
if (exit) process.stderr.write('error: No interpreter found for Python 3.12\\n  Caused by: no network\\n')
else process.stderr.write('Installed 71 packages in 237ms\\n')
process.exit(Number(exit ?? 0))
`

let dir = ''
let asked = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-env-'))
  asked = join(dir, 'asked.json')
  await mkdir(join(dir, 'python'))
  await writeFile(join(dir, 'python', 'uv.lock'), 'version = 1\n')
  await writeFile(join(dir, 'uv'), FAKE_UV)
  await chmod(join(dir, 'uv'), 0o755)
  process.env['FAKE_UV_ASKED'] = asked
})
afterEach(async () => {
  delete process.env['FAKE_UV_EXIT']
  delete process.env['FAKE_UV_LOCK_CACHE']
  await chmod(join(dir, 'data', 'uv-cache', 'held'), 0o755).catch(() => undefined)
  await rm(dir, { recursive: true, force: true })
})

const NO_COMPONENTS = { need: () => Promise.reject(new Error('not needed')), env: () => Promise.resolve({}) }
const ADA: Gpu = { major: 8, minor: 9, driver: '620.73.04' }

async function environment(gpu: Gpu | null = ADA, changed = () => Promise.resolve()): Promise<PythonEnv> {
  const env = new PythonEnv(join(dir, 'data'), join(dir, 'python'), {
    components: {
      need: (id: ComponentId) => Promise.resolve(id === 'uv' ? join(dir, 'uv') : '/usr/bin/python3'),
      env: () => Promise.resolve({}),
    },
    log: () => {},
    gpu: () => Promise.resolve(gpu),
    changed,
  })
  await mkdir(join(dir, 'data', 'env'), { recursive: true })
  await env.start()
  return env
}

/** Installs and waits until the item is no longer downloading. */
async function install(env: PythonEnv) {
  await new Promise<void>((resolve) => {
    env.onChange(() => env.state().items[0]?.state !== 'downloading' && resolve())
    env.download('engine:diffusers')
  })
  return env.state().items[0]!
}

describe('the PyTorch build for a GPU', () => {
  it.each<[string, Gpu | null, string, string]>([
    ['an RTX 4090 on a current driver', ADA, 'linux', 'cu130'],
    ['an RTX 3090 on a 570 driver', { major: 8, minor: 6, driver: '570.86.16' }, 'linux', 'cu126'],
    ['a GTX 1080 on a current driver', { major: 6, minor: 1, driver: '580.95.05' }, 'linux', 'cu126'],
    ['an RTX 5090 on a 570 driver', { major: 12, minor: 0, driver: '570.86.16' }, 'linux', '显卡驱动 570.86.16 太旧'],
    ['a GPU on a 470 driver', { major: 7, minor: 5, driver: '470.256.02' }, 'win32', '显卡驱动 470.256.02 太旧'],
    ['no NVIDIA GPU', null, 'linux', '没有找到 NVIDIA 显卡'],
    ['a Mac', null, 'darwin', '只支持 Linux 和 Windows'],
  ])('is right for %s', (_, gpu, platform, expected) => {
    const found = flavourFor(gpu, platform)
    expect('flavour' in found ? found.flavour : found.problem).toContain(expected)
  })
})

describe('the Python environment', () => {
  it('counts the bytes uv says it downloaded', () => {
    const progress = new SyncProgress()
    for (const line of ['Downloading torch (300MiB)', 'Downloading triton (100MiB)', ' Downloading torch']) progress.line(line)
    expect(progress.fraction).toBeCloseTo(0.05 + 0.9 * 0.75)
  })

  it('installs the locked packages with the build for the GPU into the data folder, then offers its Python', async () => {
    const env = await environment()
    expect(env.python()).toBeNull()
    expect(await install(env)).toMatchObject({ state: 'installed', active: true })
    const { args, env: target } = JSON.parse(await readFile(asked, 'utf8')) as { args: string[]; env: string }
    expect(args.join(' ')).toContain('sync --frozen --no-dev --extra cu130')
    expect(target).toBe(join(dir, 'data', 'env'))
    expect(env.python()).toContain(join(dir, 'data', 'env'))
  })

  it('asks uv for a Python every locked package has wheels for, one it keeps in the data folder, never the machine’s', async () => {
    await install(await environment())
    const { args, preference, pythons } = JSON.parse(await readFile(asked, 'utf8')) as {
      args: string[]
      preference: string
      pythons: string
    }
    expect(args.slice(args.indexOf('--python'), args.indexOf('--python') + 2)).toEqual(['--python', '3.12'])
    expect([preference, pythons]).toEqual(['only-managed', join(dir, 'data', 'python')])
  })

  it('counts as installed when its download cache cannot be deleted', async () => {
    process.env['FAKE_UV_LOCK_CACHE'] = '1'
    const env = await environment()
    expect(await install(env)).toMatchObject({ state: 'installed' })
    expect(env.python()).not.toBeNull()
  })

  it('downloads into a cache of its own in the data folder and deletes it once installed', async () => {
    await install(await environment())
    const { cache } = JSON.parse(await readFile(asked, 'utf8')) as { cache: string }
    expect(cache).toBe(join(dir, 'data', 'uv-cache'))
    await expect(access(cache)).rejects.toThrow()
  })

  it('says why uv failed, and offers no Python', async () => {
    process.env['FAKE_UV_EXIT'] = '2'
    const env = await environment()
    expect(await install(env)).toMatchObject({
      state: 'failed',
      problem: 'uv 安装失败：error: No interpreter found for Python 3.12 Caused by: no network',
    })
    expect(env.python()).toBeNull()
  })

  it('says the environment cannot be used when its record is damaged', async () => {
    await mkdir(join(dir, 'data', 'env'), { recursive: true })
    await writeFile(join(dir, 'data', 'env', 'picreation.json'), '{ not json')
    const env = await environment()
    expect(env.state().items[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('运行环境的记录无法读取') })
    expect(env.python()).toBeNull()
  })

  it('deletes the environment only once the server running from it has stopped', async () => {
    let present: boolean[] = []
    let env: PythonEnv | null = null
    env = await environment(ADA, async () => {
      present.push(
        env?.python() === null,
        await access(join(dir, 'data', 'env')).then(
          () => true,
          () => false,
        ),
      )
    })
    await install(env)
    present = []
    await env.remove('engine:diffusers')
    expect(present).toEqual([true, true])
    await expect(access(join(dir, 'data', 'env'))).rejects.toThrow()
    expect(env.state().items[0]?.state).toBe('available')
  })

  it('refuses to install without a GPU it runs on', async () => {
    const env = await environment(null)
    expect((await install(env)).problem).toContain('没有找到 NVIDIA 显卡')
  })

  it('tells its listeners what is installed once it has read it, as after a restart', async () => {
    await install(await environment())
    const env = new PythonEnv(join(dir, 'data'), join(dir, 'python'), {
      components: NO_COMPONENTS,
      log: () => {},
      changed: () => Promise.resolve(),
    })
    const seen: string[] = []
    env.onChange(() => seen.push(env.state().items[0]!.state))
    await env.start()
    expect(seen).toEqual(['installed'])
  })

  it('shows an update, and offers no Python until it is updated, once the plugin comes with a newer lock', async () => {
    await install(await environment())
    await writeFile(join(dir, 'python', 'uv.lock'), 'version = 2\n')
    const env = await environment()
    expect(env.state().items[0]?.state).toBe('update')
    expect(env.python()).toBeNull()
  })
})
