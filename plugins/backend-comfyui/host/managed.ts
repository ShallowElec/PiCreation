/**
 * A ComfyUI PiCreation installs and runs itself, for a user who has none. The install is a pinned release unpacked
 * into `comfyui/releases/<tag>/` in the plugin's data folder; its Python environment is the kernel's, built from the
 * plugin's `python/uv.lock`, which pins that release's requirements and PyTorch for this machine. Each release
 * installed is an engine of the backend's library; the one in use before the last install is kept, so `use()` goes
 * back to it in one step. The kernel runs it on a free port of this machine, with its models, inputs, outputs and own
 * custom nodes in a folder of the plugin's that outlives upgrades, and the app's model library's folders as extra
 * model paths, so models are shared, not copied.
 *
 * On the preview channel the release offered is instead the newest ComfyUI has published, which PiCreation has not
 * tried: its tag archive is trusted as first downloaded, and it runs in an environment derived from ComfyUI's with its
 * own requirements in place of the pinned release's, PyTorch kept as it is.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import type { Library, LibraryItem, LibraryState, LogLevel, ModelEntry, ModelKind, PluginContext, Supervised } from '@picreation/plugin-api'
import { Nodes, requirementsOf, type Release } from './nodes.ts'
import { stepsOf } from './packSteps.ts'

/** The release installed, its archive's address and SHA-256; `python/pyproject.toml` names the same tag. */
export const RELEASE = {
  tag: 'v0.45.0',
  url: 'https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/v0.45.0.tar.gz',
  sha256: '408670ede5da641b30a2b3f1e39e5b84d75c12357e75695416a6e6cc5bcbc4bb',
}
/** The Python environment the manifest declares for it. */
export const ENV = 'comfyui'
/** The setting saying which release is offered: `stable` the pinned one, `preview` the newest ComfyUI published. */
export const CHANNEL = 'channel'
/** Where GitHub says which release of ComfyUI is the newest. */
export const LATEST = 'https://api.github.com/repos/Comfy-Org/ComfyUI/releases/latest'
/** How often the newest release is looked up on the preview channel. */
const CHECK_MS = 24 * 60 * 60 * 1000
/** A release's tag as ComfyUI writes them: it names a folder and goes into a URL. */
const TAG = /^v\d{1,4}(\.\d{1,4}){1,3}$/
/**
 * The packages a preview's requirements name without a version that stay as ComfyUI's environment has them, since it
 * holds the PyTorch build for this machine's GPU and driver.
 */
const TORCH = new Set(['torch', 'torchvision', 'torchaudio'])
const archiveOf = (tag: string) => `https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/${tag}.tar.gz`
/** The library item of the pinned release; another release installed is `comfyui:<tag>`. */
const ENGINE = 'comfyui'
/** Written into a release's folder once it is unpacked whole; a folder without it is half done. */
const INSTALLED = '.picreation-installed'
/** How long a starting ComfyUI may take to answer: loading PyTorch and the custom nodes takes a while on a cold disk. */
const START_TIMEOUT_MS = 180_000
/** How long after its port closes the app may take to say that a ComfyUI ended. */
const ENDED_MS = 2_000
/**
 * After a start failed, or ComfyUI ended on its own, it is not started again for 30 s, twice as long after each failure
 * in a row up to 10 min; one that stayed up 2 min ends the row. A start costs a PyTorch import and a CUDA context.
 */
const RESTART = { initialMs: 30_000, maxMs: 600_000, stableMs: 120_000 }
/**
 * Runs ComfyUI's main.py as the main module, after asking Linux to end it when the kernel that started it ends, so a
 * kernel that is killed leaves no ComfyUI behind holding the GPU. Use ComfyUI's own total in that process, including
 * limits on parent cgroups, not the host's RAM or how much happens to be free at launch.
 */
const LAUNCH = `
import ctypes, runpy, signal, sys
if sys.platform == 'linux':
    ctypes.CDLL(None).prctl(1, signal.SIGTERM)
memory = sys.argv[1]
sys.argv = sys.argv[2:]
try:
    if memory == 'auto':
        from comfy.system_memory import virtual_memory_total
        if 0 < virtual_memory_total() <= 16 * 2**30:
            memory = 'low'
    if memory == 'low':
        flags = ['--disable-pinned-memory', '--cache-none']
        # An ordinary import would cache the defaults before main.py enables argument parsing.
        parser = runpy.run_module('comfy.cli_args')['parser']
        _, unknown = parser.parse_known_args(flags)
        if unknown:
            raise ValueError(f'unsupported options: {unknown}')
        sys.argv.extend(flags)
except (ImportError, OSError, AttributeError, KeyError, TypeError, ValueError, SystemExit) as error:
    print(f'Warning: cannot select low memory on this ComfyUI release, using standard settings: {error}', file=sys.stderr)
runpy.run_path(sys.argv[0], run_name='__main__')
`

/** Where each kind of model in the app's library goes among ComfyUI's model folders. */
export const FOLDERS: Partial<Record<ModelKind, string[]>> = {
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

/** ComfyUI's base folder in the plugin's data folder, its own `models/` among the folders it reads models from. */
export const WORK = 'work'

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
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Writes `text` beside `file` and renames it over it, so a crash mid-write leaves the old file whole. */
async function replace(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const next = `${file}.${randomBytes(4).toString('hex')}`
  await writeFile(next, text)
  await rename(next, file)
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * What `comfyui/previews.json` keeps: the newest release when last looked up, and by tag each preview downloaded, with
 * the SHA-256 its archive had the first time, which every later download must match, and its requirements beyond
 * ComfyUI's environment.
 */
interface Previews {
  latest?: string
  checked?: string
  releases: Record<string, { sha256: string; requirements: string[] }>
}

const isPreviews = (value: Partial<Previews> | null): value is Previews =>
  !!value &&
  (value.latest === undefined || TAG.test(value.latest)) &&
  typeof value.releases === 'object' &&
  value.releases !== null &&
  Object.entries(value.releases).every(
    ([tag, release]) =>
      TAG.test(tag) &&
      /^[0-9a-f]{64}$/.test(String(release?.sha256)) &&
      Array.isArray(release?.requirements) &&
      release.requirements.every((r) => typeof r === 'string'),
  )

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
  memory: 'auto' | 'standard' | 'low'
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
  /** Why the install of a release failed, or why the installs could not be read (shown on the pinned release then). */
  #failed: { tag: string; message: string } | undefined
  #installing: { tag: string; abort: AbortController; done: Promise<void> } | null = null
  #previews: Previews = { releases: {} }
  /** Why the newest release could not be looked up the last time. */
  #lookup: string | undefined
  /** The channel last followed, so that a change of another setting puts no release in use. */
  #followed: 'stable' | 'preview'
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
      () => this.#releaseOf(this.#active ?? RELEASE.tag),
      () => this.#server ?? undefined,
    )
    // A server started with a Python that was replaced or removed must not go on running from it.
    services.python.onChange(ENV, () => void this.stop())
    this.#followed = this.#channel()
    services.settings.onChange(
      () => void this.#follow().catch((error: unknown) => services.log(`ComfyUI did not follow its channel: ${message(error)}`, 'error')),
    )
    setInterval(() => this.#check(), CHECK_MS).unref()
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

  get #previewsFile() {
    return join(this.#root, 'previews.json')
  }

  #channel(): 'stable' | 'preview' {
    return this.#services.settings.get(CHANNEL) === 'preview' ? 'preview' : 'stable'
  }

  #memory(): Server['memory'] {
    const memory = this.#services.settings.get('memory')
    return memory === 'standard' || memory === 'low' ? memory : 'auto'
  }

  /** The release the channel offers: on the preview channel the newest looked up, when it is newer than the pinned one. */
  #offered(): string {
    const latest = this.#previews.latest
    return this.#channel() === 'preview' && latest && older(RELEASE.tag, latest) ? latest : RELEASE.tag
  }

  /** The pinned release runs in ComfyUI's environment as the plugin locked it, whatever a preview of its tag recorded. */
  #releaseOf(tag: string): Release {
    return { tag, requirements: tag === RELEASE.tag ? [] : (this.#previews.releases[tag]?.requirements ?? []) }
  }

  /**
   * Reads which releases are installed and which is in use, and on the preview channel looks up the newest, then once a
   * day; a folder that cannot be read shows as the engine having failed.
   */
  async start(): Promise<void> {
    try {
      // Read first: a previews file that cannot be read leaves no release to run, rather than previews run without
      // their requirements.
      this.#previews = await this.#readPreviews()
      await this.#adopt()
      await this.#read()
      const saved = await this.#saved()
      this.#active = saved.active ?? this.#releases[0] ?? null
      this.#previous = saved.previous
      await this.nodes.start()
    } catch (error) {
      this.#failed = { tag: RELEASE.tag, message: `无法读取 ComfyUI 的安装：${message(error)}` }
      this.#services.log(this.#failed.message, 'error')
    }
    this.#changed()
    if (this.#channel() === 'preview') this.#check()
  }

  /** Looks up the newest release, as `refresh` does, in the background. */
  #check(): void {
    void this.refresh().catch((error: unknown) => this.#services.log(`ComfyUI's newest release was not saved: ${message(error)}`, 'error'))
  }

  async #readPreviews(): Promise<Previews> {
    const text = await readFile(this.#previewsFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return { releases: {} }
    const saved = JSON.parse(text) as Partial<Previews> | null
    // The SHA-256 recorded is all that checks a preview's archive, so a file that does not say it is not passed over.
    if (!isPreviews(saved)) throw new Error(`${this.#previewsFile} 不是 PiCreation 能读的文件`)
    return saved
  }

  /**
   * A preview of the tag this plugin now pins was unpacked from an archive trusted as first downloaded: its folder is
   * the pinned release only when that archive had the pinned SHA-256, and is removed to be downloaded again otherwise.
   * The folder goes before the record, so a crash between the two removes it again at the next start.
   */
  async #adopt(): Promise<void> {
    const { [RELEASE.tag]: pinned, ...releases } = this.#previews.releases
    if (!pinned) return
    if (pinned.sha256 !== RELEASE.sha256) await rm(join(this.#releasesDir, RELEASE.tag), { recursive: true, force: true })
    this.#previews = { ...this.#previews, releases }
    await replace(this.#previewsFile, JSON.stringify(this.#previews))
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
    await replace(this.#activeFile, JSON.stringify({ active: tag, previous: this.#previous }))
  }

  state(): LibraryState {
    const offered = this.#offered()
    const item = (tag: string): LibraryItem => {
      const down = this.#down?.tag === tag ? this.#down.message : undefined
      const step = this.#installing?.tag === tag ? this.#step : null
      const failed = this.#failed?.tag === tag ? this.#failed.message : undefined
      const shown: LibraryItem = {
        id: itemId(tag),
        kind: 'engine',
        name: `ComfyUI ${version(tag)}`,
        ...(tag === RELEASE.tag
          ? { note: '已验证', tip: 'PiCreation 测试过的版本' }
          : tag === offered || this.#previews.releases[tag]
            ? { note: '预览版', tip: `${tag} 未经 PiCreation 验证` }
            : { note: `${older(tag, RELEASE.tag) ? '先前' : '较新'}的版本`, tip: '使用它即换回这个版本' }),
        state: 'installed',
        ...(tag === this.#active ? { active: true } : {}),
        ...(tag === offered ? { recommended: true } : {}),
      }
      if (step) return { ...shown, note: step.note, state: 'downloading', progress: { fraction: step.fraction } }
      if (failed) return { ...shown, state: 'failed', problem: failed }
      if (!this.#releases.includes(tag)) return { ...shown, state: 'available' }
      return down ? { ...shown, state: 'failed', problem: down } : shown
    }
    // The pinned release first, then the one offered, being installed or failed to install, then the others installed.
    const tags = new Set([RELEASE.tag, offered, this.#installing?.tag, this.#failed?.tag, ...this.#releases])
    const lookup = this.#channel() === 'preview'
    return {
      items: [...tags].filter((tag) => tag !== undefined).map(item),
      ...(lookup && this.#previews.checked ? { refreshed: this.#previews.checked } : {}),
      ...(lookup && this.#lookup ? { problem: this.#lookup } : {}),
    }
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
    const tag = [RELEASE.tag, this.#offered(), this.#failed?.tag].find((t) => t !== undefined && itemId(t) === id)
    if (!tag) return
    const abort = new AbortController()
    this.#failed = undefined
    const done = this.#install(tag, abort.signal)
      .catch((error: unknown) => {
        if (abort.signal.aborted) return
        this.#failed = { tag, message: message(error) }
        this.#services.log(`ComfyUI ${tag} could not be installed: ${this.#failed.message}`, 'error')
      })
      .finally(() => {
        this.#installing = null
        this.#step = null
        this.#changed()
      })
    this.#installing = { tag, abort, done }
  }

  cancel(): void {
    this.#installing?.abort.abort(new Error('cancelled'))
  }

  async remove(id: string): Promise<void> {
    const installing = this.#installing
    const tag = [...this.#releases, RELEASE.tag, installing?.tag, this.#failed?.tag].find((t) => t !== undefined && itemId(t) === id)
    if (!tag) return
    if (installing?.tag === tag) {
      this.cancel()
      // An install called off between its last step and its end must not mark the folder removed here as installed.
      await installing.done
    }
    if (this.#failed?.tag === tag) this.#failed = undefined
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
      this.#previews = { ...this.#previews, releases: {} }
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

  /**
   * On the preview channel, looks up the newest release ComfyUI published; on the stable one the release is pinned in
   * the plugin, and a newer plugin brings a newer one.
   */
  async refresh(): Promise<void> {
    if (this.#channel() !== 'preview') return
    let tag: unknown
    try {
      const answer = await this.#services.net.fetch(LATEST, { headers: { accept: 'application/vnd.github+json' } })
      if (answer.status !== 200) throw new Error(`无法从 GitHub 获取版本：稍后重试（状态码 ${answer.status}）`)
      tag = answer.json<{ tag_name?: unknown }>().tag_name
      if (typeof tag !== 'string' || !TAG.test(tag)) throw new Error(`「${String(tag)}」不是 ComfyUI 的版本号`)
    } catch (error) {
      this.#lookup = '无法获取 ComfyUI 最新版本，显示上次的结果'
      this.#services.log(`could not look up the newest ComfyUI release: ${message(error)}`, 'warn')
      this.#changed()
      return
    }
    this.#lookup = undefined
    this.#previews = { ...this.#previews, latest: tag, checked: new Date().toISOString() }
    await replace(this.#previewsFile, JSON.stringify(this.#previews))
    this.#changed()
  }

  /**
   * After the channel changed, puts the release it offers in use when that one is installed, since the user chose it;
   * one not installed is offered to install. The release left stays as the one to go back to.
   */
  async #follow(): Promise<void> {
    const channel = this.#channel()
    if (channel === this.#followed) return
    this.#followed = channel
    await this.refresh()
    const tag = this.#offered()
    if (this.#releases.includes(tag) && tag !== this.#active) await this.#use(tag)
    this.#changed()
  }

  #stepTo(note: string, fraction: number): void {
    this.#step = { note, fraction }
    this.#changed()
  }

  async #install(tag: string, signal: AbortSignal): Promise<void> {
    const target = join(this.#releasesDir, tag)
    // A release unpacked before, whose environment failed to install, is not downloaded again.
    const fresh = !(await exists(join(target, INSTALLED)))
    if (fresh) await this.#unpack(tag, target, signal)
    this.#stepTo('正在安装 ComfyUI 运行环境，进度见「引擎与平台」', 0.2)
    await this.#services.python.install(ENV)
    if (tag !== RELEASE.tag) {
      this.#stepTo('正在为预览版派生运行环境', 0.6)
      // A preview whose requirements cannot go on ComfyUI's environment is not left installed, to be put in use.
      await this.nodes.prepare(this.#releaseOf(tag)).catch(async (error: unknown) => {
        if (fresh) await rm(target, { recursive: true, force: true })
        throw error
      })
    }
    if (signal.aborted) throw signal.reason
    await this.#read()
    // The ComfyUI running goes on until no run needs it (see `url`), and its release stays as the one to go back to.
    await this.#use(tag)
  }

  /**
   * Downloads release `tag` and unpacks it into `target`; a preview's SHA-256 and requirements are recorded before it
   * is marked unpacked.
   */
  async #unpack(tag: string, target: string, signal: AbortSignal): Promise<void> {
    const { downloads, archive, dataDir } = this.#services
    const preview = tag !== RELEASE.tag
    const sha256 = preview ? this.#previews.releases[tag]?.sha256 : RELEASE.sha256
    this.#stepTo('正在下载 ComfyUI', 0)
    const file = `comfyui/.downloads/${tag}.tar.gz`
    const url = preview ? archiveOf(tag) : RELEASE.url
    const id = await downloads.enqueue({ urls: [url], file, into: 'data', name: `ComfyUI ${tag}`, ...(sha256 ? { sha256 } : {}) })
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
    if (preview) {
      const requirements = (await requirementsOf(target, `ComfyUI ${tag} `)).filter(
        (r) => !TORCH.has(/^[A-Za-z0-9][\w.-]*/.exec(r)![0].toLowerCase()),
      )
      const release = { sha256: sha256 ?? (await sha256Of(join(dataDir, file))), requirements }
      this.#previews = { ...this.#previews, releases: { ...this.#previews.releases, [tag]: release } }
      await replace(this.#previewsFile, JSON.stringify(this.#previews))
    }
    await writeFile(join(target, INSTALLED), `${new Date().toISOString()}\n`)
    await rm(join(this.#root, '.downloads'), { recursive: true, force: true })
  }

  /** Removes the releases neither in use nor the one to go back to, once the one in use has started. */
  async #prune(): Promise<void> {
    const kept = new Set([this.#active, this.#previous, this.#installing?.tag, this.#server?.tag])
    const gone = this.#releases.filter((tag) => !kept.has(tag))
    if (!gone.length) return
    this.#releases = this.#releases.filter((tag) => !gone.includes(tag))
    for (const tag of gone) await rm(join(this.#releasesDir, tag), { recursive: true, force: true })
    this.#changed()
  }

  /**
   * The address of the running ComfyUI, started first when it is not running; null when none is installed. It is
   * started again for another release, memory setting, node packs or library folders, since it reads them at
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
    // A refresh that began idle cannot speak for a later setting change or a replacement server.
    const running = this.#server
    const moved = running && (running.tag !== tag || running.env !== env || running.paths !== paths || running.memory !== this.#memory())
    const python = await this.nodes.python()
    if (running && running === this.#server && ((running.env === env && running.python !== python) || (idle && moved))) await this.stop()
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

  /**
   * Why the ComfyUI that just stopped answering went down, waited for a moment, as its port closes before the app says
   * that it ended; undefined for one that still runs or was stopped on request.
   */
  async ended(): Promise<string | undefined> {
    const server = this.#server
    const program = server?.program
    if (program?.state() === 'ready')
      await new Promise<void>((resolve) => {
        const done = () => (clearTimeout(timer), off(), resolve())
        const timer = setTimeout(done, ENDED_MS)
        const off = program.onExit(done)
      })
    // Another release that went down before says nothing of this one.
    return this.#down?.tag === server?.tag ? this.#down?.message : undefined
  }

  #wentDown(tag: string, message: string): void {
    this.#down = { tag, message }
    this.#services.log(`ComfyUI ${tag}: ${message}`, 'error')
    this.#changed()
  }

  #supervise(tag: string, env: string, profile: string, python: string, paths: string): Server {
    const work = join(this.#services.dataDir, WORK)
    const yaml = join(this.#services.dataDir, 'extra_model_paths.yaml')
    const memory = this.#memory()
    const program = this.#services.process.supervise({
      name: 'ComfyUI',
      command: python,
      args: [
        ...['-s', '-c', LAUNCH, memory, 'main.py', '--listen', '127.0.0.1', '--port', '{port}'],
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
    // only at start, so a server still running keeps the folders it started with. The folders the packs' reviewed
    // install scripts make are made in their place, such as a model folder a pack lists.
    const made = this.nodes.state().packs.flatMap((pack) => stepsOf(pack)?.folders ?? [])
    const folders = [join(work, 'custom_nodes'), this.nodes.folder(), ...made.map((dir) => join(work, dir))].map((dir) =>
      mkdir(dir, { recursive: true }),
    )
    const prepared = Promise.all(folders).then(() => writeFile(yaml, paths))
    return { tag, env, profile, python, memory, paths, program, prepared }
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
