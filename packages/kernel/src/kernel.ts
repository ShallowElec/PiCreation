/**
 * The kernel: the open project, its runs, the plugins and the runtimes they share, as one object with the calls and
 * events of `Api`. It knows nothing of how it is reached: `serve` puts it on HTTP, tests call it in-process.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import sharp from 'sharp'
import { Backends } from './backend'
import { codec, thumbnail } from './codec'
import { Components } from './components'
import { embeddedRecipe } from './embedded'
import { fetchPicture } from './fetchPicture'
import { contactSheet, exportToFolder, exportZip, freeName, resolvePictures, type Picture } from './delivery'
import { useProxy } from './download'
import { Downloads } from './downloads'
import { folderRoots, listFolder } from './files'
import { KeptRuns } from './keptRuns'
import { Logs } from './logs'
import { ModelLibrary } from './modelLibrary'
import type { KernelParts } from './parts'
import { PluginManager } from './pluginManager'
import { PrefsStore } from './prefs'
import { Project, writeAtomic } from './project'
import { machineVault, type SecretStore } from './secrets'
import { bindCalls } from './routes'
import { backendsRoutes } from './routes/backends'
import { pluginsRoutes } from './routes/plugins'
import { Session } from './session'
import { Shares, type Access } from './shares'
import { CALLS, type Api, type Channel, type Events, type Session as SessionData, type Settings } from './shared/api'
import { day, extensionOf, type PicturePick } from './shared/delivery'
import { ASSET_ID, defaultRecipe, isPictureAsset, readImage } from './shared/image'
import type { NetSettings } from './shared/models'
import { KernelError, type CallContext, type Handlers } from './shared/rpc'
import { DEFAULT_NET, defaultPreferences, defaultSettings, NEW_PROJECT, Workspace } from './workspace'

export interface KernelOptions {
  /** Where the kernel keeps preferences, thumbnails, runtimes, installed plugins and the plugins' own data. */
  dataDir: string
  /** Where new projects go until the user picks another folder. */
  projectsDir: string
  /** The plugins that come with the app: they can be turned off but not removed. */
  builtInPlugins?: string
  /** More folders of plugins, such as ones being developed. */
  pluginDirs?: string[]
  /** The app's version, written into every project saved and shown to the user. */
  version: string
  /** The backend to use whatever the user picked last, as tests do with `fake`. */
  backend?: string
  /** Where plugins' credentials are kept; an encrypted file in `dataDir` unless the shell has a keychain to offer. */
  secrets?: SecretStore
}

export interface Kernel extends Api {
  readonly version: string
  /** Answers a call that came over HTTP, by name, with its arguments as they arrived; the calls above go through it too. */
  dispatch(name: string, args: unknown, ctx: CallContext): Promise<unknown>
  /** The file of one of the open project's assets; null for anything that is not an asset id. */
  assetPath(id: string): string | null
  /** A small JPEG of an asset, made on first use and kept; null when the project has no such asset. */
  thumbnail(id: string): Promise<Uint8Array | null>
  /** The newest preview PNG of a running picture; null when it is not running or has none yet. */
  preview(node: string): Uint8Array | null
  /** A download readied by `prepareDownload`: its file name and type, and a way to send it; null once it expired. */
  download(id: string): Download | null
  /** What a share link opens, when `key` is its key; null otherwise. */
  share(id: string, key: string): Access | null
  /** A small JPEG of the picture `asset` in the file at `path`, as `thumbnail` makes and keeps them. */
  thumbnailAt(asset: string, path: string): Promise<Uint8Array | null>
  /** Stops the plugins and waits for the last save. */
  close(): Promise<void>
}

interface Download {
  name: string
  type: string
  /** Makes the file and writes it piece by piece; `write` resolves when it can take the next piece. */
  send(write: (chunk: Uint8Array) => Promise<void>): Promise<void>
}

/** How long, in ms, an address from `prepareDownload` works. */
const DOWNLOAD_MS = 10 * 60 * 1000

/** How often, in ms, the kernel asks whether the runtimes it downloaded have newer versions. */
const COMPONENT_CHECK_MS = 6 * 60 * 60 * 1000

/**
 * Opens the project used last (when it is gone, the default one) and returns the kernel. The plugins start after it
 * returns, so serving the page is never held up by a plugin. Rejects when no project can be opened at all.
 */
export async function createKernel(options: KernelOptions): Promise<Kernel> {
  const { dataDir, version } = options
  const workspace = new Workspace(options.projectsDir, join(dataDir, 'prefs.json'))
  const prefs = new PrefsStore(workspace)
  const listeners = new Map<Channel, Set<(payload: never) => void>>()
  const emit = <C extends Channel>(channel: C, payload: Events[C]) => {
    for (const listener of listeners.get(channel) ?? []) (listener as (payload: Events[C]) => void)(payload)
  }

  let session: Session | null = null
  /** Something the user should hear about when a page first loads, such as why their last project did not open. */
  let notice: string | undefined

  const logs = new Logs((batch) => emit('log', batch), { file: join(dataDir, 'logs', 'kernel.log') })
  const components = new Components(join(dataDir, 'components'), (list) => emit('components', list))
  const preferences = () => ({ ...defaultPreferences(version), ...prefs.value.preferences })
  // Backends, the library and the queue tell the plugins of changes, and the plugins are built from them, so these
  // closures reach `plugins`, which is built before any of them is called.
  const backends = new Backends(
    options.backend ?? 'moss',
    (plugin) => plugins.settingsOf(plugin),
    (plugin) => plugins.credentialsOf(plugin),
    (info) => emit('backend', info),
  )
  const settings = (): Settings => prefs.value.settings ?? defaultSettings(backends.info().models)
  const net = (): NetSettings => prefs.value.net ?? DEFAULT_NET

  const library = new ModelLibrary(
    join(dataDir, 'library.json'),
    join(dataDir, 'models'),
    (state) => {
      emit('models', state)
      plugins.models(library.dir, state.models)
    },
    (message) => logs.add('kernel', 'warn', message),
  )
  const queue = new Downloads(join(dataDir, 'downloads.json'), {
    changed: (downloads) => {
      emit('downloads', { downloads, net: net() })
      plugins.downloads(downloads)
    },
    finished: async ({ file, urls, sha256, model }) => {
      if (file.startsWith(library.dir + sep)) await library.downloaded(file, { url: urls[0], ...(sha256 ? { sha256 } : {}), ...model })
    },
    error: (message) => logs.add('kernel', 'error', message),
  })
  const plugins: PluginManager = new PluginManager({
    dataDir,
    builtIn: options.builtInPlugins,
    pluginDirs: options.pluginDirs,
    vault: options.secrets ?? machineVault(join(dataDir, 'credentials.bin')),
    prefs,
    logs,
    components,
    backends,
    library,
    queue,
    net,
    changed: (info) => emit('plugins', info),
  })
  /** Puts the network settings to work: in the kernel, the plugin host and the queue. */
  const applyNet = () => {
    const n = net()
    useProxy(n.proxy)
    plugins.proxy(n.proxy)
    queue.limit(n.parallel, n.bandwidth)
  }

  function current(): Session {
    if (!session) throw new KernelError('unavailable', '没有打开的项目')
    return session
  }

  async function openProject(dir: string, name: string): Promise<void> {
    const project = await Project.open(dir, name, version)
    const keptFile = join(dataDir, 'runs', `${createHash('sha256').update(dir).digest('hex').slice(0, 16)}.json`)
    await mkdir(join(dataDir, 'runs'), { recursive: true })
    const kept = await KeptRuns.open(keptFile, (error) =>
      logs.add('kernel', 'warn', `gave up the runs kept for ${dir}: ${error instanceof Error ? error.message : String(error)}`),
    )
    await session?.close()
    /** The pictures whose failure is in the log already, so each failure is logged once. */
    let failed = new Set<string>()
    session = new Session(
      project,
      {
        runner: (assetPath) => backends.runner(assetPath, codec),
        check: (job, assetPath) => backends.check(job, assetPath),
        checkEdit: (recipe, step, size) => backends.checkEdit(recipe, step, size),
        newRecipe: () => defaultRecipe(settings(), backends.info()),
      },
      {
        update: (update) => emit('update', update),
        runs: (runs) => {
          for (const r of runs) {
            if (r.state !== 'failed' || failed.has(r.node)) continue
            const picture = readImage(session?.bus.document.nodes[r.node])?.name || r.node
            logs.add('kernel', 'error', `run of "${picture}" failed: ${r.message}`)
          }
          failed = new Set(runs.flatMap((r) => (r.state === 'failed' ? [r.node] : [])))
          emit('runs', runs)
        },
        error: (error) => {
          logs.add('kernel', 'error', `could not save the project: ${error instanceof Error ? error.message : String(error)}`)
          emit('error', `没能保存项目：${error instanceof Error ? error.message : String(error)}`)
        },
      },
      randomUUID,
      kept,
    )
    session.resume()
    await prefs.update({ lastProject: dir })
  }

  /** Opens another project; pages hear it and load the new session. */
  async function switchProject(dir: string, name: string): Promise<void> {
    await openProject(dir, name)
    emit('project', null)
  }

  const shares = new Shares(join(dataDir, 'shares'), (project) => {
    if (session?.project.dir === project) emit('shares', shares.list(project))
  })
  const downloads = new Map<string, { expires: number } & Download>()

  /** The pictures picked, resolved in the open project. */
  async function picturesOf(picks: PicturePick[]): Promise<Picture[]> {
    const s = current()
    const found = await resolvePictures(s.bus.document, picks, (a) => s.project.assetPath(a), backends.info().models)
    if (found.length === 0) throw new KernelError('refused', '所选的图都还没有画面')
    return found
  }

  /** A small JPEG of a picture, made on first use and kept: ids are hashes, so it is never stale and serves every project. */
  async function thumbnailAt(id: string, path: string): Promise<Uint8Array | null> {
    const file = join(dataDir, 'thumbs', `${id}.jpg`)
    const kept = await readFile(file).catch(() => null)
    if (kept) return kept
    const there = await stat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      },
    )
    if (!there) return null
    const made = await thumbnail(path)
    await mkdir(join(dataDir, 'thumbs'), { recursive: true })
    await writeAtomic(file, made)
    return made
  }

  const componentId = (id: string) => {
    const known = components.list().find((c) => c.id === id)
    if (!known) throw new KernelError('not-found', `没有叫 ${id} 的组件`)
    return known.id
  }

  const parts: KernelParts = {
    version,
    dataDir,
    emit,
    prefs,
    workspace,
    current,
    openProject: switchProject,
    logs,
    components,
    backends,
    library,
    queue,
    shares,
    plugins,
    net,
    settings,
    preferences,
  }

  const handlers: Handlers<typeof CALLS> = {
    ...pluginsRoutes(parts),
    ...backendsRoutes(parts),
    async session(): Promise<SessionData> {
      const s = current()
      const data: SessionData = {
        project: { name: s.project.name, dir: s.project.dir },
        document: s.bus.document,
        rev: s.bus.rev,
        history: s.history(),
        backend: backends.info(),
        runs: s.runs.states(),
        settings: settings(),
        preferences: preferences(),
        plugins: plugins.info(),
        components: components.list(),
        models: library.state(),
        downloads: { downloads: queue.list(), net: net() },
        unseenLogs: logs.unseen,
        app: { name: 'PiCreation', version, projects: workspace.projects },
        notice,
      }
      notice = undefined
      return data
    },
    execute: (request) => current().execute(request),
    undo: (baseRev) => current().bus.undo({ actor: 'user', baseRev }),
    redo: (baseRev) => current().bus.redo({ actor: 'user', baseRev }),
    run: (nodes) => current().runs.start(nodes),
    cancel: (node) => current().runs.cancel(node),
    runSteps: (node) => current().runSteps(node),
    importUrl: async (url) => current().project.putAsset(await fetchPicture(url)),
    async pictureInfo(asset) {
      const path = current().project.assetPath(asset)
      if (!path) throw new KernelError('not-found', `no asset ${asset}`)
      const meta = await sharp(path).metadata()
      // Turned as EXIF says, which is how the page shows it.
      const { width, height } = meta.autoOrient
      const backend = backends.info()
      const fit = (v: number) => Math.min(4096, Math.max(64, v))
      const base = { ...defaultRecipe(settings(), backend), width: fit(width), height: fit(height) }
      const found = embeddedRecipe(meta, base, backend)
      return found ? { width, height, ...found } : { width, height, recipe: null }
    },
    async adoptAssets(from, assets) {
      const s = current()
      const missing: string[] = []
      for (const id of assets) {
        // Ids come from the page, so only well-formed asset names are read, and only from that project's assets folder.
        if (!ASSET_ID.test(id)) continue
        const bytes = await readFile(join(from, 'assets', id)).catch(() => null)
        if (bytes) await s.project.putAsset(bytes)
        else missing.push(id)
      }
      return missing
    },
    saveSettings: (next) => prefs.update({ settings: next }),
    savePreferences: (next) => prefs.update({ preferences: next }),
    async moveProjects(dir) {
      workspace.projects = dir
      await prefs.update({ projects: workspace.projects })
      return workspace.projects
    },
    async newProject() {
      const name = await workspace.freeName()
      await switchProject(workspace.dirOf(name), name)
    },
    openProject: (dir) => switchProject(dir, basename(dir)),
    async renameProject(name) {
      const s = current()
      s.project.name = name
      await s.project.save(s.bus.document)
    },
    check: (node, recipe) => current().check(node, recipe),
    stepsCost: (node) => current().stepsCost(node),
    importModels: (paths) => library.import(paths),
    forgetModels: (path) => library.forget(path),
    removeModel: (id) => library.remove(id),
    setModelCard: (id, card) => library.setCard(id, card),
    rescanModels: (tools) => library.rescan(tools === true),
    pauseDownload: (id) => queue.pause(id),
    resumeDownload: (id) => queue.resume(id),
    cancelDownload: (id) => queue.cancel(id),
    clearDownloads: () => queue.clear(),
    async saveNetSettings(settings) {
      await prefs.update({ net: settings })
      applyNet()
      emit('downloads', { downloads: queue.list(), net: net() })
    },
    componentInstall: (id) => components.install(componentId(id)),
    componentRemove: (id) => components.remove(componentId(id)),
    async componentCheck() {
      await components.detect()
      await components.check()
    },
    listFolder: (path) => listFolder(path),
    folderRoots: () => folderRoots(workspace.projects),
    async exportPictures(options, folder, job) {
      const pictures = await picturesOf(options.pictures)
      const total = pictures.length
      return exportToFolder(pictures, options, folder, (done) => emit('export', { job, done, total }))
    },
    async saveSheet(options, dir) {
      const sheet = await contactSheet(await picturesOf(options.pictures), options)
      const extension = extensionOf[options.format]
      const name = `${await freeName(dir, `${options.title.trim() || current().project.name} ${day(new Date())}`, extension)}.${extension}`
      await writeFile(join(dir, name), sheet, { flag: 'wx' })
      return { files: 1, bytes: sheet.length, folder: dir }
    },
    async prepareDownload(kind, options) {
      const now = Date.now()
      for (const [id, d] of downloads) if (d.expires < now) downloads.delete(id)
      const id = randomUUID()
      const stamp = day(new Date())
      let download: Download
      // Each kind has its own options, and only these two have `naming` and `columns`.
      if (kind === 'zip' && 'naming' in options) {
        const pictures = await picturesOf(options.pictures)
        download = {
          name: `${current().project.name} ${stamp}.zip`,
          type: 'application/zip',
          send: (write) => exportZip(pictures, options, write),
        }
      } else if (kind === 'sheet' && 'columns' in options) {
        const pictures = await picturesOf(options.pictures)
        const extension = extensionOf[options.format]
        download = {
          name: `${options.title.trim() || current().project.name} ${stamp}.${extension}`,
          type: options.format === 'jpeg' ? 'image/jpeg' : `image/${options.format}`,
          send: async (write) => write(await contactSheet(pictures, options)),
        }
      } else throw new KernelError('invalid', `the options are not those of a ${kind} download`)
      downloads.set(id, { ...download, expires: now + DOWNLOAD_MS })
      return `/export/${id}/${encodeURIComponent(download.name)}`
    },
    async createShare(picks, title) {
      const s = current()
      const pictures = await picturesOf(picks)
      if (pictures.some((p) => p.kind !== 'image')) throw new KernelError('refused', '分享链接只能分享图片，请不要选择视频')
      return shares.create(
        s.project.dir,
        title || s.project.name,
        pictures.map(({ name, asset, width, height }) => ({ name, asset, width, height })),
      )
    },
    listShares: async () => shares.list(current().project.dir),
    revokeShare: (id) => shares.revoke(current().project.dir, id),
    logs: () => logs.state(),
    markLogsSeen: () => logs.markSeen(),
  }
  const { calls, dispatch } = bindCalls(CALLS, handlers)

  const kernel: Kernel = {
    version,
    on(channel, listener) {
      const set = listeners.get(channel) ?? new Set()
      listeners.set(channel, set)
      set.add(listener)
      return () => set.delete(listener)
    },
    ...calls,
    dispatch,
    importImage: async (bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new KernelError('invalid', 'expected the picture as bytes')
      return current().project.putAsset(bytes)
    },
    assetPath: (id) => session?.project.assetPath(id) ?? null,
    preview: (node) => session?.runs.preview(node) ?? null,
    async thumbnail(id) {
      const path = session?.project.assetPath(id)
      return path && isPictureAsset(id) ? thumbnailAt(id, path) : null
    },
    thumbnailAt,
    download(id) {
      const d = downloads.get(id)
      return d && d.expires >= Date.now() ? d : null
    },
    share: (id, key) => shares.open(id, key),
    async close() {
      clearInterval(checking)
      // The plugins stop first, so no backend hears its runs cancelled: they are kept and picked up at the next start.
      // The session closes in the same tick, before its runs hear their requests fail, so it keeps them rather than
      // forgetting them as failed.
      const stopped = plugins.stop()
      const closing = session?.close(true)
      await stopped
      await queue.close()
      await library.close()
      await closing
      await logs.close()
    },
  }

  await mkdir(dataDir, { recursive: true })
  await shares.load()
  await prefs.load()
  notice = await plugins.loadSecrets()
  const { backend, projects, lastProject: last } = prefs.value
  if (!options.backend && backend) backends.use(backend)
  if (projects) workspace.projects = projects
  let opened = false
  if (last) {
    try {
      await openProject(last, basename(last))
      opened = true
    } catch (error) {
      logs.add('kernel', 'warn', `could not reopen ${last}: ${error instanceof Error ? error.message : String(error)}`)
      notice = `上次的项目「${basename(last)}」打不开（${error instanceof Error ? error.message : String(error)}），先打开了默认项目。`
    }
  }
  if (!opened) await openProject(workspace.dirOf(NEW_PROJECT), NEW_PROJECT)

  applyNet()
  await library.load()
  await queue.load()

  void components.detect().then(() => components.check())
  const checking = setInterval(() => void components.check(), COMPONENT_CHECK_MS)
  checking.unref()
  plugins
    .load()
    .catch((error: unknown) =>
      logs.add('kernel', 'error', `could not load the plugins: ${error instanceof Error ? error.message : String(error)}`),
    )
  return kernel
}
