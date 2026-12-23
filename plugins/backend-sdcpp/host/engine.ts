/**
 * The stable-diffusion.cpp engine: which build of one pinned upstream release fits this machine, installing it into
 * `<dataDir>/engine/<tag>-<variant>/`, and running its sd-server under the kernel. Upstream publishes a release for
 * every commit, so one tag is pinned here with each archive's SHA-256 and moved on deliberately. What the builds of
 * master-1141-e637c7b are (from its assets):
 * - Windows x64: CUDA 12, Vulkan and CPU. The CUDA build leaves out the CUDA runtime and cuBLAS (cudart64_12,
 *   cublas64_12, cublasLt64_12), which upstream ships as an archive of its own; they are the app's `cudart-12` and
 *   `cuda-12` components, shared with other plugins, so the build loads those instead.
 * - Linux x86_64: Vulkan and CPU, no CUDA build; built on Ubuntu 26.04 and loading their libraries from beside the
 *   program ($ORIGIN).
 * - macOS arm64: one build, with Metal.
 * Each build is one archive holding its files at the top, sd-server among them.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { access, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ComponentId,
  GpuDevice,
  Library,
  LibraryItem,
  LibraryState,
  LogLevel,
  OfferedFile,
  PluginServices,
  ProcessService,
  StartFailure,
  Supervised,
} from '@picreation/plugin-api'
import { runsMore } from './models.ts'

export type Variant = 'cuda12' | 'vulkan' | 'cpu' | 'metal'
export interface Asset {
  name: string
  size: number
  sha256: string
}
export interface Release {
  tag: string
  /** By `<platform>-<arch>` as Node names them, the archive of each build. */
  builds: Record<string, Partial<Record<Variant, Asset>>>
}

export const RELEASE: Release = {
  tag: 'master-1141-e637c7b',
  builds: {
    'win32-x64': {
      cuda12: {
        name: 'sd-master-e637c7b-bin-win-cuda12-x64.zip',
        size: 412901652,
        sha256: '47e70997b28054176c81cf5a6cfec883133674677828c1b0c0f48af701fb0a3b',
      },
      vulkan: {
        name: 'sd-master-e637c7b-bin-win-vulkan-x64.zip',
        size: 31077171,
        sha256: '85759479401535711cf8c43e60de9e64ff67a30fbbb76828eb20dcca432155fa',
      },
      cpu: {
        name: 'sd-master-e637c7b-bin-win-cpu-x64.zip',
        size: 19123577,
        sha256: 'dae8a190227736d987486ab7d7697616ad1dea872f758e5ca550ad7e6692311c',
      },
    },
    'linux-x64': {
      vulkan: {
        name: 'sd-master-e637c7b-bin-Linux-Ubuntu-26.04-x86_64-vulkan.zip',
        size: 44035900,
        sha256: '70c577cfe447f3550a93e3973cc67f635e2f2676b4ada9c92b2e2b52a90f6bbc',
      },
      cpu: {
        name: 'sd-master-e637c7b-bin-Linux-Ubuntu-26.04-x86_64.zip',
        size: 30952119,
        sha256: 'abe1561e7b706394a1a242c4d9480cc0391845dbc28dcd258843e98eb7948010',
      },
    },
    'darwin-arm64': {
      metal: {
        name: 'sd-master-e637c7b-bin-Darwin-macOS-26.7.2-arm64.zip',
        size: 39906958,
        sha256: '50f4fe2d0b28e9c3a1155cdab859042c3355e543792b07da760c6aba56d18380',
      },
    },
  },
}

const urlOf = (tag: string, asset: Asset) => `https://github.com/leejet/stable-diffusion.cpp/releases/download/${tag}/${asset.name}`

/** The app's shared libraries a build loads, each needed by the kernel before it starts sd-server. */
export const COMPONENTS: Partial<Record<Variant, ComponentId[]>> = { cuda12: ['cuda-12', 'cudart-12'] }
/**
 * What fetching those means for the first start, where the machine has none of its own: PyPI's wheels of cuBLAS were
 * 553 MB for Windows and 581 for Linux in December 2026.
 */
const FIRST_START: Partial<Record<Variant, string>> = { cuda12: '首次启动可能另下载 CUDA 组件（约 0.6 GB）' }

/** Each build by what it runs on, short enough for a chip, and what that means for the person in its tip. */
const VARIANTS: Record<Variant, { name: string; tip: string }> = {
  cuda12: { name: 'CUDA 12', tip: '用于 NVIDIA 显卡' },
  vulkan: { name: 'Vulkan', tip: '用于 NVIDIA、AMD 和 Intel 显卡' },
  cpu: { name: 'CPU', tip: '只用 CPU，生成很慢' },
  metal: { name: 'Metal', tip: '用于 Apple 芯片' },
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

/** Those of `devices` that build `variant` runs on: CUDA's knows no other maker's. */
export const cardsOf = (variant: Variant | null | undefined, devices: GpuDevice[]): GpuDevice[] =>
  variant === 'cuda12' ? devices.filter((d) => d.vendor === 'nvidia') : devices

/** Whether CUDA's build is `offered` and the NVIDIA driver runs it: once that was all it took to recommend it. */
function runsCuda(devices: GpuDevice[], offered: Variant[]): boolean {
  const driver = cardsOf('cuda12', devices)[0]?.driver
  return !!driver && offered.includes('cuda12') && atLeast(driver, CUDA12_DRIVER)
}

/**
 * The build to suggest among those `offered`: Metal where there is one (Apple), CUDA for an NVIDIA driver that runs
 * it, Vulkan for any other GPU (and an NVIDIA one whose driver is too old for CUDA, or that is too small for a model
 * another maker's card beside it runs), else the CPU.
 */
export function recommend(devices: GpuDevice[], offered: Variant[]): Variant | null {
  if (offered.includes('metal')) return 'metal'
  if (runsCuda(devices, offered) && !runsMore(devices, cardsOf('cuda12', devices))) return 'cuda12'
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
  /** The engine in use changed; resolves once the old one is stopped, which with `waits` lets the run under way end first. */
  engineChanged(waits: boolean): Promise<void>
  log(message: string, level: LogLevel): void
}

/** An installed build: its folder, the release it is from, and which build it is. */
export interface Engine {
  dir: string
  tag: string
  variant: Variant
}

/** Kept in place of a build where the person took the recommended one. */
const RECOMMENDED = 'recommended'

/** What `engine.json` keeps; builds go by the name of their folder. */
interface Kept {
  /** The build in use. */
  active?: string | undefined
  /** What the person asked for by hand last: a build, or the one the app recommends, whichever that comes to be. */
  chosen?: string | undefined
  /** The build in use before the one now, until that has started once. */
  before?: string | undefined
  /** The build that does not start and gave way to the one before it, and that in words. */
  refused?: { variant: Variant; problem: string } | undefined
}

/**
 * The engine builds as library items: one per build this machine has, the recommended one marked. What is installed is
 * read from disk and what downloads from the queue, and a build is installed once its archive is there, whether it was
 * asked for here or came with a model, so all of it carries on through a restart. The recommended build is used as soon
 * as it is installed, unless the person chose the one in use by hand, and gives way to that one again when it does not
 * start (`back`); all of it is kept in `engine/engine.json`.
 */
export class Engines implements Library {
  readonly #root: string
  readonly #hooks: EngineHooks
  readonly #release: Release
  readonly #offered: Partial<Record<Variant, Asset>>
  readonly #listeners = new Set<() => void>()
  #installed: Engine[] = []
  #kept: Kept = {}
  /** The build that runs in place of the one in use until the app opens again, as that one could not be tried, and why. */
  #instead: { dir: string; problem: string } | undefined
  #recommended: Variant | null = null
  /** The builds that may be in use with no choice noted and yet not by hand: the CPU's, and CUDA's where it was recommended. */
  #unasked: Variant[] = ['cpu']
  /** Settles once the GPUs answered, or did not. */
  #asked: Promise<void> = Promise.resolve()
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
    this.#kept = await this.#saved()
    await rm(join(this.#root, '.staging'), { recursive: true, force: true })
    await this.#read()
    this.#hooks.downloads.onProgress((download) => {
      this.#changed()
      if (download.state === 'done') void this.#install()
    })
    // Without the GPUs' answer nothing is marked recommended; the builds can still be installed.
    this.#asked = this.#hooks.devices().then(
      (devices) => {
        const offered = Object.keys(this.#offered) as Variant[]
        this.#recommended = recommend(devices, offered)
        if (runsCuda(devices, offered)) this.#unasked = ['cpu', 'cuda12']
        this.#changed()
      },
      (error: Error) => this.#hooks.log(`could not look at the GPUs: ${error.message}`, 'warn'),
    )
    void this.#install()
  }

  /**
   * What `engine.json` keeps. A missing file names no build; so does one that cannot be read or is not what `#write`
   * writes, such as one cut short, which is logged, and the user picks a build again.
   */
  async #saved(): Promise<Kept> {
    const file = join(this.#root, 'engine.json')
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') this.#hooks.log(`${file} could not be read, so no engine is in use: ${error.message}`, 'warn')
      return undefined
    })
    if (text === undefined) return {}
    let saved: unknown
    try {
      saved = JSON.parse(text)
    } catch (error) {
      this.#hooks.log(`${file} is not JSON, so no engine is in use: ${(error as Error).message}`, 'warn')
      return {}
    }
    const { active, chosen, before, refused } = (saved ?? {}) as Record<keyof Kept, unknown>
    const { variant, problem } = (refused ?? {}) as { variant?: unknown; problem?: unknown }
    if (active !== undefined && typeof active !== 'string')
      this.#hooks.log(`${file} names no engine folder, so no engine is in use`, 'warn')
    return {
      ...(typeof active === 'string' ? { active } : {}),
      ...(typeof chosen === 'string' ? { chosen } : {}),
      ...(typeof before === 'string' ? { before } : {}),
      ...(typeof problem === 'string' && Object.hasOwn(VARIANTS, String(variant))
        ? { refused: { variant: variant as Variant, problem } }
        : {}),
    }
  }

  /**
   * The build this machine is to have, as a file of a model's download; none until its GPUs answer, or where none runs.
   * It is there once installed, whichever is in use, and not asked for where the person chose another by hand.
   */
  needed(): OfferedFile | undefined {
    const variant = this.#recommended
    const asset = variant && this.#offered[variant]
    if (!asset) return undefined
    const has = () => this.#unpacking.has(variant) || this.#installed.some((e) => e.variant === variant) || this.#byHand()
    return { ...this.#request(variant, asset), has }
  }

  /** `variant` as kept once asked for by hand; the recommended one is no choice against a better one that a new card brings. */
  #choice(variant: Variant): string {
    return variant === this.#recommended ? RECOMMENDED : variant
  }

  /**
   * Whether the build in use is the one the person chose by hand. Where no choice was noted, as before this was kept, it
   * is on a machine that is to have another, unless it may have come by itself.
   */
  #byHand(): boolean {
    const { active, chosen } = this.#kept
    const variant = this.#installed.find((e) => e.dir === active)?.variant
    if (variant === undefined || chosen === RECOMMENDED) return false
    return chosen === undefined ? !this.#unasked.includes(variant) && variant !== this.#recommended : variant === chosen
  }

  /** The build a model's download brings (`needed`) while it is not there, and what that may fetch as it starts, in words. */
  brings(): { build: string; later?: string } | undefined {
    const variant = this.#recommended
    if (!variant || this.needed()?.has?.() !== false) return undefined
    const later = FIRST_START[variant]
    return { build: `${VARIANTS[variant].name} 版引擎`, ...(later ? { later } : {}) }
  }

  /** The machine's `devices` a model downloaded now is to run on: those of the build it brings, or of the one chosen by hand. */
  cards(devices: GpuDevice[]): GpuDevice[] {
    return cardsOf(this.#byHand() ? this.engine()?.variant : recommend(devices, Object.keys(this.#offered) as Variant[]), devices)
  }

  /** Whether models run on the processor, and stay there, though the machine has a graphics card another build runs on. */
  slow(): boolean {
    return this.engine()?.variant === 'cpu' && this.#recommended !== 'cpu' && !!this.needed()?.has?.()
  }

  /** The folder of the build that runs. */
  get #running(): string | undefined {
    return this.#instead?.dir ?? this.#kept.active
  }

  /** The engine that runs, when it is installed. */
  engine(): Engine | null {
    const found = this.#installed.find((e) => e.dir === this.#running)
    return found ? { ...found, dir: join(this.#root, found.dir) } : null
  }

  state(): LibraryState {
    const variants = new Set([...(Object.keys(this.#offered) as Variant[]), ...this.#installed.map((e) => e.variant)])
    return { items: [...variants].map((v) => this.#item(v)) }
  }

  #item(variant: Variant): LibraryItem {
    const id = `engine:${variant}`
    const installed = this.#installed.find((e) => e.variant === variant)
    const asset = this.#offered[variant]
    const update = !!installed && !!asset && installed.tag !== this.#release.tag
    const mine = asset ? this.#hooks.downloads.list().filter((d) => d.file === this.#archiveOf(asset)) : []
    const running = mine.find((d) => d.state === 'queued' || d.state === 'running' || d.state === 'paused')
    const problem = this.#failed.get(id) ?? mine.find((d) => d.state === 'failed')?.problem
    const status: Pick<LibraryItem, 'state' | 'progress' | 'problem'> = this.#unpacking.has(variant)
      ? { state: 'downloading', progress: { fraction: 1 } }
      : running && asset
        ? { state: 'downloading', progress: { fraction: Math.min(1, running.bytes / asset.size) } }
        : installed
          ? { state: update ? 'update' : 'installed' }
          : problem
            ? { state: 'failed', problem }
            : { state: 'available' }
    return {
      id,
      kind: 'engine',
      name: `stable-diffusion.cpp ${installed?.tag ?? this.#release.tag}`,
      note: VARIANTS[variant].name,
      tip: VARIANTS[variant].tip + (update ? `；可更新至 ${this.#release.tag}` : ''),
      ...(asset && (!installed || update) ? { size: asset.size } : {}),
      ...status,
      ...(installed && installed.dir !== this.#running ? this.#unused(installed) : {}),
      ...(installed && installed.dir === this.#running ? { active: true } : {}),
      ...(variant === this.#recommended ? { recommended: true } : {}),
    }
  }

  /** Why `engine`, installed, is not the one that runs, where that is not as the person had it. */
  #unused({ dir, tag, variant }: Engine): Pick<LibraryItem, 'problem'> {
    const { active, refused } = this.#kept
    const problem =
      (dir === active ? this.#instead?.problem : undefined) ??
      (refused?.variant === variant ? refused.problem : undefined) ??
      // Installed, and then not put into use, as on a full disk.
      (tag === this.#release.tag ? this.#failed.get(`engine:${variant}`) : undefined)
    return problem === undefined ? {} : { problem }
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

  /** Changes what is in use and starts it; where that cannot be written, as on a full disk, nothing has changed. */
  async #use(change: Kept, waits = false): Promise<void> {
    const was = this.#kept
    const next = { ...was, ...change }
    this.#kept = next
    try {
      await this.#write(next)
    } catch (error) {
      // Another choice made meanwhile stands.
      if (this.#kept === next) this.#kept = was
      throw error
    }
    this.#instead = undefined
    await this.#hooks.engineChanged(waits)
  }

  /** The engine in `dir` runs on this machine, so the build before it is not needed again. */
  async started(dir: string): Promise<void> {
    if (this.#kept.before === undefined || this.#instead || this.engine()?.dir !== dir) return
    await this.#note({ before: undefined })
  }

  /**
   * The engine in `dir` did not start, by `error`: where it was put into use as it was installed, the build before it
   * runs again, which is said in words. For good where the program ran and ended by itself; one that never ran, as its
   * libraries did not arrive, or was only too slow stays the one in use, and is tried again once the app opens. None when
   * it has started before, another was chosen since, or it was stopped on request.
   */
  async back(dir: string, error: Error & { code?: StartFailure }): Promise<string | undefined> {
    const engine = this.engine()
    const before = this.#installed.find((e) => e.dir === this.#kept.before)
    if (!error.code || !before || engine?.dir !== dir) return undefined
    const { variant } = engine
    const [name, old] = [VARIANTS[variant].name, VARIANTS[before.variant].name]
    if (error.code === 'exited') {
      const problem = `${name} 版引擎无法启动，已改回 ${old} 版`
      await this.#note({ active: before.dir, before: undefined, refused: { variant, problem } })
      this.#changed()
      return problem
    }
    const why = error instanceof LibrariesMissing ? error.message : `${name} 版引擎${error.code === 'timed-out' ? '启动超时' : '无法启动'}`
    this.#instead = { dir: before.dir, problem: `${why}，先用 ${old} 版` }
    this.#changed()
    return this.#instead.problem
  }

  /** Keeps `change`, for which no press waits: where it cannot be written, it holds until the app closes. */
  #note(change: Kept): Promise<void> {
    this.#kept = { ...this.#kept, ...change }
    return this.#write(this.#kept).catch((error: Error) => this.#hooks.log(`could not note the build in use: ${error.message}`, 'warn'))
  }

  async #write(kept: Kept): Promise<void> {
    await mkdir(this.#root, { recursive: true })
    // Written beside it and renamed over it, so a crash mid-write leaves the old file whole; under a name of its own,
    // so two choices made at once do not write into one file.
    const file = join(this.#root, 'engine.json')
    const next = `${file}.${randomBytes(4).toString('hex')}`
    await writeFile(next, JSON.stringify(kept))
    await rename(next, file)
  }

  #request(variant: Variant, asset: Asset): OfferedFile {
    const { tag } = this.#release
    return {
      urls: [urlOf(tag, asset)],
      file: `engine/.downloads/${asset.name}`,
      into: 'data',
      name: `stable-diffusion.cpp ${tag}（${VARIANTS[variant].name}）`,
      size: asset.size,
      sha256: asset.sha256,
    }
  }

  download(id: string): void {
    const variant = id.slice('engine:'.length) as Variant
    const asset = this.#offered[variant]
    if (!asset) return
    this.#failed.delete(id)
    // An update is no choice of another build.
    if (!this.#installed.some((e) => e.variant === variant)) void this.#note({ chosen: this.#choice(variant) })
    // A download that fails says so in the queue.
    void this.#hooks.downloads
      .enqueue(this.#request(variant, asset))
      .catch((error: unknown) => this.#fail(variant, error))
      .finally(() => this.#changed())
  }

  #fail(variant: Variant, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.#hooks.log(`install of engine:${variant} failed: ${message}`, 'error')
    const full = (error as NodeJS.ErrnoException).code === 'ENOSPC'
    this.#failed.set(`engine:${variant}`, full ? '磁盘空间不足，腾出空间后重试' : message)
  }

  /** Installs every build whose archive is there: the queue gives a file its name once it is whole and its SHA-256 right. */
  async #install(): Promise<void> {
    await this.#asked
    for (const [variant, asset] of Object.entries(this.#offered) as [Variant, Asset][]) {
      if (!(await exists(this.#archiveOf(asset))) || this.#unpacking.has(variant)) continue
      this.#unpacking.add(variant)
      this.#failed.delete(`engine:${variant}`)
      this.#changed()
      await this.#unpack(variant, asset)
        .catch((error: unknown) => this.#fail(variant, error))
        .finally(() => this.#unpacking.delete(variant))
      this.#changed()
    }
  }

  async #unpack(variant: Variant, asset: Asset): Promise<void> {
    const dir = `${this.#release.tag}-${variant}`
    const staging = join(this.#root, '.staging', dir)
    try {
      await rm(staging, { recursive: true, force: true })
      await mkdir(staging, { recursive: true })
      await this.#hooks.archive.extract(this.#archiveOf(asset), staging)
      if (!(await exists(serverIn(staging)))) throw new Error('引擎包中缺少 sd-server')
      if (process.platform !== 'win32') await chmod(serverIn(staging), 0o755)
      await rm(join(this.#root, dir), { recursive: true, force: true })
      await rename(staging, join(this.#root, dir))
      await rm(this.#archiveOf(asset), { force: true })
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    const older = this.#installed.filter((e) => e.variant === variant && e.dir !== dir)
    await this.#read()
    const { active, chosen, before, refused } = this.#kept
    const replaces = (build: string | undefined) => older.some((e) => e.dir === build)
    const suits = [chosen, refused?.variant].includes(variant) || (variant === this.#recommended && !this.#byHand())
    // The older one is deleted, so there is no going back to it.
    if (replaces(before)) await this.#use({ before: dir }, true)
    else if (replaces(active)) await this.#use({ active: dir }, true)
    else if (!this.engine() || suits)
      await this.#use({ active: dir, before: this.engine() ? this.#running : undefined, refused: undefined }, true)
    for (const e of older) await rm(join(this.#root, e.dir), { recursive: true, force: true })
    await this.#read()
  }

  cancel(id: string): void {
    const asset = this.#offered[id.slice('engine:'.length) as Variant]
    if (!asset) return
    for (const d of this.#hooks.downloads.list()) if (d.file === this.#archiveOf(asset)) this.#hooks.downloads.cancel(d.id)
  }

  async remove(id: string): Promise<void> {
    this.#failed.delete(id)
    const dirs = this.#installed.filter((e) => `engine:${e.variant}` === id).map((e) => e.dir)
    const { active, refused } = this.#kept
    if (dirs.some((dir) => dir === active || dir === this.#running)) {
      await this.#use({ active: this.#installed.find((e) => !dirs.includes(e.dir))?.dir, before: undefined, refused: undefined })
    } else if (id === `engine:${refused?.variant}`) await this.#note({ refused: undefined })
    for (const dir of dirs) await rm(join(this.#root, dir), { recursive: true, force: true })
    await this.#read()
    this.#changed()
  }

  async use(id: string): Promise<void> {
    const engine = this.#installed.find((e) => `engine:${e.variant}` === id)
    if (!engine) throw new Error('这个引擎还没有安装')
    const { active, before } = this.#kept
    this.#failed.delete(id)
    // One that could not be tried yet keeps the build before it to fall back on.
    const again = engine.dir === active ? before : undefined
    await this.#use({ active: engine.dir, chosen: this.#choice(engine.variant), before: again, refused: undefined })
    this.#changed()
  }

  /** The release is pinned, so there is no list to fetch: what is on disk is read again. */
  async refresh(): Promise<void> {
    await this.#read()
    this.#changed()
  }
}

/** Shared libraries a build loads could not be had, so its sd-server never ran. */
export class LibrariesMissing extends Error {
  readonly code: StartFailure = 'never-ran'

  constructor(variant: Variant, why: string) {
    super(`${VARIANTS[variant].name} 版的运行库没有下载完（${why}）`)
  }
}

/** A running sd-server: its address, the headers every request to it needs, and why it ended, once it has. */
export interface Server {
  url: string
  headers: Record<string, string>
  ended: Promise<Error>
}

/**
 * sd-server of `engine`, supervised by the kernel on a free loopback port, with `work` as its working folder, the
 * shared libraries its build loads and `args` after its own, such as the model to run. It gets a new API key every time, so other programs on this machine cannot use it; the key goes in a file
 * only this user reads, which keeps it off the command line. The file is written at once, not awaited, so of two
 * calls in a row the later one's key is the one on disk when its server starts. sd-server has no health route, and
 * `/` is the one route it answers without the key, so that is how the kernel knows it is up. A build other than the
 * CPU one holds GPU memory, so the kernel may stop it when another runtime needs that.
 */
export function supervise(
  processes: ProcessService,
  engine: Pick<Engine, 'dir' | 'variant'>,
  work: string,
  args: string[] = [],
): { program: Supervised; ready(): Promise<Server> } {
  const key = randomBytes(32).toString('hex')
  const keyFile = join(work, 'api-key')
  mkdirSync(work, { recursive: true })
  // The mode applies only to a file it creates.
  rmSync(keyFile, { force: true })
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600 })
  const program = processes.supervise({
    name: 'sd-server',
    command: serverIn(engine.dir),
    args: ['--listen-ip', '127.0.0.1', '--listen-port', '{port}', '--api-key-file', keyFile, '--no-media-view', ...args],
    cwd: work,
    ...(COMPONENTS[engine.variant] ? { components: COMPONENTS[engine.variant] } : {}),
    port: true,
    gpu: engine.variant !== 'cpu',
    ready: { http: '/' },
    restart: {},
  })
  let end = Promise.withResolvers<Error>()
  program.onExit((error) => {
    end.resolve(error)
    end = Promise.withResolvers()
  })
  return {
    program,
    async ready() {
      const { port } = await program.ready()
      return { url: `http://127.0.0.1:${port}`, headers: { authorization: `Bearer ${key}` }, ended: end.promise }
    },
  }
}
