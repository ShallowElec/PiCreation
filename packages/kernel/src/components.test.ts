import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Manifest } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import type { ComponentInfo } from './shared/api'
import { Components, pluginRuntime, type ComponentPlugins } from './components'
import { runCompute, type TurnLimits } from './computeTarget'
import { computeScope } from './tools/compute'
import { Contributions } from './contributions'
import { HttpError } from './download'
import { WorkCancelled } from './downloadWork'
import type { NetRequest, Progress } from './net/service'
import { ffmpegAsset, pickWheel, uvAsset, type Machine, type RuntimeNet } from './runtimes'
import { worded } from './shared/reason'
import { ZipWriter } from './zip'

/** The index with the app's manifest and plugin `acme.sox`, which declares SoX while `on`. */
function index(on = true): Contributions {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const components = [{ id: 'sox', name: 'SoX', purpose: '转换音频格式。' }]
  const manifest: Manifest = {
    schemaVersion: 2,
    id: 'acme.sox',
    version: '1.0.0',
    name: 'SoX 工具',
    engines: { '@picreation/plugin-api': '^0.7.0' },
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

type Tried = Awaited<ReturnType<RuntimeNet['envsToTry']>>
const ORIGIN: Tried[number] = { source: { id: 'origin', name: '官方' }, env: {} }

/**
 * A network that answers these URLs with these JSON bodies or texts from the origin, gives a process the sources of
 * `envs` for each upstream (the origin alone for any other), and hands each download to `download`; any other request
 * fails, as it would offline.
 */
const fakeNet = (
  answers: Record<string, unknown> = {},
  options: { envs?: Record<string, Tried>; download?: RuntimeNet['download'] } = {},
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
    envsToTry: async (upstream) => options.envs?.[upstream] ?? [ORIGIN],
    download: options.download ?? (() => Promise.reject(new Error('offline'))),
  }
}

/** nvidia-smi's answer on a machine with one NVIDIA GPU and a driver of this version. */
const driver = (version: string) => ({
  'nvidia-smi --query-gpu=index,uuid,name,compute_cap,driver_version,memory.total,memory.used --format=csv,noheader,nounits': `0, GPU-1, NVIDIA GeForce RTX 4090 Laptop GPU, 8.9, ${version}, 16376, 1024\n`,
})

async function states(m: Machine, shippedFfmpeg?: string): Promise<Record<string, Pick<ComponentInfo, 'state' | 'path'>>> {
  const components = new Components(root, fakeNet(), () => {}, appOnly, m, undefined, undefined, shippedFfmpeg)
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
    [
      'cuBLASLt in the loader cache with no NVIDIA driver to run it',
      machine([], { 'ldconfig -p': '\tlibcublasLt.so.13 (libc6,x86-64) => /usr/lib/libcublasLt.so.13\n' }),
      'cuda-13',
      { state: 'unavailable', path: '/usr/lib' },
    ],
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

  it('tells what is present without downloading what is not', async () => {
    // Nothing can be downloaded over this network, so one that tried would fail.
    const present = (m: Machine) => new Components(root, fakeNet(), () => {}, appOnly, m).present('uv')
    expect(await present(machine([], {}))).toBeNull()
    expect(await present(machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' }))).toMatchObject({ path: '/usr/bin/uv' })
  })

  it.each<[string, (components: Components) => Promise<unknown>]>([
    ['need', (c) => c.need('uv')],
    ['present', (c) => c.present('uv')],
    ['found', (c) => c.found('python')],
    ['a locked Python', (c) => c.python('3.11')],
    ['install', (c) => c.install('uv')],
  ])('on a server’s project kernel, lists none and refuses %s without looking on the machine', async (_, ask) => {
    const m = machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' })
    const components = new Components(root, fakeNet(), () => {}, appOnly, m, undefined, '服务器的运行环境由所有者管理')
    expect(components.list()).toEqual([])
    await expect(ask(components)).rejects.toMatchObject({ code: 'unavailable', message: '服务器的运行环境由所有者管理' })
    expect(ran).toEqual([])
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
    const python = await components.python('3.12')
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

  it.each([
    ['without an NVIDIA driver', machine([], {}), undefined],
    ['with a driver too old', machine([], driver('550.54.14')), 'https://www.nvidia.com/drivers'],
  ])('links a CUDA library it cannot use to the driver page only with an NVIDIA driver: %s', async (_, m, link) => {
    const components = new Components(root, fakeNet(), () => {}, appOnly, m)
    await components.detect()
    expect(components.list().find((c) => c.id === 'cudnn-13')?.link).toBe(link)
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

  it('tells the bytes its own download takes on disk, and none once it is removed', async () => {
    await mkdir(join(root, 'uv', '0.13.9'), { recursive: true })
    await writeFile(join(root, 'uv', '0.13.9', 'uv'), Buffer.alloc(1000))
    await writeFile(join(root, 'uv', '0.13.9', 'uvx'), Buffer.alloc(234))
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' }))
    await components.detect()
    expect(components.list()[0]).toMatchObject({ state: 'installed', disk: 1234 })
    await components.remove('uv')
    expect(components.list()[0]).not.toHaveProperty('disk')
  })

  it.each([
    ['looking again', (c: Components) => c.detect()],
    ['installing it', (c: Components) => c.install('python')],
  ])('keeps a runtime whose size cannot be read installed and usable after %s', async (_, act) => {
    const python = join(root, 'python', 'cpython-3.12.0-linux-x86_64-gnu', 'bin', 'python3')
    await mkdir(dirname(python), { recursive: true })
    await writeFile(python, '')
    // Reading the size fails on a folder that cannot be read, as for any user but root.
    const locked = join(root, 'python', 'locked')
    await mkdir(locked, { mode: 0o000 })
    try {
      const m = machine(['/usr/bin/uv'], {
        '/usr/bin/uv --version': 'uv 0.9.7',
        [`/usr/bin/uv python install 3.12 --install-dir ${join(root, 'python')} --no-bin`]: '',
        [`${python} --version`]: 'Python 3.12.0',
      })
      const components = new Components(root, fakeNet(), () => {}, appOnly, m)
      await act(components)
      const listed = components.list().find((c) => c.id === 'python')
      expect(listed).toMatchObject({ state: 'installed' })
      expect(listed).not.toHaveProperty('problem')
      expect(await components.need('python')).toBe(python)
    } finally {
      await chmod(locked, 0o755)
    }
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
    await expect(new Components(root, net, () => {}, appOnly, machine([], {})).install('uv')).rejects.toThrow('「uv」没有装好')
    expect(asked).toEqual([{ urls: [UV_URL], target: join(root, 'uv', '.downloads', UV_ASSET), size: 100, sha256: SHA }])
  })

  it.each([
    [403, '下载源拒绝访问：换源重试'],
    [404, '下载源上没有这个文件：换源重试'],
    [503, '下载源暂时出错：稍后重试或换源'],
  ])('says what a source’s HTTP %i means, with the answer itself behind it', async (status, problem) => {
    const refused = new HttpError(status, { url: UV_URL })
    const net = fakeNet({ [UV_RELEASES]: release({ digest: `sha256:${SHA}` }) }, { download: () => Promise.reject(refused) })
    const components = new Components(root, net, () => {}, appOnly, machine([], {}))
    const detail = `HTTP ${status} from github.com`
    expect(worded(await components.need('uv').catch((error: unknown) => error))).toEqual({ message: problem, detail })
    expect(components.list().find((c) => c.id === 'uv')).toMatchObject({ state: 'failed', problem, detail })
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
    await expect(installing).rejects.toThrow('「uv」没有装好')
  })

  it('lets a removal call off an install under way, neither of them failing', async () => {
    let started!: () => void
    const downloading = new Promise<void>((resolve) => (started = resolve))
    const net = fakeNet(
      { [UV_RELEASES]: release({ digest: `sha256:${SHA}` }) },
      {
        download: (_request, signal) => {
          started()
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
        },
      },
    )
    const components = new Components(root, net, () => {}, appOnly, machine([], {}))
    const installing = components.install('uv')
    await downloading
    await expect(components.remove('uv')).resolves.toBeUndefined()
    await expect(installing).resolves.toBeUndefined()
  })

  describe('Python through uv', () => {
    const mirror = (id: string, name: string): Tried[number] => ({
      source: { id, name },
      env: { UV_PYTHON_INSTALL_MIRROR: `https://${id}.example/python-build-standalone` },
    })
    const NJU = mirror('nju', '南京大学')
    const NPM = mirror('npmmirror', 'npmmirror')
    /** A machine whose uv installs Python from the sources named in `serving` and says `said` when asked of another. */
    function uvMachine(serving: Tried, said: string): Machine {
      const answers: Record<string, string> = { '/usr/bin/uv --version': 'uv 0.9.7' }
      const m = machine(['/usr/bin/uv'], answers, { UV_PYTHON_INSTALL_MIRROR: 'https://ignored.example' })
      const answer = m.run
      m.run = async (command, args, options) => {
        const minor = args[2]
        if ([command, ...args].join(' ') !== `/usr/bin/uv python install ${minor} --install-dir ${join(root, 'python')} --no-bin`)
          return answer(command, args, options)
        ran.push({ command: `uv python install ${minor}`, env: options!.env! })
        if (!serving.some((s) => s.env['UV_PYTHON_INSTALL_MIRROR'] === options?.env?.['UV_PYTHON_INSTALL_MIRROR'])) {
          options?.failed?.(said)
          return null
        }
        const own = join(root, `python/cpython-${minor}.16-linux-x86_64-gnu/bin/python3`)
        answers[`${own} --version`] = `Python ${minor}.16`
        await mkdir(dirname(own), { recursive: true })
        await writeFile(own, '')
        return ''
      }
      return m
    }
    const installs = () => ran.filter((r) => r.command.startsWith('uv python install '))
    const variables = ({ env }: Tried[number]) => ({ PATH: '/usr/bin', UV_NO_CONFIG: '1', UV_CACHE_DIR: join(root, 'uv-cache'), ...env })

    it('uses an exact system interpreter even when the ordinary Python is another minor', async () => {
      const m = machine(['/usr/bin/uv'], {
        '/usr/bin/uv --version': 'uv 0.9.7',
        '/usr/bin/uv python find --system >=3.10': '/py/bin/python3.12',
        '/py/bin/python3.12 --version': 'Python 3.12.9',
        '/usr/bin/uv python find --system 3.11': '/py/bin/python3.11',
        '/py/bin/python3.11 --version': 'Python 3.11.10',
      })
      const components = new Components(root, fakeNet(), () => {}, appOnly, m)
      expect(await components.python('3.11')).toEqual({ path: '/py/bin/python3.11', version: '3.11.10' })
      expect(await components.need('python')).toBe('/py/bin/python3.12')
    })

    it('does not implicitly fetch a different Python minor when downloads are forbidden', async () => {
      const components = new Components(root, fakeNet(), () => {}, appOnly, uvMachine([ORIGIN], ''))
      const current = await components.python('3.12')
      const scope = computeScope({ downloadLimit: 0 })
      await expect(runCompute.run(scope, () => components.python('3.11'))).rejects.toMatchObject({ code: 'refused' })
      expect(await runCompute.run(scope, () => components.python('3.12'))).toEqual(current)
      expect(installs().map((i) => i.command)).toEqual(['uv python install 3.12'])
    })

    it('shares a download per minor and reuses both after restart without changing the default', async () => {
      const m = uvMachine([ORIGIN], '')
      const open = () => new Components(root, fakeNet(), () => {}, appOnly, m)
      const first = open()
      const [scene, ordinary, other] = await Promise.all([first.python('3.11'), first.python('3.12'), first.python('3.11')])
      expect(scene.version).toBe('3.11.16')
      expect(ordinary.version).toBe('3.12.16')
      expect(other).toEqual(scene)
      expect(await first.need('python')).toBe(ordinary.path)
      const again = open()
      expect(await again.python('3.11')).toEqual(scene)
      expect(await again.python('3.12')).toEqual(ordinary)
      expect(await again.need('python')).toBe(ordinary.path)
      expect(
        installs()
          .map((i) => i.command)
          .sort(),
      ).toEqual(['uv python install 3.11', 'uv python install 3.12'])
      await again.remove('python')
      expect(await again.present('python')).toBeNull()
      expect(await readdir(root)).not.toContain('python')
    })

    it('refuses a wrong interpreter after uv reports success and keeps the previous minor usable', async () => {
      const m = uvMachine([ORIGIN], '')
      const components = new Components(root, fakeNet(), () => {}, appOnly, m)
      const ordinary = await components.python('3.12')
      const run = m.run
      m.run = async (command, args, options) => (command.includes('cpython-3.11.') ? 'Python 3.12.16' : run(command, args, options))
      await expect(components.python('3.11')).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringContaining('Python 3.11'),
      })
      expect(await components.python('3.12')).toEqual(ordinary)
      expect(components.list().find((c) => c.id === 'python')).toMatchObject({
        state: 'installed',
        problem: expect.stringContaining('Python 3.11'),
      })
    })

    async function cancelledPython(shared: boolean) {
      const started = Promise.withResolvers<AbortSignal>()
      const resume = Promise.withResolvers<void>()
      const net = fakeNet({}, { envs: { 'python-build-standalone': [NJU, ORIGIN] } })
      const m = uvMachine([NJU], '')
      const run = m.run
      m.run = async (command, args, options) => {
        if (args[1] === 'install') {
          started.resolve(options!.signal!)
          await resume.promise
          if (options!.signal!.aborted) return null
        }
        return run(command, args, options)
      }
      const components = new Components(root, net, () => {}, appOnly, m)
      const stop = new AbortController()
      const first = components.python('3.11', stop.signal)
      const signal = await started.promise
      const other = shared ? components.python('3.11') : undefined
      stop.abort()
      resume.resolve()
      return { first, other, signal, components }
    }

    it('cancels an interpreter download when its only installer leaves', async () => {
      const { first, signal, components } = await cancelledPython(false)
      await expect(first).rejects.toBeInstanceOf(WorkCancelled)
      expect(signal.aborted).toBe(true)
      expect(components.list().find((c) => c.id === 'python')).toMatchObject({ state: 'missing' })
      expect(installs()).toEqual([])
    })

    it('finishes a shared interpreter download when another installer still needs it', async () => {
      const { first, other, signal } = await cancelledPython(true)
      expect(await first).toEqual(await other)
      expect(signal.aborted).toBe(false)
    })

    it('installs Python from the next source when uv cannot get the build it wants from the first', async () => {
      const net = fakeNet({}, { envs: { 'python-build-standalone': [NJU, NPM, ORIGIN] } })
      const components = new Components(root, net, () => {}, appOnly, uvMachine([NPM], 'error: 404 Not Found'))
      expect((await components.python('3.11')).version).toBe('3.11.16')
      expect(installs().map((i) => i.env)).toEqual([variables(NJU), variables(NPM)])
      expect(components.list().find((c) => c.id === 'python')).toMatchObject({ state: 'installed' })
    })

    it('fails in a sentence, with the source tried last and what uv said behind it, its paths cut, when no source serves', async () => {
      const said = [
        'error: Failed to install cpython-3.12.16-linux-x86_64-gnu',
        `  Caused by: failed to rename \`${join(root, 'python/.temp/cpython-3.12.16')}\``,
        '  Caused by: No space left on device (os error 28)',
        '',
      ].join('\n')
      const net = fakeNet({}, { envs: { 'python-build-standalone': [NJU, ORIGIN] } })
      const components = new Components(root, net, () => {}, appOnly, uvMachine([], said))
      const problem = '磁盘空间不足，腾出空间后重试'
      const detail = [
        '「官方」',
        'error: Failed to install cpython-3.12.16-linux-x86_64-gnu',
        'Caused by: failed to rename `cpython-3.12.16`',
        'Caused by: No space left on device (os error 28)',
      ].join('\n')
      await expect(components.install('python')).rejects.toMatchObject({ code: 'unavailable', message: `「Python」没有装好：${problem}` })
      expect(installs().map((i) => i.env)).toEqual([variables(NJU), variables(ORIGIN)])
      expect(components.list().find((c) => c.id === 'python')).toMatchObject({ state: 'failed', problem, detail })
    })
  })

  it.each<[string, (components: Components) => Promise<unknown>, number]>([
    ['the page installs Python', (c) => c.install('python'), 1],
    ['a Python environment needs Python', (c) => c.python('3.11'), 0],
  ])('says 没有装好 only where it names the runtime when %s and uv cannot be downloaded', async (_, ask, times) => {
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine([], {}))
    const failure: unknown = await ask(components).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message.match(/没有装好/g) ?? []).toHaveLength(times)
  })
})

/**
 * A plugin's SoX as its process answers for it: found nowhere on the machine, and in the plugin's data folder once
 * installed, or at `path` when given.
 */
function sox(path = '/data/acme.sox/sox'): ReturnType<typeof pluginRuntime> {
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
    components.register('sox', 'acme.sox', sox())
    await components.detect()
    const listed = components.list()
    expect(listed.find((c) => c.id === 'uv')?.owner).toBe('picreation.app')
    expect(listed.at(-1)).toEqual({ id: 'sox', owner: 'acme.sox', name: 'SoX', purpose: '转换音频格式。', state: 'missing' })
  })

  it('need reaches a plugin component, which installs through its plugin', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('sox', 'acme.sox', sox())
    expect(await components.need('sox')).toBe('/data/acme.sox/sox')
    expect(components.list().at(-1)).toMatchObject({ state: 'installed', version: '7.1' })
  })

  it('rechecks the live allowance before an implicit install and charges neither a join nor an installed component', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('sox', 'acme.sox', { ...sox(), latest: async () => ({ version: '7.1', size: 100 }) })
    await components.check()
    const limits: TurnLimits = {}
    const scope = computeScope({
      limits,
      reserveDownload(bytes) {
        limits.downloadLimit = limits.downloadLimit! - bytes
      },
    })
    const need = () => runCompute.run(scope, () => components.need('sox'))
    const pending = need()
    limits.downloadLimit = 0
    await expect(pending).rejects.toThrow('超过剩余的 0 B')
    expect(await components.present('sox')).toBeNull()
    limits.downloadLimit = 100
    await Promise.all([need(), need()])
    expect(limits.downloadLimit).toBe(0)
    expect(await need()).toBe('/data/acme.sox/sox')
    await components.remove('sox')
    expect(await components.need('sox')).toBe('/data/acme.sox/sox')
  })

  it('a plugin component whose path is not a full one is not given', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register('sox', 'acme.sox', sox('sox'))
    await expect(components.need('sox')).rejects.toThrow('插件对 ours 的回答不对')
  })

  it('built-in ids cannot be shadowed', () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    expect(() => components.register('uv', 'acme.sox', sox())).toThrow('组件「uv」由应用提供，插件不能替换')
    expect(components.list().find((c) => c.id === 'uv')?.owner).toBe('picreation.app')
  })

  it('undeclared ids are refused', () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    expect(() => components.register('sox', 'acme.other', sox())).toThrow('插件 acme.other 的清单没有声明组件「sox」')
    expect(() => components.register('lame', 'acme.sox', sox())).toThrow('插件 acme.sox 的清单没有声明组件「lame」')
  })

  it('a removed provider makes need fail', async () => {
    let contributions = index()
    const plugins = { ...appOnly, declared: () => contributions.list('components', { enabled: true }) }
    const components = new Components(root, fakeNet(), () => {}, plugins, offline)
    components.register('sox', 'acme.sox', sox())
    contributions = index(false)
    components.unregister('acme.sox')
    expect(components.list().map((c) => c.id)).not.toContain('sox')
    await expect(components.need('sox')).rejects.toThrow('缺少提供组件「sox」的插件')
  })

  it('need waits for a plugin that is starting to provide its component', async () => {
    const starting = pluginsOf(index(), () => new Promise(() => {}))
    const components = new Components(root, fakeNet(), () => {}, starting, offline)
    const path = components.need('sox')
    components.register('sox', 'acme.sox', sox())
    expect(await path).toBe('/data/acme.sox/sox')
  })

  it('need fails once the plugin has started without providing its component', async () => {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    await expect(components.need('sox')).rejects.toThrow('提供组件「sox」的插件 acme.sox 没有在运行')
  })

  const SOX = { id: 'sox', owner: 'acme.sox', name: 'SoX', purpose: '转换音频格式。' }

  /**
   * A component whose plugin answers `ours` with `answer.ours` as it is at each look, and nothing else; the methods it
   * is asked go into `asked`.
   */
  function answering(answer: { ours: unknown }, asked: string[] = []): Components {
    const components = new Components(root, fakeNet(), () => {}, pluginsOf(index()), offline)
    components.register(
      'sox',
      'acme.sox',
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
    expect(components.list().at(-1)).toEqual({ ...SOX, state: 'missing' })
  })

  it('a look that fails forgets what an earlier one found, and says why', async () => {
    const answer: { ours: unknown } = { ours: { path: '/data/acme.sox/sox' } }
    const components = answering(answer)
    await components.detect()
    answer.ours = 'sox'
    await components.detect()
    expect(components.list().at(-1)).toEqual({ ...SOX, state: 'missing', problem: expect.stringContaining('插件对 ours 的回答不对') })
  })

  it('need after a look that fails says why and does not download it again', async () => {
    const answer: { ours: unknown } = { ours: { path: '/data/acme.sox/sox' } }
    const asked: string[] = []
    const components = answering(answer, asked)
    await components.detect()
    answer.ours = 'sox'
    await components.detect()
    await expect(components.need('sox')).rejects.toThrow('插件对 ours 的回答不对')
    expect(asked).not.toContain('install')
  })
})

describe('FFmpeg', () => {
  /** What `ffmpeg -version` and `-encoders` print for an FFmpeg of `version`, as the program at `path`. */
  const answersOf = (path: string, version: string) => ({
    [`${path} -version`]: `ffmpeg version ${version} Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with gcc 14\n`,
    [`${path} -hide_banner -encoders`]: [
      'Encoders:',
      ' V..... = Video',
      ' A..... = Audio',
      ' ------',
      ' V....D libsvtav1            SVT-AV1(Scalable Video Technology for AV1) encoder (codec av1)',
      ' V....D libvpx-vp9           libvpx VP9 (codec vp9)',
      ' A....D aac                  AAC (Advanced Audio Coding)',
      '',
    ].join('\n'),
  })
  const FFMPEG = '/usr/bin/ffmpeg'

  it.each<[string, Machine, Pick<ComponentInfo, 'state' | 'path'>]>([
    [
      'one of version 6 or newer on PATH',
      machine([FFMPEG, '/usr/bin/ffprobe'], answersOf(FFMPEG, '6.1.1-3ubuntu5')),
      { state: 'system', path: FFMPEG },
    ],
    ['one older than 6 on PATH', machine([FFMPEG, '/usr/bin/ffprobe'], answersOf(FFMPEG, '5.1.6-0+deb12u1')), { state: 'missing' }],
    ['one without ffprobe beside it', machine([FFMPEG], answersOf(FFMPEG, 'n8.0')), { state: 'missing' }],
    ['none on macOS, where the app has no build to download', machine([], {}, {}, 'darwin'), { state: 'unavailable' }],
    [
      'one on PATH on macOS, where the app has no build to download',
      machine([FFMPEG, '/usr/bin/ffprobe'], answersOf(FFMPEG, '9.1'), {}, 'darwin'),
      { state: 'system', path: FFMPEG },
    ],
  ])('finds %s', async (_, m, expected) => {
    expect((await states(m))['ffmpeg']).toEqual(expected)
  })

  const SHIPPED = '/Applications/PiCreation.app/Contents/Resources/ffmpeg'
  const both = [FFMPEG, '/usr/bin/ffprobe', `${SHIPPED}/ffmpeg`, `${SHIPPED}/ffprobe`]
  it.each<[string, Record<string, string>, Pick<ComponentInfo, 'state' | 'path'>]>([
    ['the one that came with the app', answersOf(`${SHIPPED}/ffmpeg`, '9.0.2'), { state: 'bundled', path: `${SHIPPED}/ffmpeg` }],
    ['the one on PATH, when the one that came with the app does not run', {}, { state: 'system', path: FFMPEG }],
  ])('on macOS takes %s', async (_, answers, expected) => {
    const m = machine(both, { ...answersOf(FFMPEG, '9.1'), ...answers }, {}, 'darwin')
    expect((await states(m, SHIPPED))['ffmpeg']).toEqual(expected)
  })

  it.each([
    ['to install the app again, when the one that came with it does not run', SHIPPED, '应用内置的 FFmpeg 无法运行：请重新安装 PiCreation'],
    ['to install one, when the app came with none', undefined, 'brew install ffmpeg'],
  ])('without an FFmpeg on macOS says %s', async (_, shipped, said) => {
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine([], {}, {}, 'darwin'), undefined, undefined, shipped)
    await components.detect()
    expect(components.list().find((c) => c.id === 'ffmpeg')?.problem).toContain(said)
  })

  it('keeps what the system said of the FFmpeg that came with the app, for the page and for whoever needs it', async () => {
    const m = machine([], {}, {}, 'darwin')
    const said = `dyld: Library not loaded: ${SHIPPED}/libssl.3.dylib`
    const run: Machine['run'] = async (_, __, options) => {
      options?.failed?.(`${said}\n`)
      return null
    }
    const components = new Components(root, fakeNet(), () => {}, appOnly, { ...m, run }, undefined, undefined, SHIPPED)
    await components.detect()
    const detail = 'dyld: Library not loaded: libssl.3.dylib'
    expect(components.list().find((c) => c.id === 'ffmpeg')).toMatchObject({ state: 'unavailable', detail })
    await expect(components.need('ffmpeg')).rejects.toMatchObject({ code: 'unavailable', detail })
  })

  it('keeps the one that came with the app when asked to remove it', async () => {
    const m = machine(both, answersOf(`${SHIPPED}/ffmpeg`, '9.0.2'), {}, 'darwin')
    const components = new Components(root, fakeNet(), () => {}, appOnly, m, undefined, undefined, SHIPPED)
    await components.detect()
    await components.remove('ffmpeg')
    expect(await components.need('ffmpeg')).toBe(`${SHIPPED}/ffmpeg`)
  })

  it.each<[string, Record<string, string>, string[] | undefined]>([
    ['records the encoders the ffmpeg in use lists', answersOf(FFMPEG, '7.1.2'), ['libsvtav1', 'libvpx-vp9', 'aac']],
    [
      'leaves the encoders out, rather than empty, when the ffmpeg in use gives no list',
      { [`${FFMPEG} -version`]: answersOf(FFMPEG, '7.1.2')[`${FFMPEG} -version`]! },
      undefined,
    ],
  ])('%s', async (_, answers, encoders) => {
    const components = new Components(root, fakeNet(), () => {}, appOnly, machine([FFMPEG, '/usr/bin/ffprobe'], answers))
    await components.detect()
    const ffmpeg = components.list().find((c) => c.id === 'ffmpeg')
    expect(ffmpeg).toMatchObject({ state: 'system', path: FFMPEG })
    expect(ffmpeg?.encoders).toEqual(encoders)
  })

  /** BtbN's archive layout: one folder with bin/ (ffmpeg, ffprobe, ffplay) and doc/, here with `.exe` names or not. */
  async function archive(exe: string): Promise<Buffer> {
    const pieces: Uint8Array[] = []
    const zip = new ZipWriter(async (chunk) => {
      pieces.push(chunk)
    })
    for (const name of [`bin/ffmpeg${exe}`, `bin/ffprobe${exe}`, `bin/ffplay${exe}`, 'doc/ffmpeg.html'])
      await zip.add(`ffmpeg-n9.0.2-39-g7adfbe40dc-lgpl-9.0/${name}`, Buffer.from(name))
    await zip.finish()
    return Buffer.concat(pieces)
  }

  /**
   * A network whose downloads all get `bytes`, refusing them as Net does when the request names another SHA-256, or
   * taking them unchecked, from a test whose archive stands in for the pinned one; `asked` collects the requests.
   */
  const serving = (bytes: Buffer, checked: boolean, asked: NetRequest[] = []): RuntimeNet =>
    fakeNet(
      {},
      {
        download: async (request) => {
          asked.push(request)
          if (checked && request.sha256 && request.sha256 !== createHash('sha256').update(bytes).digest('hex'))
            throw new Error('下载的文件校验不对（SHA-256 不符），已删掉，请重新下载')
          await mkdir(dirname(request.target), { recursive: true })
          await writeFile(request.target, bytes)
          return { url: request.urls[0]! }
        },
      },
    )

  it.each([
    ['linux', ''],
    ['win32', '.exe'],
  ])('on %s installs the pinned build once and gives its ffmpeg, with ffprobe beside it', async (platform, exe) => {
    const own = join(root, 'ffmpeg', '9.0.2', 'bin')
    const m = machine(['/usr/bin/xz'], answersOf(join(own, `ffmpeg${exe}`), 'n9.0.2-39-g7adfbe40dc-20261031'), {}, platform)
    const answer = m.run
    m.run = async (command, args, options) => {
      // Stands in for xz: the test's archive is a zip either way, and extract reads the format from the bytes.
      if (command !== '/usr/bin/xz') return answer(command, args, options)
      await rename(args.at(-1)!, args.at(-1)!.replace(/\.xz$/, ''))
      return ''
    }
    const asked: NetRequest[] = []
    const components = new Components(root, serving(await archive(exe), false, asked), () => {}, appOnly, m)
    expect(await components.need('ffmpeg')).toBe(join(own, `ffmpeg${exe}`))
    expect(await components.need('ffmpeg')).toBe(join(own, `ffmpeg${exe}`))
    expect(asked).toHaveLength(1)
    expect((await readdir(own)).sort()).toEqual([`ffmpeg${exe}`, `ffprobe${exe}`])
  })

  it('a downloaded ffmpeg whose hash differs is refused', async () => {
    const components = new Components(root, serving(await archive(''), true), () => {}, appOnly, machine(['/usr/bin/xz'], {}))
    await expect(components.need('ffmpeg')).rejects.toThrow('SHA-256 不符')
    expect(components.list().find((c) => c.id === 'ffmpeg')?.state).toBe('failed')
    await expect(access(join(root, 'ffmpeg', '9.0.2'))).rejects.toThrow()
  })
})

describe('ffmpegAsset', () => {
  it.each([
    ['linux', 'x64', 'ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-lgpl-9.0.tar.xz'],
    ['linux', 'arm64', 'ffmpeg-n9.0.2-39-g7adfbe40dc-linuxarm64-lgpl-9.0.tar.xz'],
    ['win32', 'x64', 'ffmpeg-n9.0.2-39-g7adfbe40dc-win64-lgpl-9.0.zip'],
    ['win32', 'arm64', 'ffmpeg-n9.0.2-39-g7adfbe40dc-winarm64-lgpl-9.0.zip'],
    ['darwin', 'arm64', null],
    ['linux', 'ia32', null],
  ])('picks the LGPL build for %s on %s', (platform, arch, name) => {
    expect(ffmpegAsset(platform, arch)?.name ?? null).toBe(name)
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
