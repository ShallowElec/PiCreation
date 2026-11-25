/**
 * The Python environment the diffusers server runs in, offered as the backend's one engine item: nothing is installed
 * until the user asks. Installing runs `uv sync --frozen` on the plugin's python/ project, so every package is the one
 * uv.lock pins with its hash, into env/ in the plugin's data folder, with the PyTorch build for this machine's NVIDIA
 * driver. env/picreation.json records the lock it was made from; with a newer lock the environment is not used until
 * it is updated. uv downloads into a cache of the plugin's own, on the same disk so its files are linked rather than
 * copied, and deleted after the install; the Python uv downloads for it lives beside them.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { Library, LibraryItem, LibraryState, LogLevel, PluginServices } from '@picreation/plugin-api'

const ID = 'engine:diffusers'

export interface Gpu {
  /** Compute capability, e.g. 8.9. */
  major: number
  minor: number
  driver: string
}

export type Flavour = 'cu126' | 'cu130'

/** The oldest driver each PyTorch build runs on (CUDA 12.6 and 13.0 release notes, minor version compatibility). */
const MIN_DRIVER: Record<Flavour, { linux: number[]; win32: number[] }> = {
  cu126: { linux: [525, 60, 13], win32: [528, 33] },
  cu130: { linux: [580, 65, 6], win32: [580, 88] },
}

function atLeast(driver: string, need: number[]): boolean {
  const have = driver.split('.').map(Number)
  for (let i = 0; i < need.length; i++) if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) > need[i]!
  return true
}

/**
 * The PyTorch build for this GPU, or why none runs. CUDA 13.0 dropped GPUs before Turing (7.5) and is the only one here
 * built for Blackwell (10.0 and up); CUDA 12.6 covers older drivers and GPUs.
 */
export function flavourFor(gpu: Gpu | null, platform: string): { flavour: Flavour } | { problem: string } {
  if (platform !== 'linux' && platform !== 'win32') return { problem: 'Diffusers 本地引擎目前只支持 Linux 和 Windows' }
  if (!gpu) return { problem: '没有找到 NVIDIA 显卡：Diffusers 本地引擎需要 NVIDIA 显卡和驱动' }
  const os = platform
  const turing = gpu.major > 7 || (gpu.major === 7 && gpu.minor >= 5)
  if (turing && atLeast(gpu.driver, MIN_DRIVER.cu130[os])) return { flavour: 'cu130' }
  if (gpu.major >= 10) return { problem: `显卡驱动 ${gpu.driver} 太旧，这块显卡需要 ${MIN_DRIVER.cu130[os].join('.')} 或更新的驱动` }
  if (atLeast(gpu.driver, MIN_DRIVER.cu126[os])) return { flavour: 'cu126' }
  return { problem: `显卡驱动 ${gpu.driver} 太旧，需要 ${MIN_DRIVER.cu126[os].join('.')} 或更新的驱动` }
}

/** The first NVIDIA GPU, from nvidia-smi; null without one, without a driver or without the tool. */
async function probeGpu(): Promise<Gpu | null> {
  const out = await promisify(execFile)('nvidia-smi', ['--query-gpu=compute_cap,driver_version', '--format=csv,noheader'], {
    timeout: 6000,
    windowsHide: true,
  }).catch((error: { killed?: boolean }) => {
    if (error.killed) throw new Error('nvidia-smi 6 秒内没有回答，无法确认显卡，请稍后重试')
    return null
  })
  const [cap, driver] =
    out?.stdout
      .split(/\r?\n/)[0]
      ?.split(',')
      .map((s) => s.trim()) ?? []
  const [major, minor] = (cap ?? '').split('.').map(Number)
  return driver && Number.isInteger(major) && Number.isInteger(minor) ? { major: major!, minor: minor!, driver } : null
}

const UNITS: Record<string, number> = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 }

/**
 * Follows uv's output for a share done: uv names each large package as it starts downloading, with its size, and again
 * when it is in. Downloads are most of the time an install takes; unpacking into the environment is quick.
 */
export class SyncProgress {
  readonly #sizes = new Map<string, number>()
  #done = 0
  #installed = false

  line(line: string): void {
    const started = /^Downloading (\S+) \(([\d.]+)(B|KiB|MiB|GiB)\)$/.exec(line)
    if (started) this.#sizes.set(started[1]!, Number(started[2]) * UNITS[started[3]!]!)
    const finished = /^\s+Downloading (\S+)$/.exec(line)
    if (finished) this.#done += this.#sizes.get(finished[1]!) ?? 0
    if (/^(Installed|Audited) \d+ package/.test(line)) this.#installed = true
  }

  get fraction(): number {
    if (this.#installed) return 0.98
    const total = [...this.#sizes.values()].reduce((sum, size) => sum + size, 0)
    return total ? 0.05 + 0.9 * (this.#done / total) : 0.02
  }
}

export interface EnvHooks {
  components: PluginServices['components']
  log(message: string, level: LogLevel): void
  /** The machine's GPU; nvidia-smi's unless a test says otherwise. */
  gpu?(): Promise<Gpu | null>
  /** The environment was installed or removed; resolves once nothing runs from the old one any more. */
  changed(): Promise<void>
}

interface Job {
  child: ChildProcess | null
  progress: SyncProgress
  cancelled: boolean
  /** uv's error lines, the reason it failed. */
  errors: string[]
  /** Settles when the install has ended, however it did. */
  done: Promise<void>
}

interface Marker {
  lock: string
  flavour: Flavour
}

export class PythonEnv implements Library {
  readonly #dir: string
  readonly #cache: string
  readonly #pythons: string
  readonly #project: string
  readonly #hooks: EnvHooks
  readonly #listeners = new Set<() => void>()
  #marker: Marker | null = null
  #lock = ''
  #job: Job | null = null
  #problem: string | undefined

  /** `dataDir` is the plugin's own folder; `project` the python/ folder with pyproject.toml and uv.lock. */
  constructor(dataDir: string, project: string, hooks: EnvHooks) {
    this.#dir = join(dataDir, 'env')
    this.#cache = join(dataDir, 'uv-cache')
    this.#pythons = join(dataDir, 'python')
    this.#project = project
    this.#hooks = hooks
  }

  /** Reads what is installed, and tells the listeners. */
  async start(): Promise<void> {
    this.#lock = createHash('sha256')
      .update(await readFile(join(this.#project, 'uv.lock')))
      .digest('hex')
    this.#marker = null
    this.#problem = undefined
    try {
      this.#marker = JSON.parse(await readFile(this.#markerFile, 'utf8')) as Marker
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT')
        this.#problem = `运行环境的记录无法读取，请重新安装（${error instanceof Error ? error.message : String(error)}）`
    }
    this.#changed()
  }

  get #markerFile(): string {
    return join(this.#dir, 'picreation.json')
  }

  /** The environment's Python once installed from the plugin's lock, else null. */
  python(): string | null {
    if (!this.#marker || this.#marker.lock !== this.#lock || this.#job || this.#problem) return null
    return process.platform === 'win32' ? join(this.#dir, 'Scripts', 'python.exe') : join(this.#dir, 'bin', 'python')
  }

  state(): LibraryState {
    const base = {
      id: ID,
      kind: 'engine',
      name: 'Diffusers 运行环境',
      note: 'PyTorch 与 Hugging Face diffusers，安装后约占 5.5 GB',
    } as const
    let item: LibraryItem
    if (this.#job) item = { ...base, state: 'downloading', progress: { fraction: this.#job.progress.fraction } }
    else if (this.#problem) item = { ...base, state: 'failed', problem: this.#problem }
    else if (this.#marker) item = { ...base, state: this.#marker.lock === this.#lock ? 'installed' : 'update', active: true }
    else item = { ...base, state: 'available', recommended: true }
    return { items: [item] }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  download(id: string): void {
    if (id !== ID || this.#job) return
    this.#problem = undefined
    const job: Job = { child: null, progress: new SyncProgress(), cancelled: false, errors: [], done: Promise.resolve() }
    this.#job = job
    this.#changed()
    void this.#hooks.changed()
    job.done = this.#install(job)
      .then(
        () => this.#hooks.log('the Python environment is installed', 'info'),
        (error: unknown) => {
          if (job.cancelled) return
          this.#problem = error instanceof Error ? error.message : String(error)
          this.#hooks.log(`the Python environment did not install: ${this.#problem}`, 'error')
        },
      )
      .finally(() => {
        this.#job = null
        this.#changed()
        void this.#hooks.changed()
      })
  }

  async #install(job: Job): Promise<void> {
    const found = flavourFor(await (this.#hooks.gpu ?? probeGpu)(), process.platform)
    if ('problem' in found) throw new Error(found.problem)
    const uv = await this.#hooks.components.need('uv')
    // The old environment is not used while it changes; it counts as installed again only once the sync is through.
    await rm(this.#markerFile, { force: true })
    this.#marker = null
    if (job.cancelled) throw new Error('cancelled')
    // Python 3.12, which every locked package has wheels for, and only one uv keeps in the data folder: a Python found on
    // the machine could be uninstalled by its owner and leave the environment broken with no reason shown.
    const args = ['sync', '--frozen', '--no-dev', '--extra', found.flavour, '--project', this.#project, '--python', '3.12']
    const env = {
      ...process.env,
      UV_PROJECT_ENVIRONMENT: this.#dir,
      UV_CACHE_DIR: this.#cache,
      UV_PYTHON_INSTALL_DIR: this.#pythons,
      UV_PYTHON_PREFERENCE: 'only-managed',
    }
    const child = spawn(uv, args, { env, windowsHide: true })
    job.child = child
    const lines = (input: NodeJS.ReadableStream) =>
      createInterface({ input }).on('line', (line) => {
        job.progress.line(line)
        if (/^error:/.test(line) || (job.errors.length && /^\s/.test(line))) job.errors.push(line.trim())
        this.#hooks.log(`uv: ${line}`, /^(error|warning)/i.test(line) ? 'warn' : 'info')
        this.#changed()
      })
    lines(child.stdout)
    lines(child.stderr)
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    if (job.cancelled) throw new Error('cancelled')
    if (code !== 0) throw new Error(`uv 安装失败${job.errors.length ? `：${job.errors.join(' ')}` : `（代码 ${code}）`}`)
    // The cache only saves disk; an environment that installed is not failed because its cache stays (a virus scanner
    // holding a file on Windows, say).
    await rm(this.#cache, { recursive: true, force: true }).catch((error: unknown) =>
      this.#hooks.log(`could not delete the uv cache ${this.#cache}: ${String(error)}`, 'warn'),
    )
    const marker: Marker = { lock: this.#lock, flavour: found.flavour }
    await writeFile(this.#markerFile, JSON.stringify(marker))
    this.#marker = marker
  }

  cancel(id: string): void {
    if (id !== ID || !this.#job) return
    this.#job.cancelled = true
    this.#job.child?.kill()
  }

  /** Deletes the environment once neither uv nor the server runs from it. */
  async remove(id: string): Promise<void> {
    if (id !== ID) return
    this.cancel(id)
    await this.#job?.done
    this.#marker = null
    this.#problem = undefined
    this.#changed()
    await this.#hooks.changed()
    for (const dir of [this.#dir, this.#cache, this.#pythons]) await rm(dir, { recursive: true, force: true })
    this.#changed()
  }

  refresh(): Promise<void> {
    return this.start()
  }
}
