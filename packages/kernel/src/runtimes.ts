/**
 * The runtimes the app provides to plugins, each looked for on the machine first: uv (the Python package manager),
 * Python itself (installed through uv), and NVIDIA's CUDA libraries from their PyPI wheels: cuBLAS (what the engines'
 * `-system-cuda` builds load) and cuDNN, per CUDA major, and the CUDA 12 runtime (cudart), for an engine built without it. The CUDA ones apply only with an NVIDIA driver new enough for
 * that major, which the kernel's GPU probe tells. Each says where it is found, where its own download goes, and
 * how to fetch it. Everything that touches the machine goes through `Machine`, and everything that touches the network
 * through `Net`, so detection and installs can be tested.
 */
import { execFile } from 'node:child_process'
import { access, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ComponentId } from '@picreation/plugin-api'
import { extract } from './extract'
import type { Gpu } from './gpu/probe'
import { driverProblem } from './gpu/torch'
import type { Net, Progress } from './net/service'

export interface Machine {
  platform: NodeJS.Platform
  arch: string
  env: Record<string, string | undefined>
  /**
   * A program's standard output, or null when it is not there, fails or takes longer than `timeout` ms (default 15 s).
   * With `timedOut`, a program that takes longer rejects with that message instead, for a caller that must not take a
   * hung program for a missing one; it rejects on time even when the program does not exit when killed.
   */
  run(
    command: string,
    args: string[],
    options?: { env?: Record<string, string>; timeout?: number; timedOut?: string },
  ): Promise<string | null>
  exists(path: string): Promise<boolean>
  /** Whether the file holds these bytes (as text), e.g. a library naming another it loads; false when unreadable. */
  contains(path: string, text: string): Promise<boolean>
}

const exec = promisify(execFile)

export const thisMachine: Machine = {
  platform: process.platform,
  arch: process.arch,
  env: process.env,
  run: (command, args, options = {}) => {
    const timeout = options.timeout ?? 15_000
    const ran = exec(command, args, { timeout, env: { ...process.env, ...options.env }, windowsHide: true }).then(
      (r) => r.stdout,
      (error: { killed?: boolean }) => {
        if (error.killed && options.timedOut) throw new Error(options.timedOut)
        return null
      },
    )
    const { timedOut } = options
    if (!timedOut) return ran
    // execFile settles only once the child closes, and one stuck in the kernel (a hung driver) ignores even SIGKILL.
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timedOut)), timeout)
    })
    return Promise.race([ran, late]).finally(() => clearTimeout(timer))
  },
  exists: (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
  contains: (path, text) =>
    readFile(path).then(
      (bytes) => bytes.includes(text),
      () => false,
    ),
}

export interface Found {
  path: string
  version?: string
}

/**
 * What the runtimes ask of the network. They ask for release metadata without mirrors: it carries the hashes that
 * vouch for whatever mirror serves the files.
 */
export type RuntimeNet = Pick<Net, 'download' | 'fetch' | 'json' | 'env'>

/** A download that is running: how to report it, and how to call it off. */
interface Job {
  signal: AbortSignal
  progress(p: Progress): void
  /** Another runtime this one needs to install, e.g. uv for Python. */
  need(id: ComponentId): Promise<string>
}

export interface Runtime {
  id: ComponentId
  name: string
  /** What it is for, in words for the user. */
  purpose: string
  /** Found on the machine, not downloaded by the app. */
  system(): Promise<Found | null>
  /** Downloaded by the app earlier. */
  ours(): Promise<Found | null>
  /** The newest version there is and its download size, when that can be known. */
  latest?(): Promise<{ version: string; size: number } | null>
  install(job: Job): Promise<void>
  /** Where its downloads live; removing it deletes this folder. */
  dir: string
  /** Why it cannot be used on this machine at all (e.g. no NVIDIA driver, or one too old), or null when it can. */
  unusable?(): Promise<{ reason: string; link?: string } | null>
}

/** Whether version `a` is newer than `b` (`0.13.9` > `0.9.7`). */
export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, '').split('.').map(Number)) as [number[], number[]]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

const exe = (m: Machine, name: string) => (m.platform === 'win32' ? `${name}.exe` : name)

/** The first `name` on PATH. */
async function onPath(m: Machine, name: string): Promise<string | null> {
  for (const dir of (m.env['PATH'] ?? '').split(m.platform === 'win32' ? ';' : ':').filter(Boolean)) {
    if (await m.exists(join(dir, exe(m, name)))) return join(dir, exe(m, name))
  }
  return null
}

/** The uv release asset for this platform and processor, or null when uv publishes none. */
export function uvAsset(platform: string, arch: string): string | null {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch]
  const system = { linux: 'unknown-linux-gnu.tar.gz', win32: 'pc-windows-msvc.zip', darwin: 'apple-darwin.tar.gz' }[platform]
  return cpu && system ? `uv-${cpu}-${system}` : null
}

interface GithubAsset {
  name: string
  browser_download_url: string
  size: number
  digest?: string | null
}

/** Newest first, by the version in each folder's name. */
const versions = async (dir: string) =>
  (await readdir(dir).catch(() => [])).filter((n) => /^\d/.test(n)).sort((a, b) => (newer(a, b) ? -1 : 1))

function uv(m: Machine, root: string, net: RuntimeNet): Runtime {
  const dir = join(root, 'uv')
  const release = async (signal?: AbortSignal) => {
    const name = uvAsset(m.platform, m.arch)
    if (!name) throw new Error('uv 没有这个平台的版本')
    const body = await net.json<{ tag_name: string; assets: GithubAsset[] }>('https://api.github.com/repos/astral-sh/uv/releases/latest', {
      signal,
    })
    const asset = body.assets.find((a) => a.name === name)
    if (!asset) throw new Error(`uv ${body.tag_name} 里没有 ${name}`)
    let sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '')?.[1]
    const sums = body.assets.find((a) => a.name === `${name}.sha256`)
    if (!sha256 && sums) sha256 = /^[a-f0-9]{64}/.exec(await (await net.fetch(sums.browser_download_url, { signal })).text())?.[0]
    if (!sha256) throw new Error('uv 的下载没有校验值')
    return { version: body.tag_name.replace(/^v/, ''), asset, sha256 }
  }
  return {
    id: 'uv',
    name: 'uv',
    purpose: 'Python 及其软件包的安装工具，基于 Python 的插件需要此组件。',
    dir,
    async system() {
      const path = await onPath(m, 'uv')
      const version = path && /uv (\S+)/.exec((await m.run(path, ['--version'])) ?? '')?.[1]
      return path && version ? { path, version } : null
    },
    async ours() {
      for (const version of await versions(dir)) {
        const path = join(dir, version, exe(m, 'uv'))
        if (await m.exists(path)) return { path, version }
      }
      return null
    },
    async latest() {
      const { version, asset } = await release()
      return { version, size: asset.size }
    },
    async install(job) {
      const { version, asset, sha256 } = await release(job.signal)
      const archive = join(dir, '.downloads', asset.name)
      await net.download({ urls: [asset.browser_download_url], target: archive, size: asset.size, sha256 }, job.signal, job.progress)
      const staging = join(dir, '.staging')
      await rm(staging, { recursive: true, force: true })
      await extract(archive, staging, { only: (p) => /(^|\/)uvx?(\.exe)?$/.test(p) })
      const top = (await readdir(staging, { withFileTypes: true })).find((e) => e.isDirectory())
      await rm(join(dir, version), { recursive: true, force: true })
      await rename(top ? join(staging, top.name) : staging, join(dir, version))
      for (const old of (await versions(dir)).filter((v) => v !== version)) await rm(join(dir, old), { recursive: true, force: true })
      await rm(join(dir, '.downloads'), { recursive: true, force: true })
      await rm(staging, { recursive: true, force: true })
    },
  }
}

const MIN_PYTHON = [3, 10]
const pythonVersion = (text: string | null) => /Python (\d+)\.(\d+)\.(\d+)/.exec(text ?? '')
const recentEnough = (v: RegExpExecArray | null) =>
  !!v && (Number(v[1]) > MIN_PYTHON[0]! || (Number(v[1]) === MIN_PYTHON[0] && Number(v[2]) >= MIN_PYTHON[1]!))

function python(m: Machine, root: string, net: RuntimeNet, uvOf: () => Promise<Found | null>): Runtime {
  const dir = join(root, 'python')
  const check = async (path: string): Promise<Found | null> => {
    // A virtual environment belongs to some project; plugins get a Python of their own instead.
    if (await m.exists(join(dirname(dirname(path)), 'pyvenv.cfg'))) return null
    const v = pythonVersion(await m.run(path, ['--version']))
    return recentEnough(v) ? { path, version: `${v![1]}.${v![2]}.${v![3]}` } : null
  }
  return {
    id: 'python',
    name: 'Python',
    purpose: `运行基于 Python 的插件与工具，需要 ${MIN_PYTHON.join('.')} 或更高版本。`,
    dir,
    async system() {
      // uv knows the Pythons it and the system installed; the plain names on PATH are the next best guess.
      const tool = await uvOf()
      const managed = tool && (await m.run(tool.path, ['python', 'find', '--system', `>=${MIN_PYTHON.join('.')}`]))?.trim()
      for (const path of [managed, await onPath(m, 'python3'), await onPath(m, 'python')]) {
        const found = path ? await check(path) : null
        if (found) return found
      }
      return null
    },
    async ours() {
      for (const name of await readdir(dir).catch(() => [])) {
        const path = m.platform === 'win32' ? join(dir, name, 'python.exe') : join(dir, name, 'bin', 'python3')
        if (name.startsWith('cpython-') && (await m.exists(path))) return check(path)
      }
      return null
    },
    async install(job) {
      const tool = await job.need('uv')
      // Kept to its own folder: no python3.12 in ~/.local/bin and no Windows registry entry, so removing it is clean.
      const args = ['python', 'install', '3.12', '--install-dir', dir, '--no-bin', ...(m.platform === 'win32' ? ['--no-registry'] : [])]
      // uv checks each Python download against the hash it ships with, so a mirror of the builds is safe to hand it.
      const env = await net.env(['python-build-standalone'])
      if ((await m.run(tool, args, { env, timeout: 15 * 60_000 })) === null) throw new Error('uv 没能装好 Python 3.12')
    },
  }
}

/**
 * NVIDIA's libraries the app can provide, one row each: the PyPI package that ships them and the file that shows they
 * are there. Adding a library (cuFFT, NVRTC, NCCL…) is one more row.
 */
const CUDA_LIBRARIES: {
  id: ComponentId
  name: string
  purpose: string
  major: 12 | 13
  pypi: string
  file: { linux: string; win32: string }
  /**
   * For a library built once per CUDA major under one file name (cuDNN 9 is libcudnn.so.9 for both): a file of it
   * that names the CUDA library it loads, which tells a copy on the machine for one major from one for the other.
   */
  builtFor?: { file: { linux: string; win32: string }; names: { linux: string; win32: string } }
}[] = [
  {
    id: 'cuda-12',
    name: 'CUDA 12 · cuBLAS',
    purpose: 'GPU 矩阵运算库，使用本机 CUDA 的引擎（system-cuda 版）需要此组件。',
    major: 12,
    pypi: 'nvidia-cublas-cu12',
    file: { linux: 'libcublasLt.so.12', win32: 'cublasLt64_12.dll' },
  },
  {
    id: 'cuda-13',
    name: 'CUDA 13 · cuBLAS',
    purpose: 'GPU 矩阵运算库，使用本机 CUDA 的引擎（system-cuda 版）需要此组件。',
    major: 13,
    pypi: 'nvidia-cublas',
    file: { linux: 'libcublasLt.so.13', win32: 'cublasLt64_13.dll' },
  },
  {
    id: 'cudart-12',
    name: 'CUDA 12 · cudart',
    purpose: 'CUDA 运行库，不自带 CUDA 运行库的引擎需要此组件。',
    major: 12,
    pypi: 'nvidia-cuda-runtime-cu12',
    file: { linux: 'libcudart.so.12', win32: 'cudart64_12.dll' },
  },
  {
    id: 'cudnn-12',
    name: 'CUDA 12 · cuDNN',
    purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要此组件。',
    major: 12,
    pypi: 'nvidia-cudnn-cu12',
    file: { linux: 'libcudnn.so.9', win32: 'cudnn64_9.dll' },
    builtFor: {
      file: { linux: 'libcudnn_adv.so.9', win32: 'cudnn_adv64_9.dll' },
      names: { linux: 'libcublasLt.so.12', win32: 'cublasLt64_12.dll' },
    },
  },
  {
    id: 'cudnn-13',
    name: 'CUDA 13 · cuDNN',
    purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要此组件。',
    major: 13,
    pypi: 'nvidia-cudnn-cu13',
    file: { linux: 'libcudnn.so.9', win32: 'cudnn64_9.dll' },
    builtFor: {
      file: { linux: 'libcudnn_adv.so.9', win32: 'cudnn_adv64_9.dll' },
      names: { linux: 'libcublasLt.so.13', win32: 'cublasLt64_13.dll' },
    },
  },
]

const DRIVER_PAGE = 'https://www.nvidia.com/drivers'

interface PypiFile {
  filename: string
  url: string
  size: number
  digests: { sha256: string }
}

/** The newest released wheel of a PyPI package for this platform and processor; pre-releases are skipped. */
export function pickWheel(releases: Record<string, PypiFile[]>, platform: string, arch: string): (PypiFile & { version: string }) | null {
  const tags: Record<string, RegExp> = {
    'linux-x64': /manylinux.*_x86_64\.whl$/,
    'linux-arm64': /manylinux.*_aarch64\.whl$/,
    'win32-x64': /win_amd64\.whl$/,
  }
  const tag = tags[`${platform}-${arch}`]
  if (!tag) return null
  const released = Object.keys(releases).filter((v) => /^[\d.]+$/.test(v))
  for (const version of released.sort((a, b) => (newer(a, b) ? -1 : 1))) {
    const file = releases[version]!.find((f) => tag.test(f.filename))
    if (file) return { ...file, version }
  }
  return null
}

/**
 * Where the engine looks for cuBLASLt (MossInfer docs/integration.md, CUDA libraries): on Linux the loader's cache
 * and the usual CUDA folders; on Windows the bin folders under CUDA_PATH and CUDA_PATH_V<major>_<minor>.
 */
function cudaPlaces(m: Machine, major: number): string[] {
  const env = m.env
  if (m.platform === 'win32') {
    const roots = [
      env['CUDA_PATH'],
      ...Object.keys(env)
        .filter((k) => k.startsWith(`CUDA_PATH_V${major}_`))
        .map((k) => env[k]),
    ]
    return roots.filter((r): r is string => !!r).flatMap((r) => [join(r, 'bin', 'x64'), join(r, 'bin')])
  }
  const roots = [env['CUDA_PATH'], env['CUDA_HOME'], `/usr/local/cuda-${major}`, '/usr/local/cuda'].filter((r): r is string => !!r)
  return [
    ...roots.map((r) => join(r, 'lib64')),
    '/opt/cuda/lib64',
    `/usr/lib/${m.arch === 'arm64' ? 'aarch64' : 'x86_64'}-linux-gnu`,
    '/usr/lib64',
    '/usr/lib',
  ]
}

function cuda(m: Machine, root: string, net: RuntimeNet, row: (typeof CUDA_LIBRARIES)[number], gpu: Pick<Gpu, 'devices'>): Runtime {
  const dir = join(root, row.id)
  const key = m.platform === 'win32' ? 'win32' : 'linux'
  const lib = row.file[key]
  const own = join(dir, m.platform === 'win32' ? 'bin' : 'lib')
  const shared = m.platform === 'win32' ? /\.dll$/ : /\.so(\.\d+)*$/
  const wheel = async (signal?: AbortSignal) => {
    const body = await net.json<{ releases: Record<string, PypiFile[]> }>(`https://pypi.org/pypi/${row.pypi}/json`, { signal })
    const file = pickWheel(body.releases, m.platform, m.arch)
    if (!file) throw new Error(`PyPI 上没有这个平台的 ${row.pypi}`)
    return file
  }
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    dir,
    async unusable() {
      // A driver that does not answer in time cannot be used either; its message says to try again.
      const reason = await gpu.devices().then(
        (devices) => driverProblem(devices.find((d) => d.vendor === 'nvidia')?.driver ?? null, `${row.major}`, m.platform),
        (error: Error) => error.message,
      )
      return reason ? { reason, link: DRIVER_PAGE } : null
    },
    async system() {
      const cache = m.platform === 'linux' ? ((await m.run('ldconfig', ['-p'])) ?? (await m.run('/sbin/ldconfig', ['-p'])) ?? '') : ''
      const listed = new RegExp(`${lib.replace(/\./g, '\\.')} .*=> (\\S+)/${lib.replace(/\./g, '\\.')}$`, 'm').exec(cache)?.[1]
      const ours = (place: string) => !row.builtFor || m.contains(join(place, row.builtFor.file[key]), row.builtFor.names[key])
      if (listed && (await ours(listed))) return { path: listed }
      for (const place of cudaPlaces(m, row.major)) if ((await m.exists(join(place, lib))) && (await ours(place))) return { path: place }
      return null
    },
    async ours() {
      return (await m.exists(join(own, lib))) ? { path: own } : null
    },
    async latest() {
      const file = await wheel()
      return { version: file.version, size: file.size }
    },
    async install(job) {
      const file = await wheel(job.signal)
      const archive = join(dir, '.downloads', file.filename)
      await net.download({ urls: [file.url], target: archive, size: file.size, sha256: file.digests.sha256 }, job.signal, job.progress)
      const staging = join(dir, '.staging')
      await rm(staging, { recursive: true, force: true })
      // Every shared library in the wheel: cuDNN, for one, is several that load each other.
      await extract(archive, staging, { only: (p) => shared.test(p) })
      const inside = (await readdir(staging, { recursive: true })).find((p) => p.endsWith(lib))
      if (!inside) throw new Error(`${file.filename} 里没有 ${lib}`)
      await rm(own, { recursive: true, force: true })
      await rename(join(staging, inside, '..'), own)
      await rm(join(dir, '.downloads'), { recursive: true, force: true })
      await rm(staging, { recursive: true, force: true })
    },
  }
}

export function runtimes(m: Machine, root: string, net: RuntimeNet, gpu: Pick<Gpu, 'devices'>): Runtime[] {
  const tool = uv(m, root, net)
  return [
    tool,
    python(m, root, net, async () => (await tool.ours()) ?? (await tool.system())),
    ...CUDA_LIBRARIES.map((row) => cuda(m, root, net, row, gpu)),
  ]
}
