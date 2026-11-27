import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Manifest } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import type { ComponentInfo } from './shared/api'
import { Components, pluginRuntime, type ComponentPlugins } from './components'
import { Contributions } from './contributions'
import type { NetRequest, Progress } from './net/service'
import { pickWheel, uvAsset, type Machine, type RuntimeNet } from './runtimes'

/** The index with the app's manifest and plugin `acme.ffmpeg`, which declares ffmpeg while `on`. */
function index(on = true): Contributions {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const components = [{ id: 'ffmpeg', name: 'FFmpeg', purpose: '转换视频格式。' }]
  const manifest: Manifest = {
    schemaVersion: 2,
    id: 'acme.ffmpeg',
    version: '1.0.0',
    name: 'FFmpeg 工具',
    engines: { '@picreation/plugin-api': '^0.5.0' },
    contributes: { components },
  }
  contributions.rebuild([{ manifest, builtIn: false, enabled: on }])
  return contributions
}
/** The plugins of `contributions`, each done starting once `settled` resolves: at once unless given. */
const pluginsOf = (contributions: Contributions, settled = async () => {}): ComponentPlugins => ({
  declared: () => contributions.list('components', { enabled: true }),
  settled,
})
const appOnly = pluginsOf(new Contributions(APP_MANIFEST, () => {}))

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-components-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** The programs run on a fake machine, each with the variables it was given. */
let ran: { command: string; env?: Record<string, string> }[]
beforeEach(() => {
  ran = []
})

/** A machine with these files (and what some of them hold) and these programs' answers; nothing else is there. */
const machine = (
  files: string[],
  answers: Record<string, string>,
  env: Record<string, string> = {},
  platform = 'linux',
  texts: Record<string, string> = {},
): Machine => ({
  platform: platform as NodeJS.Platform,
  arch: 'x64',
  env: { PATH: '/usr/bin', ...env },
  run: async (command, args, options) => {
    const line = [command, ...args].join(' ')
    ran.push({ command: line, ...(options?.env ? { env: options.env } : {}) })
    return answers[line] ?? null
  },
  contains: async (path, text) => texts[path]?.includes(text) ?? false,
  // Only the test's own folder is looked at for real, never this machine's CUDA or Python.
  exists: async (path) =>
    files.includes(path) ||
    (path.startsWith(root) &&
      access(path).then(
        () => true,
        () => false,
      )),
})

/**
 * A network that answers these URLs with these JSON bodies or texts from the origin, gives processes `env`, and hands
 * each download to `download`; any other request fails, as it would offline.
 */
const fakeNet = (
  answers: Record<string, unknown> = {},
  options: { env?: Record<string, Record<string, string>>; download?: RuntimeNet['download'] } = {},
): RuntimeNet => {
  const answer = (url: string, init?: { mirrors?: boolean }) => {
    // Release metadata carries the hashes that vouch for a mirror's bytes, so it must never come from one.
    if (init?.mirrors) throw new Error(`${url} asked through mirrors`)
    if (!(url in answers)) throw new Error(`${url} is not reachable`)
    return answers[url]
  }
  return {
    json: async <T>(url: string, init?: { mirrors?: boolean }) => answer(url, init) as T,
    fetch: async (url, init) => new Response(String(answer(url, init))),
    env: async (upstreams) => Object.assign({}, ...upstreams.map((id) => options.env?.[id] ?? {})) as Record<string, string>,
    download: options.download ?? (() => Promise.reject(new Error('offline'))),
  }
}

/** nvidia-smi's answer on a machine with one NVIDIA GPU and a driver of this version. */
const driver = (version: string) => ({
  'nvidia-smi --query-gpu=index,uuid,name,compute_cap,driver_version,memory.total,memory.used --format=csv,noheader,nounits': `0, GPU-1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, ${version}, 16376, 1024\n`,
})

async function states(m: Machine): Promise<Record<string, Pick<ComponentInfo, 'state' | 'path'>>> {
  const components = new Components(root, fakeNet(), () => {}, appOnly, m)
  await components.detect()
  return Object.fromEntries(components.list().map((c) => [c.id, { state: c.state, ...(c.path ? { path: c.path } : {}) }]))
}

describe('Components', () => {
  it.each<[string, Machine, string, Pick<ComponentInfo, 'state' | 'path'>]>([
    ['uv on PATH', machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7 (x)' }), 'uv', { state: 'system', path: '/usr/bin/uv' }],
    ['no uv', machine([], {}), 'uv', { state: 'missing' }],
    [
      'a Python that uv finds',
      machine(['/usr/bin/uv'], {
        '/usr/bin/uv --version': 'uv 0.9.7',
        '/usr/bin/uv python find --system >=3.10': '/py/bin/python3.13\n',
        '/py/bin/python3.13 --version': 'Python 3.13.9',
      }),
      'python',
      { state: 'system', path: '/py/bin/python3.13' },
    ],
    [
      'only a virtual environment’s python3 on PATH',
      machine(
        ['/proj/.venv/bin/python3', '/proj/.venv/pyvenv.cfg'],
        { '/proj/.venv/bin/python3 --version': 'Python 3.12.3' },
        { PATH: '/proj/.venv/bin' },
      ),
      'python',
      { state: 'missing' },
    ],
    ['a python3 too old', machine(['/usr/bin/python3'], { '/usr/bin/python3 --version': 'Python 3.8.10' }), 'python', { state: 'missing' }],
    [
      'cuBLASLt in the loader cache',
      machine([], { ...driver('590.48.01'), 'ldconfig -p': '\tlibcublasLt.so.13 (libc6,x86-64) => /opt/cuda/lib64/libcublasLt.so.13\n' }),
      'cuda-13',
      { state: 'system', path: '/opt/cuda/lib64' },
    ],
    [
      'cuBLASLt of another major only',
      machine(['/usr/local/cuda/lib64/libcublasLt.so.12'], driver('590.48.01')),
      'cuda-13',
      { state: 'missing' },
    ],
    [
      'cuDNN built for CUDA 12',
      machine(['/usr/lib/libcudnn.so.9'], driver('590.48.01'), {}, 'linux', { '/usr/lib/libcudnn_adv.so.9': 'libcublasLt.so.12' }),
      'cudnn-12',
      { state: 'system', path: '/usr/lib' },
    ],
    [
      'cuDNN built for CUDA 13, for CUDA 12',
      machine(['/usr/lib/libcudnn.so.9'], driver('590.48.01'), {}, 'linux', { '/usr/lib/libcudnn_adv.so.9': 'libcublasLt.so.13' }),
      'cudnn-12',
      { state: 'missing' },
    ],
    ['no NVIDIA driver, for CUDA', machine([], {}), 'cuda-12', { state: 'unavailable' }],
    ['a driver too old for CUDA 13', machine([], driver('550.54.14')), 'cudnn-13', { state: 'unavailable' }],
    [
      'cuBLASLt under CUDA_PATH_V12_8 on Windows',
      machine(['C:\\cuda/bin/cublasLt64_12.dll'], driver('560.94'), { CUDA_PATH_V12_8: 'C:\\cuda' }, 'win32'),
      'cuda-12',
      { state: 'system', path: 'C:\\cuda/bin' },
    ],
    [
      'the CUDA runtime under CUDA_PATH on Windows',
      machine(['C:\\cuda/bin/cudart64_12.dll'], driver('560.94'), { CUDA_PATH: 'C:\\cuda' }, 'win32'),
      'cudart-12',
      { state: 'system', path: 'C:\\cuda/bin' },
    ],
  ])('finds %s', async (_, m, id, expected) => {
    expect((await states(m))[id]).toEqual(expected)
  })

  it('gives what it found on the machine without downloading anything', async () => {
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' }))
    expect(await components.need('uv')).toBe('/usr/bin/uv')
  })

  it('downloads its own Python when the one on the machine is of another version than asked for', async () => {
    const own = join(root, 'python/cpython-3.12.7-linux-x86_64-gnu/bin/python3')
    const m = machine(['/usr/bin/uv'], {
      '/usr/bin/uv --version': 'uv 0.9.7',
      '/usr/bin/uv python find --system >=3.10': '/usr/bin/python3.14\n',
      '/usr/bin/python3.14 --version': 'Python 3.14.10',
      [`${own} --version`]: 'Python 3.12.7',
    })
    const install = `/usr/bin/uv python install 3.12 --install-dir ${join(root, 'python')} --no-bin`
    const answer = m.run
    m.run = async (command, args, options) => {
      if ([command, ...args].join(' ') !== install) return answer(command, args, options)
      await mkdir(dirname(own), { recursive: true })
      await writeFile(own, '')
      return ''
    }
    const components = new Components(root, fakeNet(), () => {}, appOnly, m)
    const python = await components.found('python', (found) => !!found.version?.startsWith('3.12.'))
    expect(python).toEqual({ path: own, version: '3.12.7' })
  })

  it('asks the driver again when it looks again, so an updated driver counts', async () => {
    const answers: Record<string, string> = driver('570.86.10')
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine([], answers))
    await components.detect()
    expect(components.list().find((c) => c.id === 'cuda-13')?.state).toBe('unavailable')
    Object.assign(answers, driver('580.95.05'))
    await components.detect()
    expect(components.list().find((c) => c.id === 'cuda-13')?.state).toBe('missing')
  })

  it('removes only what it downloaded', async () => {
    await mkdir(join(root, 'uv', '0.13.9'), { recursive: true })
    await writeFile(join(root, 'uv', '0.13.9', 'uv'), '')
    const m = machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' })
    const components = new Components(root, fakeNet(), () => {}, appOnly, m)
    await components.detect()
    expect(components.list()[0]).toMatchObject({ state: 'installed', path: join(root, 'uv', '0.13.9', 'uv') })
    await components.remove('uv')
    expect(components.list()[0]).toMatchObject({ state: 'system', path: '/usr/bin/uv' })
  })

  const UV_RELEASES = 'https://api.github.com/repos/astral-sh/uv/releases/latest'
  const UV_ASSET = 'uv-x86_64-unknown-linux-gnu.tar.gz'
  const UV_URL = `https://github.com/astral-sh/uv/releases/download/0.13.9/${UV_ASSET}`
  const SHA = 'ab'.repeat(32)
  const release = (asset: Record<string, unknown>, ...more: Record<string, unknown>[]) => ({
    tag_name: '0.13.9',
    assets: [{ name: UV_ASSET, browser_download_url: UV_URL, size: 100, ...asset }, ...more],
  })

  it.each([
    ['in the release', { [UV_RELEASES]: release({ digest: `sha256:${SHA}` }) }],
    [
      'beside it',
      {
        [UV_RELEASES]: release({}, { name: `${UV_ASSET}.sha256`, browser_download_url: `${UV_URL}.sha256`, size: 1 }),
        [`${UV_URL}.sha256`]: `${SHA}  ${UV_ASSET}\n`,
      },
    ],
  ])('downloads uv from its GitHub URL with the checksum given %s', async (_, answers) => {
    const asked: (NetRequest & { target: string })[] = []
    const net = fakeNet(answers, {
      download: async (request) => {
        asked.push(request)
        throw new Error('stopped here')
      },
    })
    await new Components(root, net, () => {}, appOnly, machine([], {})).install('uv')
    expect(asked).toEqual([{ urls: [UV_URL], target: join(root, 'uv', '.downloads', UV_ASSET), size: 100, sha256: SHA }])
  })

  it('reports the fraction, speed and time left that the network measures', async () => {
    let reported!: () => void
    const midway = new Promise<void>((resolve) => (reported = resolve))
    let finish!: () => void
    const net = fakeNet(
      { [UV_RELEASES]: release({ digest: `sha256:${SHA}` }) },
      {
        download: (_request, _signal, progress: (p: Progress) => void) => {
          progress({ bytes: 25, total: 100, bytesPerSecond: 50, etaSeconds: 1.5 })
          reported()
          return new Promise((_, reject) => (finish = () => reject(new Error('stopped here'))))
        },
      },
    )
    const components = new Components(root, net, () => {}, appOnly, machine([], {}))
    const installing = components.install('uv')
    await midway
    expect(components.list()[0]?.progress).toEqual({ fraction: 0.25, bytesPerSecond: 50, etaSeconds: 1.5 })
    finish()
    await installing
  })

  it('installs Python with the variables the network gives its downloads', async () => {
    const mirror = { UV_PYTHON_INSTALL_MIRROR: 'https://mirror.example/python-build-standalone' }
    const net = fakeNet({}, { env: { 'python-build-standalone': mirror } })
    await new Components(root, net, () => {}, appOnly, machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' })).install('python')
    expect(ran.find((r) => r.command.startsWith('/usr/bin/uv python install'))?.env).toEqual(mirror)
  })
})

/**
 * A plugin's ffmpeg as its process answers for it: found nowhere on the machine, and in the plugin's data folder once
 * installed, or at `path` when given.
 */
function ffmpeg(path = '/data/acme.ffmpeg/ffmpeg'): ReturnType<typeof pluginRuntime> {
  let installed = false
  return pluginRuntime(async (method, options) => {
    if (method === 'ours') return installed ? { path, version: '7.1' } : null
    if (method === 'install') {
      options?.progress?.('progress', { bytes: 50, total: 100 })
      installed = true
    }
    if (method === 'remove') installed = false
    return null
  })
}

describe('Components from plugins', () => {
  const offline = machine([], {})

  it('a plugin component is listed with its owner', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('ffmpeg', 'acme.ffmpeg', ffmpeg())
    await components.detect()
    const listed = components.list()
    expect(listed.find((c) => c.id === 'uv')?.owner).toBe('picreation.app')
    expect(listed.at(-1)).toEqual({ id: 'ffmpeg', owner: 'acme.ffmpeg', name: 'FFmpeg', purpose: '转换视频格式。', state: 'missing' })
  })

  it('need reaches a plugin component, which installs through its plugin', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('ffmpeg', 'acme.ffmpeg', ffmpeg())
    expect(await components.need('ffmpeg')).toBe('/data/acme.ffmpeg/ffmpeg')
    expect(components.list().at(-1)).toMatchObject({ state: 'installed', version: '7.1' })
  })

  it('a plugin component whose path is not a full one is not given', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('ffmpeg', 'acme.ffmpeg', ffmpeg('ffmpeg'))
    await expect(components.need('ffmpeg')).rejects.toThrow('插件对 ours 的回答不对')
  })

  it('built-in ids cannot be shadowed', () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    expect(() => components.register('uv', 'acme.ffmpeg', ffmpeg())).toThrow('组件「uv」由应用提供，插件不能替换')
    expect(components.list().find((c) => c.id === 'uv')?.owner).toBe('picreation.app')
  })

  it('undeclared ids are refused', () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    expect(() => components.register('ffmpeg', 'acme.other', ffmpeg())).toThrow('插件 acme.other 的清单没有声明组件「ffmpeg」')
    expect(() => components.register('sox', 'acme.ffmpeg', ffmpeg())).toThrow('插件 acme.ffmpeg 的清单没有声明组件「sox」')
  })

  it('a removed provider makes need fail', async () => {
    let contributions = index()
    const plugins = { ...appOnly, declared: () => contributions.list('components', { enabled: true }) }
    const components = new Components(root, fakeNet(), () => {}, plugins, offline)
    components.register('ffmpeg', 'acme.ffmpeg', ffmpeg())
    contributions = index(false)
    components.unregister('acme.ffmpeg')
    expect(components.list().map((c) => c.id)).not.toContain('ffmpeg')
    await expect(components.need('ffmpeg')).rejects.toThrow('缺少提供组件「ffmpeg」的插件')
  })

  it('need waits for a plugin that is starting to provide its component', async () => {
    const starting = pluginsOf(index(), () => new Promise(() => {}))
    const components = new Components(root, fakeNet(), () => {}, starting, offline)
    const path = components.need('ffmpeg')
    components.register('ffmpeg', 'acme.ffmpeg', ffmpeg())
    expect(await path).toBe('/data/acme.ffmpeg/ffmpeg')
  })

  it('need fails once the plugin has started without providing its component', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    await expect(components.need('ffmpeg')).rejects.toThrow('提供组件「ffmpeg」的插件 acme.ffmpeg 没有在运行')
  })

  const FFMPEG = { id: 'ffmpeg', owner: 'acme.ffmpeg', name: 'FFmpeg', purpose: '转换视频格式。' }

  /**
   * A component whose plugin answers `ours` with `answer.ours` as it is at each look, and nothing else; the methods it
   * is asked go into `asked`.
   */
  function answering(answer: { ours: unknown }, asked: string[] = []): Components {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register(
      'ffmpeg',
      'acme.ffmpeg',
      pluginRuntime(async (method) => {
        asked.push(method)
        return method === 'ours' ? answer.ours : null
      }),
    )
    return components
  }

  it('a look that fails, then succeeds, leaves no problem behind', async () => {
    const answer: { ours: unknown } = { ours: 'not a place' }
    const components = answering(answer)
    await components.detect()
    answer.ours = null
    await components.detect()
    expect(components.list().at(-1)).toEqual({ ...FFMPEG, state: 'missing' })
  })

  it('a look that fails forgets what an earlier one found, and says why', async () => {
    const answer: { ours: unknown } = { ours: { path: '/data/acme.ffmpeg/ffmpeg' } }
    const components = answering(answer)
    await components.detect()
    answer.ours = 'ffmpeg'
    await components.detect()
    expect(components.list().at(-1)).toEqual({ ...FFMPEG, state: 'missing', problem: expect.stringContaining('插件对 ours 的回答不对') })
  })

  it('need after a look that fails says why and does not download it again', async () => {
    const answer: { ours: unknown } = { ours: { path: '/data/acme.ffmpeg/ffmpeg' } }
    const asked: string[] = []
    const components = answering(answer, asked)
    await components.detect()
    answer.ours = 'ffmpeg'
    await components.detect()
    await expect(components.need('ffmpeg')).rejects.toThrow('插件对 ours 的回答不对')
    expect(asked).not.toContain('install')
  })
})

describe('uvAsset', () => {
  it.each([
    ['linux', 'x64', 'uv-x86_64-unknown-linux-gnu.tar.gz'],
    ['linux', 'arm64', 'uv-aarch64-unknown-linux-gnu.tar.gz'],
    ['win32', 'x64', 'uv-x86_64-pc-windows-msvc.zip'],
    ['darwin', 'arm64', 'uv-aarch64-apple-darwin.tar.gz'],
    ['linux', 'ia32', null],
    ['freebsd', 'x64', null],
  ])('picks the uv build for %s on %s', (platform, arch, asset) => {
    expect(uvAsset(platform, arch)).toBe(asset)
  })
})

describe('pickWheel', () => {
  const file = (filename: string) => ({ filename, url: `https://files/${filename}`, size: 1, digests: { sha256: 'a' } })
  const releases = {
    '13.8.0.4': [file('nvidia_cublas-13.8.0.4-py3-none-manylinux_2_27_x86_64.whl'), file('nvidia_cublas-13.8.0.4-py3-none-win_amd64.whl')],
    '13.10.1.6': [file('nvidia_cublas-13.10.1.6-py3-none-manylinux1_x86_64.manylinux_2_5_x86_64.whl')],
    '13.11.0.1rc1': [file('nvidia_cublas-13.11.0.1rc1-py3-none-win_amd64.whl')],
  }

  it.each([
    ['linux', 'x64', '13.10.1.6'],
    ['win32', 'x64', '13.8.0.4'],
    ['linux', 'arm64', null],
    ['darwin', 'arm64', null],
  ])('takes the newest released wheel for %s on %s', (platform, arch, version) => {
    expect(pickWheel(releases, platform, arch)?.version ?? null).toBe(version)
  })
})
