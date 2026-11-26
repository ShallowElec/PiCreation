/**
 * A ComfyUI PiCreation installs and runs itself, for a user who has none. The install is a pinned release unpacked
 * into the plugin's data folder, a virtual environment uv makes with the app's Python, PyTorch built for this
 * machine's CUDA and ComfyUI's requirements; it shows as the backend's one engine. It runs as a child of the plugin
 * host on a free port of this machine, with its models, inputs, outputs and custom nodes in a folder of the plugin's
 * that outlives upgrades, and the app's model library's folders as extra model paths, so models are shared, not copied.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import type { Library, LibraryItem, LibraryState, LogLevel, ModelEntry, ModelKind, PluginContext } from '@picreation/plugin-api'

/** The release installed, its archive's address and SHA-256. */
export const RELEASE = {
  tag: 'v0.45.0',
  url: 'https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/v0.45.0.tar.gz',
  sha256: '408670ede5da641b30a2b3f1e39e5b84d75c12357e75695416a6e6cc5bcbc4bb',
}
const ENGINE = 'comfyui'
/** Written into an install's folder once every step has worked; a folder without it is half done. */
const INSTALLED = '.picreation-installed'
/** How long a starting ComfyUI may take to answer: loading PyTorch and the custom nodes takes a while on a cold disk. */
const START_TIMEOUT_MS = 180_000
/** After a failed start, refreshes wait this long before trying again, twice as long after each failure up to 10 min. */
const RETRY_MS = 30_000
const RETRY_MAX_MS = 600_000
/** A ComfyUI that stayed up this long ends a run of failures: the next wait starts again from RETRY_MS. */
const STABLE_MS = 120_000
/**
 * Runs ComfyUI's main.py as the main module, after asking Linux to end it when the plugin host ends, so a host that is
 * killed leaves no ComfyUI behind holding the GPU.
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

/** ComfyUI's extra_model_paths.yaml for the library. */
export function modelPaths(models: ModelEntry[]): string {
  const lines = ['picreation:']
  for (const [folder, dirs] of libraryFolders(models)) lines.push(`  ${folder}: |`, ...dirs.map((dir) => `    ${dir}`))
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

/**
 * Where PyTorch comes from for an NVIDIA driver version: the newest CUDA build the driver runs (CUDA 13.0 needs 580,
 * 12.8 needs 570, 12.6 runs from 525 on), the CPU build without one, and PyPI's own on a Mac.
 */
export function torchIndex(driver: string | null, platform: NodeJS.Platform): string | null {
  if (platform === 'darwin') return null
  const major = Number(driver?.split('.')[0])
  const build = major >= 580 ? 'cu130' : major >= 570 ? 'cu128' : major >= 525 ? 'cu126' : 'cpu'
  return `https://download.pytorch.org/whl/${build}`
}

const run = (command: string, args: string[]) =>
  new Promise<string | null>((resolve) => execFile(command, args, { timeout: 6000 }, (error, stdout) => resolve(error ? null : stdout)))

/** A free port on this machine, which the server then takes. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/**
 * A ComfyUI started or starting: the release, its process once spawned, its address once it answers, and the model
 * paths it read.
 */
interface Server {
  tag: string
  child: ChildProcess | null
  stopped: boolean
  url: Promise<string>
  paths: string
}

/** Whether release tag `a` is older than `b` (`v0.9.0` before `v0.45.0`). */
const older = (a: string, b: string) => {
  const [x, y] = [a, b].map((tag) => tag.replace(/^v/, '').split('.').map(Number)) as [number[], number[]]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

/** Ends a ComfyUI process and waits for it to be gone; one that ignores the request is killed after 10 s. */
async function end(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  child.kill()
  const killer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  await exited
  clearTimeout(killer)
}

/** What a managed ComfyUI needs of the plugin's context. */
export type Services = Pick<PluginContext, 'components' | 'downloads' | 'archive' | 'models' | 'dataDir'> & {
  log(message: string, level: LogLevel): void
}

export class Managed implements Library {
  readonly #services: Services
  readonly #startTimeoutMs: number
  readonly #retryMs: number
  readonly #listeners = new Set<() => void>()
  /** The release installed, read from disk. */
  #installed: string | null = null
  #step: { note: string; fraction: number } | null = null
  #failed: string | undefined
  #installing: { abort: AbortController; done: Promise<void> } | null = null
  #server: Server | null = null
  /**
   * Why the last start failed, or the server ended on its own, with the model paths it had and when to try again; a
   * library that changed is tried at once, since a new folder may be what it lacked.
   */
  #down: { message: string; paths: string; at: number; wait: number } | undefined
  /** The wait after the last failure, kept through a start until the server has stayed up STABLE_MS. */
  #lastWait: number | undefined
  /** When the running server answered. */
  #upSince: number | undefined
  /** The exit of a server being stopped, which a new one waits for, so two never run side by side. */
  #stopping: Promise<void> = Promise.resolve()

  constructor(services: Services, options: { startTimeoutMs?: number; retryMs?: number } = {}) {
    this.#services = services
    this.#startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
    this.#retryMs = options.retryMs ?? RETRY_MS
  }

  get #root() {
    return join(this.#services.dataDir, 'comfyui')
  }

  /** Reads which release is installed; a folder that cannot be read shows as the engine having failed. */
  async start(): Promise<void> {
    try {
      const releases = await readdir(this.#root).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      })
      const done = await Promise.all(releases.map(async (tag) => ((await exists(join(this.#root, tag, INSTALLED))) ? tag : null)))
      this.#installed =
        done
          .filter((tag): tag is string => !!tag)
          .sort((a, b) => (older(a, b) ? -1 : 1))
          .at(-1) ?? null
    } catch (error) {
      this.#failed = `无法读取 ComfyUI 的安装：${error instanceof Error ? error.message : String(error)}`
      this.#services.log(this.#failed, 'error')
    }
    this.#changed()
  }

  state(): LibraryState {
    const installed = this.#installed
    const update = installed !== null && installed !== RELEASE.tag
    const item: LibraryItem = {
      id: ENGINE,
      kind: 'engine',
      name: `ComfyUI ${(installed ?? RELEASE.tag).replace(/^v/, '')}`,
      note:
        this.#step?.note ??
        (update ? `由 PiCreation 运行；可更新至 ${RELEASE.tag.replace(/^v/, '')}` : '由 PiCreation 安装并运行，模型与模型库共用'),
      recommended: true,
      ...(this.#step
        ? { state: 'downloading', progress: { fraction: this.#step.fraction } }
        : (this.#failed ?? (installed && this.#down?.message))
          ? { state: 'failed', problem: this.#failed ?? this.#down!.message }
          : installed
            ? { state: update ? 'update' : 'installed', active: true }
            : { state: 'available' }),
    }
    return { items: [item] }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  download(): void {
    if (this.#installing) return
    // Retrying a ComfyUI that went down starts it again at once; installing is for one that failed, and updating an
    // old release is the update's own action.
    if (this.#down && this.#installed && !this.#failed) {
      this.#down = undefined
      this.#changed()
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

  /** A fresh install, or none, starts with the base wait: an old one's failures say nothing about it. */
  #forgetFailures(): void {
    this.#down = undefined
    this.#lastWait = undefined
    this.#upSince = undefined
  }

  async remove(): Promise<void> {
    const installing = this.#installing
    this.cancel()
    // An install called off between its last step and its end must not mark the folder removed here as installed.
    await installing?.done
    this.#installed = null
    this.#forgetFailures()
    await this.stop()
    await rm(this.#root, { recursive: true, force: true })
    this.#changed()
  }

  async refresh(): Promise<void> {
    // The release is pinned in the plugin, so there is no list to fetch; a newer plugin brings a newer release.
  }

  #stepTo(note: string, fraction: number): void {
    this.#step = { note, fraction }
    this.#changed()
  }

  /** Runs a program of the install, its output to the log; rejects with its last lines when it fails. */
  #exec(command: string, args: string[], signal: AbortSignal, cwd?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd, signal, env: { ...process.env, PYTHONUNBUFFERED: '1' } })
      const tail: string[] = []
      for (const stream of [child.stdout, child.stderr])
        createInterface({ input: stream }).on('line', (line) => {
          tail.push(line)
          if (tail.length > 5) tail.shift()
          this.#services.log(`comfyui install: ${line}`, 'info')
        })
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(tail.join('\n') || `${command} 以代码 ${code} 退出`))))
    })
  }

  async #install(signal: AbortSignal): Promise<void> {
    const { downloads, archive, components } = this.#services
    const tag = RELEASE.tag
    this.#stepTo('正在下载 ComfyUI', 0)
    const id = await downloads.enqueue({
      urls: [RELEASE.url],
      file: `comfyui/.downloads/${tag}.tar.gz`,
      into: 'data',
      name: `ComfyUI ${tag}`,
      sha256: RELEASE.sha256,
    })
    // A cancel while the download was being queued came before there was anything to cancel.
    if (signal.aborted) downloads.cancel(id)
    else signal.addEventListener('abort', () => downloads.cancel(id), { once: true })
    await downloads.finished(id)
    this.#stepTo('正在解压 ComfyUI', 0.1)
    const staging = join(this.#root, '.staging')
    const target = join(this.#root, tag)
    await rm(staging, { recursive: true, force: true })
    await archive.extract(join(this.#services.dataDir, 'comfyui', '.downloads', `${tag}.tar.gz`), staging)
    const [top] = await readdir(staging)
    await rm(target, { recursive: true, force: true })
    await rename(join(staging, top!), target)
    await rm(staging, { recursive: true, force: true })
    this.#stepTo('正在准备 Python', 0.15)
    const [uv, python] = [await components.need('uv'), await components.need('python')]
    const venv = join(target, '.venv')
    const venvPython = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    await this.#exec(uv, ['venv', '--python', python, venv], signal)
    this.#stepTo('正在安装 PyTorch（首次需下载约 3 GB）', 0.2)
    const driver = (await run('nvidia-smi', ['--query-gpu=driver_version', '--format=csv,noheader']))?.split('\n')[0]?.trim() ?? null
    const index = torchIndex(driver, process.platform)
    await this.#exec(
      uv,
      ['pip', 'install', '--python', venvPython, 'torch', 'torchvision', 'torchaudio', ...(index ? ['--index-url', index] : [])],
      signal,
    )
    this.#stepTo('正在安装 ComfyUI 的依赖', 0.8)
    await this.#exec(uv, ['pip', 'install', '--python', venvPython, '-r', join(target, 'requirements.txt')], signal)
    if (signal.aborted) throw signal.reason
    await writeFile(join(target, INSTALLED), `${new Date().toISOString()}\n`)
    // From here on a start is of the new release, so none of the old one begins while its folder is removed.
    this.#installed = tag
    this.#forgetFailures()
    await this.stop()
    for (const old of await readdir(this.#root))
      if (old !== tag && !old.startsWith('.')) await rm(join(this.#root, old), { recursive: true, force: true })
    await rm(join(this.#root, '.downloads'), { recursive: true, force: true })
  }

  /**
   * The address of the running ComfyUI, started first when it is not running; null when none is installed. It is
   * started again for a library whose folders changed, since it reads them at start, only when `idle` (no run is under
   * way but the one asking), as starting again ends what it is doing. After a start failed, or it ended on its own, it
   * is tried again only after a wait that doubles with each failure, or at once when the library changed.
   */
  async url(idle: boolean): Promise<string | null> {
    const installed = this.#installed
    if (!installed) return null
    const paths = modelPaths(this.#services.models.list())
    const server = this.#server
    if (server && (server.tag !== installed || (idle && server.paths !== paths))) await this.stop()
    await this.#stopping
    if (!this.#server) {
      const down = this.#down
      if (down && down.paths === paths && Date.now() < down.at + down.wait) throw new Error(down.message)
      this.#server = this.#spawn(installed, paths)
    }
    return this.#server.url
  }

  #spawn(tag: string, paths: string): Server {
    const dir = join(this.#root, tag)
    const work = join(this.#services.dataDir, 'work')
    const yaml = join(this.#services.dataDir, 'extra_model_paths.yaml')
    const python = join(dir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const server: Server = { tag, child: null, stopped: false, paths, url: Promise.resolve('') }
    // Whatever ends it that was not asked for: what the engine shows, and when to try again.
    const down = (message: string) => {
      if (this.#server === server) this.#server = null
      if (server.stopped) return
      server.stopped = true
      const stayedUp = this.#upSince !== undefined && Date.now() - this.#upSince >= STABLE_MS
      const wait = this.#lastWait !== undefined && !stayedUp ? Math.min(this.#lastWait * 2, RETRY_MAX_MS) : this.#retryMs
      this.#lastWait = wait
      this.#upSince = undefined
      this.#down = { message, paths, at: Date.now(), wait }
      this.#services.log(`${message}; trying again in ${Math.round(wait / 1000)} s`, 'error')
      this.#changed()
    }
    server.url = (async () => {
      let child: ChildProcess | null = null
      let started = false
      try {
        // ComfyUI reads custom_nodes under its base folder at start and stops when there is none.
        await mkdir(join(work, 'custom_nodes'), { recursive: true })
        await writeFile(yaml, paths)
        const port = await freePort()
        if (server.stopped) throw new Error('ComfyUI 已停止')
        const args = ['--listen', '127.0.0.1', '--port', String(port), '--base-directory', work, '--extra-model-paths-config', yaml]
        const spawned = spawn(python, ['-s', '-c', LAUNCH, 'main.py', ...args, '--disable-auto-launch'], {
          cwd: dir,
          env: { ...process.env, PYTHONUNBUFFERED: '1' },
        })
        child = spawned
        server.child = spawned
        const kill = () => spawned.kill()
        process.on('exit', kill)
        const tail: string[] = []
        for (const stream of [spawned.stdout, spawned.stderr])
          createInterface({ input: stream }).on('line', (raw) => {
            const line = stripVTControlCharacters(raw)
            // Sampling progress bars are redrawn on every step; the rest is worth keeping.
            if (!line.trim() || /\d+%\|/.test(line)) return
            tail.push(line)
            if (tail.length > 8) tail.shift()
            this.#services.log(`comfyui: ${line}`, /\b(error|traceback|exception)\b/i.test(line) ? 'error' : 'info')
          })
        // A program that cannot be started, e.g. a venv whose Python moved, says so by `error`, and may never exit.
        const gone = new Promise<never>((_, reject) => {
          const ended = (why: string) => {
            process.off('exit', kill)
            const message = `ComfyUI ${why}${tail.length ? `：${tail.slice(-3).join(' ')}` : ''}`
            // Once it has answered, an end is the server going down; before, the start reports it.
            if (started) down(message)
            reject(new Error(message))
          }
          spawned.once('error', (error) => ended(`无法启动（${error.message}）`))
          spawned.once('exit', (code, signal) => ended(`已退出（${signal ?? `代码 ${code}`}）`))
        })
        const address = `http://127.0.0.1:${port}`
        await Promise.race([gone, this.#ready(address, () => spawned.exitCode !== null || spawned.signalCode !== null)])
        started = true
        this.#down = undefined
        this.#upSince = Date.now()
        this.#changed()
        return address
      } catch (error) {
        // Ended before anyone hears of it: one that did not answer in time would otherwise hold the GPU, and a run
        // could start a second beside it while it is still exiting.
        if (child) await end(child)
        down(error instanceof Error ? error.message : String(error))
        throw error
      }
    })()
    return server
  }

  /** Resolves once the server answers; rejects when it has not in time, and gives up once it is `gone`. */
  async #ready(address: string, gone: () => boolean): Promise<void> {
    const deadline = Date.now() + this.#startTimeoutMs
    while (!gone()) {
      const answered = await fetch(`${address}/system_stats`).then(
        (response) => response.ok,
        () => false,
      )
      if (answered) return
      if (Date.now() > deadline) throw new Error('ComfyUI 启动超时')
      // Starting takes seconds; asking twice a second costs nothing next to it.
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error('ComfyUI 启动时退出了')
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
    server.stopped = true
    if (!server.child) return
    const ending = end(server.child)
    this.#stopping = ending
    await ending
  }
}
