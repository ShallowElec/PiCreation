/**
 * The runtimes the app provides to plugins, each looked for on the machine first: uv (the Python package manager),
 * Python itself (installed through uv), FFmpeg (which encodes videos and makes their posters), and NVIDIA's CUDA
 * libraries from their PyPI wheels: cuBLAS (what the engines' `-system-cuda` builds load) and cuDNN, per CUDA major, and the CUDA 12 runtime (cudart), for an engine built without it. The CUDA ones apply only with an NVIDIA driver new enough for
 * that major, which the kernel's GPU probe tells. Each says where it is found, where its own download goes, and
 * how to fetch it. Everything that touches the machine goes through `Machine`, and everything that touches the network
 * through `Net`, so detection and installs can be tested.
 */
import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ComponentId } from '@picreation/plugin-api'
import { extract } from './extract'
import type { Gpu } from './gpu/probe'
import { driverProblem } from './gpu/torch'
import { behindSentence, installFailure, UvError } from './installFailure'
import type { Net, Progress } from './net/service'
import { worded } from './shared/reason'

export interface Machine {
  platform: NodeJS.Platform
  arch: string
  env: Record<string, string | undefined>
  /**
   * A program's standard output, or null when it is not there, fails or takes longer than `timeout` ms (default 15 s).
   * With `timedOut`, a program that takes longer rejects with that message instead, for a caller that must not take a
   * hung program for a missing one; it rejects on time even when the program does not exit when killed. `failed` hears
   * what a program that fails wrote to its standard error, for a caller that tells the user why.
   */
  run(
    command: string,
    args: string[],
    options?: {
      env?: Record<string, string>
      inherit?: boolean
      signal?: AbortSignal
      timeout?: number
      timedOut?: string
      failed?(stderr: string): void
    },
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
    const env = options.inherit === false ? options.env : { ...process.env, ...options.env }
    const ran = exec(command, args, { timeout, env, signal: options.signal, windowsHide: true }).then(
      (r) => r.stdout,
      (error: { killed?: boolean; stderr?: string }) => {
        if (error.killed && options.timedOut) throw new Error(options.timedOut)
        options.failed?.(error.stderr ?? '')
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
  /** It came with the app, which neither downloaded it nor can remove it. */
  bundled?: true
  /** For FFmpeg: the encoders this build has, by FFmpeg's names, so a consumer picks one it can use; absent when unknown. */
  encoders?: string[]
}

/**
 * What the runtimes ask of the network. They ask for release metadata without mirrors: it carries the hashes that
 * vouch for whatever mirror serves the files.
 */
export type RuntimeNet = Pick<Net, 'download' | 'fetch' | 'json' | 'envsToTry'>

/** Why a runtime cannot be used on this machine at all: what to do about it, and what the system said, for 「详情」. */
export interface Unusable {
  reason: string
  detail?: string | undefined
  link?: string
}

/** A download that is running: how to report it, and how to call it off. */
interface Job {
  signal: AbortSignal
  progress(p: Progress): void
  /** Another runtime this one needs to install, e.g. uv for Python. */
  need(id: ComponentId): Promise<string>
}

/** One of the app's runtimes; its name and purpose are the app manifest's `components`. */
export interface Runtime {
  id: ComponentId
  /** Found on the machine, not downloaded by the app. Only a locked Python environment asks for a specific minor. */
  system(minor?: string): Promise<Found | null>
  /** The app's own: come with it (`bundled`), or downloaded by it earlier. */
  ours(minor?: string): Promise<Found | null>
  /** The newest version there is and its download size, when that can be known. */
  latest?(): Promise<{ version: string; size: number } | null>
  install(job: Job, minor?: string): Promise<void>
  /** Where its downloads live; removing it deletes this folder. */
  dir: string
  /** Why it cannot be used on this machine at all (e.g. no NVIDIA driver, or one too old), or null when it can. */
  unusable?(): Promise<Unusable | null>
  /** For one of NVIDIA's libraries, the CUDA major it is built for. */
  cuda?: number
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

/** The oldest Python the app takes, as major and minor. */
export const MIN_PYTHON = [3, 10]
/** The component's own install and the version shown when several are installed. */
export const DEFAULT_PYTHON = '3.12'
const pythonVersion = (text: string | null) => /Python (\d+)\.(\d+)\.(\d+)/.exec(text ?? '')
const recentEnough = (v: RegExpExecArray | null) =>
  !!v && (Number(v[1]) > MIN_PYTHON[0]! || (Number(v[1]) === MIN_PYTHON[0] && Number(v[2]) >= MIN_PYTHON[1]!))

function python(m: Machine, root: string, net: RuntimeNet, uvOf: () => Promise<Found | null>): Runtime {
  const dir = join(root, 'python')
  // A user's uv settings must not redirect a build, override a mirror or put the cache outside the app.
  const vars = () => ({
    ...Object.fromEntries(Object.entries(m.env).filter(([key, value]) => value !== undefined && !key.startsWith('UV_'))),
    UV_NO_CONFIG: '1',
    UV_CACHE_DIR: join(root, 'uv-cache'),
  })
  const check = async (path: string, minor?: string): Promise<Found | null> => {
    // A virtual environment belongs to some project; plugins get a Python of their own instead.
    if (await m.exists(join(dirname(dirname(path)), 'pyvenv.cfg'))) return null
    const v = pythonVersion(await m.run(path, ['--version']))
    if (!v || !recentEnough(v) || (minor && `${v[1]}.${v[2]}` !== minor)) return null
    return { path, version: `${v[1]}.${v[2]}.${v[3]}` }
  }
  const ours = async (minor?: string): Promise<Found | null> => {
    const prefix = minor ? `cpython-${minor}.` : 'cpython-'
    const names = (await readdir(dir).catch(() => [])).filter((name) => name.startsWith(prefix))
    const preferred = `cpython-${DEFAULT_PYTHON}.`
    if (!minor) names.sort((a, b) => Number(b.startsWith(preferred)) - Number(a.startsWith(preferred)))
    for (const name of names) {
      const path = m.platform === 'win32' ? join(dir, name, 'python.exe') : join(dir, name, 'bin', 'python3')
      const found = (await m.exists(path)) && (await check(path, minor))
      if (found) return found
    }
    return null
  }
  return {
    id: 'python',
    dir,
    async system(minor) {
      // uv knows the Pythons it and the system installed; the plain names on PATH are the next best guess.
      const tool = await uvOf()
      if (tool) {
        const managed = (
          await m.run(tool.path, ['python', 'find', '--system', minor ?? `>=${MIN_PYTHON.join('.')}`], {
            inherit: false,
            env: { ...vars(), UV_PYTHON_DOWNLOADS: 'never' },
          })
        )?.trim()
        const found = managed && (await check(managed, minor))
        if (found) return found
      }
      for (const name of minor ? [`python${minor}`, 'python3', 'python'] : ['python3', 'python']) {
        const path = await onPath(m, name)
        const found = path && (await check(path, minor))
        if (found) return found
      }
      return null
    },
    ours,
    async install(job, minor = DEFAULT_PYTHON) {
      // A concurrent request may have finished between discovery and this install's turn.
      if (await ours(minor)) return
      job.signal.throwIfAborted()
      const tool = await job.need('uv')
      job.signal.throwIfAborted()
      const inherited = vars()
      // Kept to its own folder: no executables in ~/.local/bin and no Windows registry entry, so removing it is clean.
      const args = ['python', 'install', minor, '--install-dir', dir, '--no-bin', ...(m.platform === 'win32' ? ['--no-registry'] : [])]
      // uv checks each Python download against the hash it ships with, so a mirror of the builds is safe to hand it. A
      // mirror may lack the build this uv asks for, which only asking tells, so the sources are tried in turn.
      let failure = new Error('没有可用的下载源')
      for (const { source, env } of await net.envsToTry('python-build-standalone')) {
        // A removal waits for the install, which need not go on to the next source.
        job.signal.throwIfAborted()
        let said = ''
        const result = await m.run(tool, args, {
          inherit: false,
          env: { ...inherited, ...env },
          signal: job.signal,
          timeout: 15 * 60_000,
          failed: (stderr) => (said = stderr),
        })
        job.signal.throwIfAborted()
        if (result !== null) {
          // Which source served it tells a slow or failing mirror apart when a user sends the log.
          console.log(`[components] python: uv installed Python ${minor} from ${source.name}`)
          return
        }
        const lines = said.split('\n').flatMap((line) => line.trim() || [])
        const { message, detail } = installFailure(new UvError(`python install ${minor}`, lines, null), `安装 Python ${minor} 时出错：重试`)
        failure = new Error(message, { cause: `「${source.name}」\n${detail}` })
      }
      throw failure
    },
  }
}

/** The oldest FFmpeg major taken from the machine; with an older one the app's build is used, so consumers handle 6 and later only. */
export const MIN_FFMPEG = 6

/**
 * The FFmpeg build the app downloads: BtbN's static LGPL builds (github.com/BtbN/FFmpeg-Builds, now published under
 * FFmpeg-Builds/FFmpeg-Builds) of the 9.0 release branch. A month's last autobuild is kept for two years, where the
 * daily ones go after two weeks, so the pin stays downloadable. LGPL keeps GPL code such as libx264 out of what the
 * app hands the user; such a build encodes AV1 with SVT-AV1 and VP9 with libvpx. Nobody publishes a maintained
 * static LGPL build for macOS, so there the app comes with one of the same version, which its packaging compiles
 * (apps/desktop/scripts/ffmpeg-mac.mjs).
 */
const FFMPEG = {
  version: '9.0.2',
  release: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-10-31-12-59',
  assets: {
    'linux-x64': {
      name: 'ffmpeg-n9.0.2-39-g7adfbe40dc-linux64-lgpl-9.0.tar.xz',
      size: 136027168,
      sha256: '6046d6731b26f58887e953561551d254a6eec9fbca4100dfeab56e19af8328d5',
    },
    'linux-arm64': {
      name: 'ffmpeg-n9.0.2-39-g7adfbe40dc-linuxarm64-lgpl-9.0.tar.xz',
      size: 116688828,
      sha256: '3d1f66827a73ce5a446312bc4924234dc1515726d3743e2df35c0177e1f82128',
    },
    'win32-x64': {
      name: 'ffmpeg-n9.0.2-39-g7adfbe40dc-win64-lgpl-9.0.zip',
      size: 168715328,
      sha256: '9d37c564e0d01c18cde184a079fa6ef04d7d2783ada41da81d04165cc8f1a650',
    },
    'win32-arm64': {
      name: 'ffmpeg-n9.0.2-39-g7adfbe40dc-winarm64-lgpl-9.0.zip',
      size: 117554579,
      sha256: 'd1981518b99a1c05d6b864200b1ac9459b09e2ee174feffe84b6e6bb0bfa79e2',
    },
  } as Record<string, { name: string; size: number; sha256: string }>,
}

/** The pinned FFmpeg download for this platform and processor, or null when the app has none. */
export function ffmpegAsset(platform: string, arch: string): { name: string; url: string; size: number; sha256: string } | null {
  const asset = FFMPEG.assets[`${platform}-${arch}`]
  return asset ? { ...asset, url: `${FFMPEG.release}/${asset.name}` } : null
}

/** The names in `ffmpeg -encoders`' list, which starts after a line of dashes that ends the legend. */
const encodersOf = (text: string) => [...(text.split(/^ -+$/m)[1] ?? '').matchAll(/^ [VAS]\S{5} +(\S+)/gm)].map((e) => e[1]!)

function ffmpeg(m: Machine, root: string, net: RuntimeNet, shipped?: string): Runtime {
  const dir = join(root, 'ffmpeg')
  /** The FFmpeg at `path` when it is recent enough and has its ffprobe beside it, which video consumers use too. */
  const check = async (path: string): Promise<Found | null> => {
    const v = /^ffmpeg version n?(\d+)\.(\d+)(?:\.(\d+))?/m.exec((await m.run(path, ['-version'])) ?? '')
    if (!v || Number(v[1]) < MIN_FFMPEG || !(await m.exists(join(dirname(path), exe(m, 'ffprobe'))))) return null
    const version = v.slice(1).filter(Boolean).join('.')
    // A list that did not come (a timeout, a crash) is unknown, not empty, so it is left out rather than read as none.
    const listed = await m.run(path, ['-hide_banner', '-encoders'])
    return listed === null ? { path, version } : { path, version, encoders: encodersOf(listed) }
  }
  const system = async () => {
    const path = await onPath(m, 'ffmpeg')
    return path ? check(path) : null
  }
  return {
    id: 'ffmpeg',
    dir,
    async unusable() {
      // Where the app has none to download, the machine's own is used.
      if (ffmpegAsset(m.platform, m.arch) || (await system())) return null
      if (shipped) {
        let said = ''
        await m.run(join(shipped, exe(m, 'ffmpeg')), ['-version'], { failed: (stderr) => (said = stderr.trim()) })
        const { message, detail } = behindSentence('应用内置的 FFmpeg 无法运行：请重新安装 PiCreation', new Error(said))
        return { reason: message, detail }
      }
      return {
        reason:
          m.platform === 'darwin'
            ? '没有可用的 FFmpeg：请用 brew install ffmpeg 安装（不含 libass，不能烧录字幕），再点「重新检查」'
            : `PiCreation 不提供这个系统的 FFmpeg：请自行安装 ${MIN_FFMPEG} 或更高版本，再点「重新检查」`,
      }
    },
    system,
    async ours() {
      if (shipped) {
        const found = await check(join(shipped, exe(m, 'ffmpeg')))
        if (found) return { ...found, bundled: true }
        console.warn(`[components] the FFmpeg that came with the app does not run: ${shipped}`)
      }
      for (const version of await versions(dir)) {
        const found = await check(join(dir, version, 'bin', exe(m, 'ffmpeg')))
        if (found) return found
      }
      return null
    },
    async latest() {
      const asset = ffmpegAsset(m.platform, m.arch)
      return asset ? { version: FFMPEG.version, size: asset.size } : null
    },
    async install(job) {
      const asset = ffmpegAsset(m.platform, m.arch)
      if (!asset) throw new Error('PiCreation 不提供这个系统的 FFmpeg')
      let archive = join(dir, '.downloads', asset.name)
      await net.download({ urls: [asset.url], target: archive, size: asset.size, sha256: asset.sha256 }, job.signal, job.progress)
      if (archive.endsWith('.xz')) {
        // Node reads no xz, and the Linux builds come only as .tar.xz; xz only unpacks it to a tar, which `extract`
        // then reads with its own checks on every path. Every Linux distribution's package tools depend on xz.
        const xz = await onPath(m, 'xz')
        if (!xz) throw new Error('缺少系统的 xz 工具，无法解压 FFmpeg：请用系统的软件包管理器安装 xz（xz-utils）')
        if ((await m.run(xz, ['--decompress', '--force', archive], { timeout: 10 * 60_000 })) === null)
          throw new Error(`xz 无法解压 ${asset.name}`)
        archive = archive.slice(0, -'.xz'.length)
      }
      const staging = join(dir, '.staging')
      await rm(staging, { recursive: true, force: true })
      // The archive also holds ffplay, the docs and the headers, which nothing here uses.
      await extract(archive, staging, { only: (p) => /(^|\/)bin\/ff(mpeg|probe)(\.exe)?$/.test(p) })
      const bin = (await readdir(staging, { recursive: true })).find((p) => /(^|[\\/])bin[\\/]ffmpeg(\.exe)?$/.test(p))
      if (!bin || !(await m.exists(join(staging, dirname(bin), exe(m, 'ffprobe')))))
        throw new Error(`${asset.name} 里没有 ffmpeg 和 ffprobe`)
      await rm(join(dir, FFMPEG.version), { recursive: true, force: true })
      await mkdir(join(dir, FFMPEG.version), { recursive: true })
      await rename(join(staging, dirname(bin)), join(dir, FFMPEG.version, 'bin'))
      for (const old of (await versions(dir)).filter((v) => v !== FFMPEG.version))
        await rm(join(dir, old), { recursive: true, force: true })
      await rm(join(dir, '.downloads'), { recursive: true, force: true })
      await rm(staging, { recursive: true, force: true })
    },
  }
}

/**
 * NVIDIA's libraries the app can provide, one row each: the PyPI package that ships them and the file that shows they
 * are there. Adding a library (cuFFT, NVRTC, NCCL…) is one more row.
 */
const CUDA_LIBRARIES: {
  id: ComponentId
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
    major: 12,
    pypi: 'nvidia-cublas-cu12',
    file: { linux: 'libcublasLt.so.12', win32: 'cublasLt64_12.dll' },
  },
  {
    id: 'cuda-13',
    major: 13,
    pypi: 'nvidia-cublas',
    file: { linux: 'libcublasLt.so.13', win32: 'cublasLt64_13.dll' },
  },
  {
    id: 'cudart-12',
    major: 12,
    pypi: 'nvidia-cuda-runtime-cu12',
    file: { linux: 'libcudart.so.12', win32: 'cudart64_12.dll' },
  },
  {
    id: 'cudnn-12',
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
    dir,
    cuda: row.major,
    async unusable() {
      // A driver that does not answer in time cannot be used either; its message says to try again.
      const { driver, reason, detail } = await gpu.devices().then(
        (devices) => {
          const found = devices.find((d) => d.vendor === 'nvidia')?.driver ?? null
          return { driver: found, reason: driverProblem(found, `${row.major}`, m.platform), detail: undefined }
        },
        (error: unknown) => {
          const { message, detail } = worded(error)
          return { driver: 'unknown', reason: message, detail }
        },
      )
      // With no NVIDIA driver there is no NVIDIA GPU to update one for.
      return reason ? { reason, detail, ...(driver ? { link: DRIVER_PAGE } : {}) } : null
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

/** The app's runtimes; `shippedFfmpeg` is the folder of the FFmpeg that came with the app, where one did. */
export function runtimes(m: Machine, root: string, net: RuntimeNet, gpu: Pick<Gpu, 'devices'>, shippedFfmpeg?: string): Runtime[] {
  const tool = uv(m, root, net)
  return [
    tool,
    python(m, root, net, async () => (await tool.ours()) ?? (await tool.system())),
    ffmpeg(m, root, net, shippedFfmpeg),
    ...CUDA_LIBRARIES.map((row) => cuda(m, root, net, row, gpu)),
  ]
}
