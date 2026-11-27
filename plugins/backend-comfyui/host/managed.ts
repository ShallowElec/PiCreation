/**
 * A ComfyUI PiCreation installs and runs itself, for a user who has none. The install is a pinned release unpacked
 * into `comfyui/releases/<tag>/` in the plugin's data folder; its Python environment is the kernel's, built from the
 * plugin's `python/uv.lock`, which pins that release's requirements and PyTorch for this machine. Each release
 * installed is an engine of the backend's library; the one in use before the last install is kept, so `use()` goes
 * back to it in one step. The kernel runs it on a free port of this machine, with its models, inputs, outputs and own
 * custom nodes in a folder of the plugin's that outlives upgrades, and the app's model library's folders as extra
 * model paths, so models are shared, not copied.
 */
import { randomBytes } from 'node:crypto'
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import type { Library, LibraryItem, LibraryState, LogLevel, ModelEntry, ModelKind, PluginContext, Supervised } from '@picreation/plugin-api'
import { Nodes } from './nodes.ts'

/** The release installed, its archive's address and SHA-256; `python/pyproject.toml` names the same tag. */
export const RELEASE = {
  tag: 'v0.45.0',
  url: 'https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/v0.45.0.tar.gz',
  sha256: '408670ede5da641b30a2b3f1e39e5b84d75c12357e75695416a6e6cc5bcbc4bb',
}
/** The Python environment the manifest declares for it. */
export const ENV = 'comfyui'
/** The library item of the pinned release; another release installed is `comfyui:<tag>`. */
const ENGINE = 'comfyui'
/** Written into a release's folder once it is unpacked whole; a folder without it is half done. */
const INSTALLED = '.picreation-installed'
/** How long a starting ComfyUI may take to answer: loading PyTorch and the custom nodes takes a while on a cold disk. */
const START_TIMEOUT_MS = 180_000
/**
 * After a start failed, or ComfyUI ended on its own, it is not started again for 30 s, twice as long after each failure
 * in a row up to 10 min; one that stayed up 2 min ends the row. A start costs a PyTorch import and a CUDA context.
 */
const RESTART = { initialMs: 30_000, maxMs: 600_000, stableMs: 120_000 }
/**
 * Runs ComfyUI's main.py as the main module, after asking Linux to end it when the kernel that started it ends, so a
 * kernel that is killed leaves no ComfyUI behind holding the GPU.
 */
const LAUNCH =
  "import ctypes, runpy, signal, sys; sys.platform == 'linux' and ctypes.CDLL(None).prctl(1, signal.SIGTERM); " +
  "sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')"

/** Where each kind of model in the app's library goes among ComfyUI's model folders. */
const FOLDERS: Partial<Record<ModelKind, string[]>> = {
  model: ['checkpoints', 'diffusion_models'],
  video: ['diffusion_models'],
  'text-encoder': ['text_encoders'],
  vae: ['vae'],
  lora: ['loras'],
  control: ['controlnet'],
  embedding: ['embeddings'],
  upscaler: ['upscale_models'],
}

/**
 * Per ComfyUI model folder, the folders the library's files of that kind are in. ComfyUI looks through a folder's
 * subfolders too, so one inside another listed is left out; a model that is a folder (diffusers) is not something
 * ComfyUI loads from these.
 */
function libraryFolders(models: ModelEntry[]): Map<string, string[]> {
  const folders = new Map<string, Set<string>>()
  for (const model of models) {
    if (model.format === 'folder') continue
    for (const folder of FOLDERS[model.kind] ?? []) {
      const set = folders.get(folder) ?? new Set<string>()
      // A line break in a folder's name would end its line of the YAML and could add keys of its own.
      for (const path of [model.path, ...model.copies]) if (!/[\r\n]/.test(path)) set.add(dirname(path))
      folders.set(folder, set)
    }
  }
  const outermost = (set: Set<string>) =>
    [...set].sort().filter((dir, _, all) => !all.some((other) => other !== dir && dir.startsWith(other + sep)))
  return new Map([...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, set]) => [folder, outermost(set)]))
}

/** ComfyUI's extra_model_paths.yaml for the library, with `nodes` the folder of the node packs in use. */
export function modelPaths(models: ModelEntry[], nodes: string): string {
  const lines = ['picreation:']
  for (const [folder, dirs] of libraryFolders(models)) lines.push(`  ${folder}: |`, ...dirs.map((dir) => `    ${dir}`))
  lines.push('  custom_nodes: |', `    ${nodes}`)
  return `${lines.join('\n')}\n`
}

/**
 * The library's file that ComfyUI means by `name` in its model folder `folder` (`checkpoints`, `loras`…), a path
 * relative to one of the folders `modelPaths` gives it; undefined when it is none of the library's, e.g. one in the
 * plugin's own models folder.
 */
export function libraryFile(models: ModelEntry[], folder: string, name: string): string | undefined {
  for (const dir of libraryFolders(models).get(folder) ?? []) {
    const file = join(dir, name)
    if (models.some((m) => m.path === file || m.copies.includes(file))) return file
  }
  return undefined
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/** Whether release tag `a` is older than `b` (`v0.9.0` before `v0.45.0`). */
const older = (a: string, b: string) => {
  const [x, y] = [a, b].map((tag) => tag.replace(/^v/, '').split('.').map(Number)) as [number[], number[]]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

const version = (tag: string) => tag.replace(/^v/, '')
const itemId = (tag: string) => (tag === RELEASE.tag ? ENGINE : `${ENGINE}:${tag}`)

/**
 * A ComfyUI the kernel supervises: the release, Python and model paths it was started with, and its folders and model
 * paths file being written, which it reads at start.
 */
interface Server {
  tag: string
  /** The Python environment it runs in: ComfyUI's, or one derived from it for the node packs. */
  env: string
  /** The profile of node packs it loaded. */
  profile: string
  python: string
  paths: string
  program: Supervised
  prepared: Promise<void>
}

/** What a managed ComfyUI needs of the plugin's context. */
export type Services = Pick<PluginContext, 'downloads' | 'archive' | 'models' | 'dataDir' | 'python' | 'process' | 'net' | 'settings'> & {
  log(message: string, level: LogLevel): void
}

export class Managed implements Library {
  /** The custom node packs it runs with. */
  readonly nodes: Nodes
  readonly #services: Services
  readonly #startTimeoutMs: number
  readonly #listeners = new Set<() => void>()
  /** The releases unpacked whole, newest first, read from disk. */
  #releases: string[] = []
  /** The release in use, and the one in use before it, which is kept for going back. */
  #active: string | null = null
  #previous: string | undefined
  #step: { note: string; fraction: number } | null = null
  #failed: string | undefined
  #installing: { abort: AbortController; done: Promise<void> } | null = null
  #server: Server | null = null
  /** Why the ComfyUI of a release went down or could not start, until it answers again. */
  #down: { tag: string; message: string } | undefined
  /** The exit of a server being stopped, which a new one waits for, so two never run side by side. */
  #stopping: Promise<void> = Promise.resolve()

  constructor(services: Services, options: { startTimeoutMs?: number } = {}) {
    this.#services = services
    this.#startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
    this.nodes = new Nodes(
      services,
      ENV,
      () => this.#active ?? RELEASE.tag,
      () => this.#server?.profile,
    )
    // A server started with a Python that was replaced or removed must not go on running from it.
    services.python.onChange(ENV, () => void this.stop())
  }

  get #root() {
    return join(this.#services.dataDir, 'comfyui')
  }

  get #releasesDir() {
    return join(this.#root, 'releases')
  }

  get #activeFile() {
    return join(this.#root, 'active.json')
  }

  /** Reads which releases are installed and which is in use; a folder that cannot be read shows as the engine having failed. */
  async start(): Promise<void> {
    try {
      await this.#read()
      const saved = await this.#saved()
      this.#active = saved.active ?? this.#releases[0] ?? null
      this.#previous = saved.previous
      await this.nodes.start()
    } catch (error) {
      this.#failed = `无法读取 ComfyUI 的安装：${error instanceof Error ? error.message : String(error)}`
      this.#services.log(this.#failed, 'error')
    }
    this.#changed()
  }

  async #read(): Promise<void> {
    const entries = await readdir(this.#releasesDir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    const whole = await Promise.all(
      entries.map(async (tag) => (!tag.startsWith('.') && (await exists(join(this.#releasesDir, tag, INSTALLED))) ? tag : null)),
    )
    this.#releases = whole.filter((tag): tag is string => !!tag).sort((a, b) => (older(a, b) ? 1 : -1))
  }

  /**
   * The releases `active.json` names, each only when it is installed, so the file cannot point outside the releases'
   * folder. One that cannot be read names none, which is logged; the newest release is then the one in use.
   */
  async #saved(): Promise<{ active?: string; previous?: string }> {
    const text = await readFile(this.#activeFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') this.#services.log(`${this.#activeFile} could not be read: ${error.message}`, 'warn')
      return undefined
    })
    if (text === undefined) return {}
    let saved: { active?: unknown; previous?: unknown } | null
    try {
      saved = JSON.parse(text) as typeof saved
    } catch (error) {
      this.#services.log(`${this.#activeFile} is not JSON: ${(error as Error).message}`, 'warn')
      return {}
    }
    const installed = (tag: unknown) => (typeof tag === 'string' && this.#releases.includes(tag) ? tag : undefined)
    const active = installed(saved?.active)
    const previous = installed(saved?.previous)
    return { ...(active ? { active } : {}), ...(previous ? { previous } : {}) }
  }

  /** Makes `tag` the release in use, the one before it kept as the one to go back to. */
  async #use(tag: string | null): Promise<void> {
    if (tag !== this.#active) this.#previous = this.#active ?? undefined
    this.#active = tag
    if (this.#previous === tag || (this.#previous && !this.#releases.includes(this.#previous))) this.#previous = undefined
    await mkdir(this.#root, { recursive: true })
    // Written beside it and renamed over it, so a crash mid-write leaves the old file whole.
    const next = `${this.#activeFile}.${randomBytes(4).toString('hex')}`
    await writeFile(next, JSON.stringify({ active: tag, previous: this.#previous }))
    await rename(next, this.#activeFile)
  }

  state(): LibraryState {
    const pinned = this.#releases.includes(RELEASE.tag)
    const item = (tag: string): LibraryItem => {
      const active = tag === this.#active
      const down = this.#down?.tag === tag ? this.#down.message : undefined
      return {
        id: itemId(tag),
        kind: 'engine',
        name: `ComfyUI ${version(tag)}`,
        note:
          tag === RELEASE.tag
            ? '由 PiCreation 安装并运行，模型与模型库共用'
            : `${older(tag, RELEASE.tag) ? '先前' : '较新'}的版本，使用它即换回这个版本`,
        ...(down ? { state: 'failed', problem: down } : { state: 'installed' }),
        ...(active ? { active: true } : {}),
      }
    }
    const pinnedItem: LibraryItem = this.#step
      ? { ...item(RELEASE.tag), note: this.#step.note, state: 'downloading', progress: { fraction: this.#step.fraction } }
      : this.#failed
        ? { ...item(RELEASE.tag), state: 'failed', problem: this.#failed }
        : pinned
          ? item(RELEASE.tag)
          : { ...item(RELEASE.tag), state: 'available' }
    return { items: [{ ...pinnedItem, recommended: true }, ...this.#releases.filter((tag) => tag !== RELEASE.tag).map(item)] }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  download(id: string): void {
    if (this.#installing) return
    // Retrying a ComfyUI that went down starts it again at once, without its restart wait; installing is for a release
    // that is not installed or whose install failed.
    if (this.#down && id === itemId(this.#down.tag) && !this.#failed) {
      this.#down = undefined
      void this.stop().finally(() => this.#changed())
      return
    }
    const abort = new AbortController()
    this.#failed = undefined
    const done = this.#install(abort.signal)
      .catch((error: unknown) => {
        this.#failed = abort.signal.aborted ? undefined : error instanceof Error ? error.message : String(error)
        if (this.#failed) this.#services.log(`ComfyUI could not be installed: ${this.#failed}`, 'error')
      })
      .finally(() => {
        this.#installing = null
        this.#step = null
        this.#changed()
      })
    this.#installing = { abort, done }
  }

  cancel(): void {
    this.#installing?.abort.abort(new Error('cancelled'))
  }

  async remove(id: string): Promise<void> {
    const tag = this.#releases.find((t) => itemId(t) === id) ?? (id === ENGINE ? RELEASE.tag : undefined)
    if (!tag) return
    if (tag === RELEASE.tag) {
      const installing = this.#installing
      this.cancel()
      // An install called off between its last step and its end must not mark the folder removed here as installed.
      await installing?.done
      this.#failed = undefined
    }
    if (this.#server?.tag === tag) await this.stop()
    // A release installed again starts with no failure of the one removed.
    if (this.#down?.tag === tag) this.#down = undefined
    this.#releases = this.#releases.filter((t) => t !== tag)
    // Without the release in use, the one to go back to is used; without that one, there is none to go back to.
    if (this.#active === tag) await this.#use(this.#previous ?? this.#releases[0] ?? null)
    else if (this.#previous === tag) await this.#use(this.#active)
    if (this.#releases.length) await rm(join(this.#releasesDir, tag), { recursive: true, force: true })
    // The last release goes with everything of the install: the download, the node packs, which release was in use.
    else {
      await rm(this.#root, { recursive: true, force: true })
      await this.nodes.start()
    }
    this.#changed()
  }

  async use(id: string): Promise<void> {
    const tag = this.#releases.find((t) => itemId(t) === id)
    if (!tag) throw new Error('这个版本的 ComfyUI 还没有安装')
    await this.#use(tag)
    this.#changed()
  }

  async refresh(): Promise<void> {
    // The release is pinned in the plugin, so there is no list to fetch; a newer plugin brings a newer release.
  }

  #stepTo(note: string, fraction: number): void {
    this.#step = { note, fraction }
    this.#changed()
  }

  async #install(signal: AbortSignal): Promise<void> {
    const tag = RELEASE.tag
    const target = join(this.#releasesDir, tag)
    // A release unpacked before, whose environment failed to install, is not downloaded again.
    if (!(await exists(join(target, INSTALLED)))) await this.#unpack(target, signal)
    this.#stepTo('正在安装 ComfyUI 运行环境，进度见「设置 › 组件」', 0.2)
    await this.#services.python.install(ENV)
    if (signal.aborted) throw signal.reason
    await this.#read()
    // The ComfyUI running goes on until no run needs it (see `url`), and its release stays as the one to go back to.
    await this.#use(tag)
  }

  async #unpack(target: string, signal: AbortSignal): Promise<void> {
    const { downloads, archive, dataDir } = this.#services
    const tag = RELEASE.tag
    this.#stepTo('正在下载 ComfyUI', 0)
    const file = `comfyui/.downloads/${tag}.tar.gz`
    const id = await downloads.enqueue({ urls: [RELEASE.url], file, into: 'data', name: `ComfyUI ${tag}`, sha256: RELEASE.sha256 })
    // A cancel while the download was being queued came before there was anything to cancel.
    if (signal.aborted) downloads.cancel(id)
    else signal.addEventListener('abort', () => downloads.cancel(id), { once: true })
    await downloads.finished(id)
    this.#stepTo('正在解压 ComfyUI', 0.1)
    const staging = join(this.#releasesDir, '.staging')
    await rm(staging, { recursive: true, force: true })
    await archive.extract(join(dataDir, file), staging)
    const [top] = await readdir(staging)
    await rm(target, { recursive: true, force: true })
    await rename(join(staging, top!), target)
    await rm(staging, { recursive: true, force: true })
    if (signal.aborted) throw signal.reason
    await writeFile(join(target, INSTALLED), `${new Date().toISOString()}\n`)
    await rm(join(this.#root, '.downloads'), { recursive: true, force: true })
  }

  /** Removes the releases neither in use nor the one to go back to, once the one in use has started. */
  async #prune(): Promise<void> {
    const installing = this.#installing ? RELEASE.tag : undefined
    const kept = new Set([this.#active, this.#previous, installing, this.#server?.tag])
    const gone = this.#releases.filter((tag) => !kept.has(tag))
    if (!gone.length) return
    this.#releases = this.#releases.filter((tag) => !gone.includes(tag))
    for (const tag of gone) await rm(join(this.#releasesDir, tag), { recursive: true, force: true })
    this.#changed()
  }

  /**
   * The address of the running ComfyUI, started first when it is not running; null when none is installed. It is
   * started again for another release, other node packs or a library whose folders changed, since it reads them at
   * start, only when `idle` (no run is under way but the one asking), as starting again ends what it is doing; and at
   * once for another Python of the same environment, as the one it runs from may be gone. While it waits to be started
   * again after a failure, it says why.
   */
  async url(idle: boolean): Promise<string | null> {
    const tag = this.#active
    if (!tag) return null
    // Read together before the wait, so a change to the node packs meanwhile cannot mix two profiles.
    const env = this.nodes.env()
    const { profile } = this.nodes.state()
    const paths = modelPaths(this.#services.models.list(), this.nodes.folder())
    const python = await this.nodes.python()
    const running = this.#server
    const moved = running && (running.tag !== tag || running.env !== env || running.paths !== paths)
    if (running && ((running.env === env && running.python !== python) || (idle && moved))) await this.stop()
    await this.#stopping
    const server = (this.#server ??= this.#supervise(tag, env, profile, python, paths))
    try {
      await server.prepared
    } catch (error) {
      // It never ran, so there is no restart wait: the next call tries again.
      if (this.#server === server) this.#server = null
      await server.program.dispose()
      this.#wentDown(server.tag, error instanceof Error ? error.message : String(error))
      throw error
    }
    const { port } = await server.program.ready()
    if (this.#down?.tag === server.tag) {
      this.#down = undefined
      this.#changed()
    }
    if (server.tag === this.#active) await this.#prune()
    return `http://127.0.0.1:${port}`
  }

  #wentDown(tag: string, message: string): void {
    this.#down = { tag, message }
    this.#services.log(`ComfyUI ${tag}: ${message}`, 'error')
    this.#changed()
  }

  #supervise(tag: string, env: string, profile: string, python: string, paths: string): Server {
    const work = join(this.#services.dataDir, 'work')
    const yaml = join(this.#services.dataDir, 'extra_model_paths.yaml')
    const program = this.#services.process.supervise({
      name: 'ComfyUI',
      command: python,
      args: [
        ...['-s', '-c', LAUNCH, 'main.py', '--listen', '127.0.0.1', '--port', '{port}'],
        ...['--base-directory', work, '--extra-model-paths-config', yaml, '--disable-auto-launch'],
      ],
      cwd: join(this.#releasesDir, tag),
      env: { PYTHONUNBUFFERED: '1' },
      port: true,
      ready: { http: '/system_stats', timeoutMs: this.#startTimeoutMs },
      restart: RESTART,
      // Sampling progress bars are redrawn on every step; the rest is worth keeping.
      log: { stderr: 'python', skip: '%|' },
      gpu: true,
    })
    // One stopped on request is not down.
    program.onExit((error) => {
      if (this.#server?.program === program && program.state() !== 'idle') this.#wentDown(tag, error.message)
    })
    // ComfyUI reads custom_nodes under its base folder at start and stops when there is none. The paths file is read
    // only at start, so a server still running keeps the folders it started with.
    const folders = [join(work, 'custom_nodes'), this.nodes.folder()].map((dir) => mkdir(dir, { recursive: true }))
    const prepared = Promise.all(folders).then(() => writeFile(yaml, paths))
    return { tag, env, profile, python, paths, program, prepared }
  }

  /** The library's file for `name` in ComfyUI's model folder `folder` (see `libraryFile`). */
  file(folder: string, name: string): string | undefined {
    return libraryFile(this.#services.models.list(), folder, name)
  }

  /** Stops the running ComfyUI and waits for it to exit. */
  async stop(): Promise<void> {
    const server = this.#server
    this.#server = null
    if (!server) return
    const stopping = server.program.dispose()
    this.#stopping = stopping
    await stopping
  }
}
