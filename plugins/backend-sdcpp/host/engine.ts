/**
 * The stable-diffusion.cpp engine: which build of one pinned upstream release fits this machine, installing it into
 * `<dataDir>/engine/<tag>-<variant>/`, and running its sd-server under the kernel. Upstream publishes a release for
 * every commit, so one tag is pinned here with each archive's SHA-256 and moved on deliberately. What the builds of
 * master-1141-e637c7b are (from its assets):
 * - Windows x64: CUDA 12, Vulkan and CPU. The CUDA build leaves out the CUDA runtime, which upstream ships as an archive
 *   of its own (cudart64_12, cublas64_12, cublasLt64_12) to unpack beside sd-server.exe; the app's `cuda-12` component
 *   has cuBLAS but not cudart, so that archive is installed with it.
 * - Linux x86_64: Vulkan and CPU, no CUDA build; built on Ubuntu 26.04 and loading their libraries from beside the
 *   program ($ORIGIN).
 * - macOS arm64: one build, with Metal.
 * Each archive holds its files at the top, sd-server among them.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { access, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  GpuDevice,
  Library,
  LibraryItem,
  LibraryState,
  LogLevel,
  PluginServices,
  ProcessService,
  Supervised,
} from '@picreation/plugin-api'

export type Variant = 'cuda12' | 'vulkan' | 'cpu' | 'metal'
export interface Asset {
  name: string
  size: number
  sha256: string
}
export interface Release {
  tag: string
  /** By `<platform>-<arch>` as Node names them, the archives each build unpacks from, in order. */
  builds: Record<string, Partial<Record<Variant, Asset[]>>>
}

export const RELEASE: Release = {
  tag: 'master-1141-e637c7b',
  builds: {
    'win32-x64': {
      cuda12: [
        {
          name: 'sd-master-e637c7b-bin-win-cuda12-x64.zip',
          size: 412901652,
          sha256: '47e70997b28054176c81cf5a6cfec883133674677828c1b0c0f48af701fb0a3b',
        },
        {
          name: 'cudart-sd-bin-win-cu12-x64.zip',
          size: 563452046,
          sha256: 'fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d',
        },
      ],
      vulkan: [
        {
          name: 'sd-master-e637c7b-bin-win-vulkan-x64.zip',
          size: 31077171,
          sha256: '85759479401535711cf8c43e60de9e64ff67a30fbbb76828eb20dcca432155fa',
        },
      ],
      cpu: [
        {
          name: 'sd-master-e637c7b-bin-win-cpu-x64.zip',
          size: 19123577,
          sha256: 'dae8a190227736d987486ab7d7697616ad1dea872f758e5ca550ad7e6692311c',
        },
      ],
    },
    'linux-x64': {
      vulkan: [
        {
          name: 'sd-master-e637c7b-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip',
          size: 44035900,
          sha256: '70c577cfe447f3550a93e3973cc67f635e2f2676b4ada9c92b2e2b52a90f6bbc',
        },
      ],
      cpu: [
        {
          name: 'sd-master-e637c7b-bin-Linux-Ubuntu-26.04-x86_64.zip',
          size: 30952119,
          sha256: 'abe1561e7b706394a1a242c4d9480cc0391845dbc28dcd258843e98eb7948010',
        },
      ],
    },
    'darwin-arm64': {
      metal: [
        {
          name: 'sd-master-e637c7b-bin-Darwin-macOS-26.7.2-arm64.zip',
          size: 39906958,
          sha256: '50f4fe2d0b28e9c3a1155cdab859042c3355e543792b07da760c6aba56d18380',
        },
      ],
    },
  },
}

const urlOf = (tag: string, asset: Asset) => `https://github.com/leejet/stable-diffusion.cpp/releases/download/${tag}/${asset.name}`

const VARIANT_NAMES: Record<Variant, string> = {
  cuda12: 'CUDA 12，NVIDIA 显卡',
  vulkan: 'Vulkan，NVIDIA、AMD 和 Intel 显卡',
  cpu: '只用 CPU，很慢',
  metal: 'Metal，Apple 芯片',
}

/** The CUDA 12 floor of NVIDIA's minor version compatibility on Windows, the only system with a CUDA build. */
const CUDA12_DRIVER = '528.33'

function atLeast(have: string, need: string): boolean {
  const [x, y] = [have, need].map((v) => v.split('.').map(Number))
  for (let i = 0; i < Math.max(x!.length, y!.length); i++) {
    const d = (x![i] ?? 0) - (y![i] ?? 0)
    if (d) return d > 0
  }
  return true
}

/**
 * The build to suggest among those `offered`: Metal where there is one (Apple), CUDA for an NVIDIA driver that runs
 * it, Vulkan for any other GPU (and an NVIDIA one whose driver is too old for CUDA), else the CPU.
 */
export function recommend(devices: GpuDevice[], offered: Variant[]): Variant | null {
  if (offered.includes('metal')) return 'metal'
  const nvidia = devices.find((d) => d.vendor === 'nvidia')
  if (nvidia?.driver && offered.includes('cuda12') && atLeast(nvidia.driver, CUDA12_DRIVER)) return 'cuda12'
  if (devices.some((d) => d.vendor !== 'apple') && offered.includes('vulkan')) return 'vulkan'
  return offered.includes('cpu') ? 'cpu' : null
}

const serverIn = (dir: string) => join(dir, process.platform === 'win32' ? 'sd-server.exe' : 'sd-server')

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

export interface EngineHooks extends Pick<PluginServices, 'downloads' | 'archive'> {
  devices(): Promise<GpuDevice[]>
  /** The engine in use changed; resolves once the old one is stopped. */
  engineChanged(): Promise<void>
  log(message: string, level: LogLevel): void
}

interface Installed {
  dir: string
  tag: string
  variant: Variant
}

/**
 * The engine builds as library items: one per build this machine has, the recommended one marked. What is installed is
 * read from disk and what downloads from the queue, so both carry on through a restart; the build in use is kept in
 * `engine/engine.json`.
 */
export class Engines implements Library {
  readonly #root: string
  readonly #hooks: EngineHooks
  readonly #release: Release
  readonly #offered: Partial<Record<Variant, Asset[]>>
  readonly #listeners = new Set<() => void>()
  #installed: Installed[] = []
  #active: string | undefined
  #recommended: Variant | null = null
  /** Builds being unpacked after their download. */
  readonly #unpacking = new Set<Variant>()
  /** Why an install failed after its download. */
  readonly #failed = new Map<string, string>()

  constructor(dataDir: string, hooks: EngineHooks, release = RELEASE, platform = `${process.platform}-${process.arch}`) {
    this.#root = join(dataDir, 'engine')
    this.#hooks = hooks
    this.#release = release
    this.#offered = release.builds[platform] ?? {}
  }

  async start(): Promise<void> {
    const saved = await readFile(join(this.#root, 'engine.json'), 'utf8').then(
      (text) => JSON.parse(text) as { active?: string },
      () => ({}) as { active?: string },
    )
    this.#active = saved.active
    await rm(join(this.#root, '.staging'), { recursive: true, force: true })
    await this.#read()
    this.#hooks.downloads.onProgress(() => this.#changed())
    // Without the GPUs' answer nothing is marked recommended; the builds can still be installed.
    void this.#hooks.devices().then(
      (devices) => {
        this.#recommended = recommend(devices, Object.keys(this.#offered) as Variant[])
        this.#changed()
      },
      (error: Error) => this.#hooks.log(`could not look at the GPUs: ${error.message}`, 'warn'),
    )
  }

  /** The folder of the engine in use, when it is installed. */
  engine(): { dir: string; tag: string; variant: Variant } | null {
    const found = this.#installed.find((e) => e.dir === this.#active)
    return found ? { ...found, dir: join(this.#root, found.dir) } : null
  }

  state(): LibraryState {
    const variants = new Set([...(Object.keys(this.#offered) as Variant[]), ...this.#installed.map((e) => e.variant)])
    return { items: [...variants].map((v) => this.#item(v)) }
  }

  #item(variant: Variant): LibraryItem {
    const id = `engine:${variant}`
    const installed = this.#installed.find((e) => e.variant === variant)
    const assets = this.#offered[variant] ?? []
    const update = !!installed && assets.length > 0 && installed.tag !== this.#release.tag
    const files = assets.map((a) => this.#archiveOf(a))
    const mine = this.#hooks.downloads.list().filter((d) => files.includes(d.file))
    const running = mine.filter((d) => d.state === 'queued' || d.state === 'running' || d.state === 'paused')
    const problem = this.#failed.get(id) ?? mine.find((d) => d.state === 'failed')?.problem
    const size = assets.reduce((sum, a) => sum + a.size, 0)
    const status: Pick<LibraryItem, 'state' | 'progress' | 'problem'> = this.#unpacking.has(variant)
      ? { state: 'downloading', progress: { fraction: 1 } }
      : running.length
        ? { state: 'downloading', progress: { fraction: size ? running.reduce((sum, d) => sum + d.bytes, 0) / size : 0 } }
        : installed
          ? { state: update ? 'update' : 'installed' }
          : problem
            ? { state: 'failed', problem }
            : { state: 'available' }
    return {
      id,
      kind: 'engine',
      name: `stable-diffusion.cpp ${installed?.tag ?? this.#release.tag}`,
      note: VARIANT_NAMES[variant] + (update ? `；可更新至 ${this.#release.tag}` : ''),
      ...(assets.length && (!installed || update) ? { size } : {}),
      ...status,
      ...(installed && installed.dir === this.#active ? { active: true } : {}),
      ...(variant === this.#recommended ? { recommended: true } : {}),
    }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  #archiveOf(asset: Asset): string {
    return join(this.#root, '.downloads', asset.name)
  }

  async #read(): Promise<void> {
    this.#installed = []
    for (const entry of await readdir(this.#root, { withFileTypes: true }).catch(() => [])) {
      const match = /^(.+)-(cuda12|vulkan|cpu|metal)$/.exec(entry.name)
      if (entry.isDirectory() && match && (await exists(serverIn(join(this.#root, entry.name))))) {
        this.#installed.push({ dir: entry.name, tag: match[1]!, variant: match[2] as Variant })
      }
    }
  }

  async #use(dir: string | undefined): Promise<void> {
    this.#active = dir
    await mkdir(this.#root, { recursive: true })
    await writeFile(join(this.#root, 'engine.json'), JSON.stringify(dir ? { active: dir } : {}))
    await this.#hooks.engineChanged()
  }

  download(id: string): void {
    this.#failed.delete(id)
    void this.#install(id.slice('engine:'.length) as Variant)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#hooks.log(`install of ${id} failed: ${message}`, 'error')
        this.#failed.set(id, message)
      })
      .finally(() => this.#changed())
    this.#changed()
  }

  async #install(variant: Variant): Promise<void> {
    const assets = this.#offered[variant]
    if (!assets) throw new Error('这台电脑上没有这个版本')
    const tag = this.#release.tag
    // The queue checks each archive against its SHA-256 and deletes one that does not match.
    const ids = await Promise.all(
      assets.map((asset) =>
        this.#hooks.downloads.enqueue({
          urls: [urlOf(tag, asset)],
          file: `engine/.downloads/${asset.name}`,
          into: 'data',
          name: `stable-diffusion.cpp ${tag}（${VARIANT_NAMES[variant]}）`,
          size: asset.size,
          sha256: asset.sha256,
        }),
      ),
    )
    const done = await Promise.all(ids.map((d) => this.#hooks.downloads.finished(d))).then(
      () => true,
      () => false,
    )
    // A download that failed or was cancelled says so in the queue.
    if (!done) return
    this.#unpacking.add(variant)
    this.#changed()
    const dir = `${tag}-${variant}`
    const staging = join(this.#root, '.staging', dir)
    try {
      await rm(staging, { recursive: true, force: true })
      await mkdir(staging, { recursive: true })
      for (const asset of assets) await this.#hooks.archive.extract(this.#archiveOf(asset), staging)
      if (!(await exists(serverIn(staging)))) throw new Error('引擎包中缺少 sd-server')
      if (process.platform !== 'win32') await chmod(serverIn(staging), 0o755)
      await rm(join(this.#root, dir), { recursive: true, force: true })
      await rename(staging, join(this.#root, dir))
      for (const asset of assets) await rm(this.#archiveOf(asset), { force: true })
    } finally {
      await rm(staging, { recursive: true, force: true })
      this.#unpacking.delete(variant)
    }
    const older = this.#installed.filter((e) => e.variant === variant && e.dir !== dir)
    await this.#read()
    if (!this.engine() || older.some((e) => e.dir === this.#active)) await this.#use(dir)
    for (const e of older) await rm(join(this.#root, e.dir), { recursive: true, force: true })
    await this.#read()
  }

  cancel(id: string): void {
    const files = (this.#offered[id.slice('engine:'.length) as Variant] ?? []).map((a) => this.#archiveOf(a))
    for (const d of this.#hooks.downloads.list()) if (files.includes(d.file)) this.#hooks.downloads.cancel(d.id)
  }

  async remove(id: string): Promise<void> {
    this.#failed.delete(id)
    const dirs = this.#installed.filter((e) => `engine:${e.variant}` === id).map((e) => e.dir)
    if (this.#active && dirs.includes(this.#active)) await this.#use(this.#installed.find((e) => !dirs.includes(e.dir))?.dir)
    for (const dir of dirs) await rm(join(this.#root, dir), { recursive: true, force: true })
    await this.#read()
    this.#changed()
  }

  async use(id: string): Promise<void> {
    const engine = this.#installed.find((e) => `engine:${e.variant}` === id)
    if (!engine) throw new Error('这个引擎还没有安装')
    await this.#use(engine.dir)
    this.#changed()
  }

  /** The release is pinned, so there is no list to fetch: what is on disk is read again. */
  async refresh(): Promise<void> {
    await this.#read()
    this.#changed()
  }
}

/** A running sd-server: its address, and the headers every request to it needs. */
export interface Server {
  url: string
  headers: Record<string, string>
}

/**
 * sd-server of the engine in `dir`, supervised by the kernel on a free loopback port, with `work` as its working
 * folder. It gets a new API key every time, so other programs on this machine cannot use it; the key goes in a file
 * only this user reads, which keeps it off the command line. The file is written at once, not awaited, so of two
 * calls in a row the later one's key is the one on disk when its server starts. sd-server has no health route, and
 * `/` is the one route it answers without the key, so that is how the kernel knows it is up.
 */
export function supervise(processes: ProcessService, dir: string, work: string): { program: Supervised; ready(): Promise<Server> } {
  const key = randomBytes(32).toString('hex')
  const keyFile = join(work, 'api-key')
  mkdirSync(work, { recursive: true })
  // The mode applies only to a file it creates.
  rmSync(keyFile, { force: true })
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600 })
  const program = processes.supervise({
    name: 'sd-server',
    command: serverIn(dir),
    args: ['--listen-ip', '127.0.0.1', '--listen-port', '{port}', '--api-key-file', keyFile, '--no-media-view'],
    cwd: work,
    port: true,
    ready: { http: '/' },
    restart: {},
  })
  return {
    program,
    async ready() {
      const { port } = await program.ready()
      return { url: `http://127.0.0.1:${port}`, headers: { authorization: `Bearer ${key}` } }
    },
  }
}
