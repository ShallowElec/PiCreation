/**
 * The kernel: the open project, its runs, the plugins and the runtimes they share, as one object with the calls and
 * events of `Api`. It knows nothing of how it is reached: `serve` puts it on HTTP, tests call it in-process.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path'
import type { Manifest, ModelEntry } from '@picreation/plugin-api'
import sharp from 'sharp'
import { Backends, type PluginCredentials } from './backend'
import { codec, thumbnail } from './codec'
import { Components } from './components'
import { embeddedRecipe } from './embedded'
import { fetchPicture } from './fetchPicture'
import { contactSheet, exportToFolder, exportZip, freeName, resolvePictures, type Picture } from './delivery'
import { useProxy } from './download'
import { Downloads, requestSchema } from './downloads'
import { folderRoots, listFolder } from './files'
import { PluginHost } from './pluginHost'
import { installPlugin } from './pluginInstall'
import { KeptRuns } from './keptRuns'
import { Logs } from './logs'
import { cardSchema, ModelLibrary, ruleSchema, toldSchema } from './modelLibrary'
import { discoverPlugins, type FoundPlugin, type PluginProblem } from './plugins'
import { Project, writeAtomic } from './project'
import { machineVault, type SecretStore, type Secrets } from './secrets'
import { Session } from './session'
import { Shares, type Access } from './shares'
import {
  LIBRARY_METHODS,
  type Api,
  type Channel,
  type CredentialInfo,
  type Events,
  type LibraryMethod,
  type PluginInfo,
  type Plugins,
  type PluginSetting,
  type Session as SessionData,
  type Settings,
} from './shared/api'
import {
  day,
  extensionOf,
  exportSchema,
  sheetSchema,
  shareSchema,
  type ExportOptions,
  type PicturePick,
  type SheetOptions,
} from './shared/delivery'
import { ASSET_ID, defaultRecipe, isPictureAsset, readImage, recipeSchema } from './shared/image'
import { MODEL_FORMATS, MODEL_SITE_HOSTS, onHosts, type NetSettings } from './shared/models'
import {
  DEFAULT_NET,
  defaultPreferences,
  defaultSettings,
  NEW_PROJECT,
  netSchema,
  preferencesSchema,
  settingsSchema,
  Workspace,
  type Prefs,
} from './workspace'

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

const strings = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error('expected a list of node ids')
  return value
}
const revOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)
const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new Error(`expected ${what}`)
  return value
}
/** Paths come from pages, which may run on another machine; a relative one would quietly mean the kernel's own folder. */
const absolute = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${what}要用完整路径`)
  return value
}
/** Where a download's relative `file` goes in `root`; the path comes from code the kernel does not trust with paths. */
const within = (root: string, file: string): string => {
  const target = resolve(root, file)
  if (!target.startsWith(root + sep)) throw new Error(`a download cannot go outside its folder: ${file}`)
  return target
}

/**
 * Opens the project used last (when it is gone, the default one) and returns the kernel. The plugins start after it
 * returns, so serving the page is never held up by a plugin. Rejects when no project can be opened at all.
 */
export async function createKernel(options: KernelOptions): Promise<Kernel> {
  const { dataDir, version } = options
  const workspace = new Workspace(options.projectsDir, join(dataDir, 'prefs.json'))
  const listeners = new Map<Channel, Set<(payload: never) => void>>()
  const emit = <C extends Channel>(channel: C, payload: Events[C]) => {
    for (const listener of listeners.get(channel) ?? []) (listener as (payload: Events[C]) => void)(payload)
  }

  let session: Session | null = null
  let prefs: Prefs = {}
  let host: PluginHost | null = null
  /** The plugins turned on, for the settings they declare. */
  let manifests: Manifest[] = []
  /** Everything the last look for plugins found, usable or not. */
  let found: { plugins: FoundPlugin[]; problems: PluginProblem[] } = { plugins: [], problems: [] }
  /** Something the user should hear about when a page first loads, such as why their last project did not open. */
  let notice: string | undefined
  const vault = options.secrets ?? machineVault(join(dataDir, 'credentials.bin'))
  let secrets: Secrets = {}

  /** The settings a plugin declares, with what the user set. */
  function pluginSettings(plugin: string): PluginSetting[] {
    const manifest = manifests.find((m) => m.id === plugin)
    return Object.entries(manifest?.settings ?? {}).map(([key, s]) => ({
      plugin,
      key,
      ...s,
      value: prefs.plugins?.[plugin]?.[key] ?? (s.type === 'folders' ? [] : s.type === 'choice' ? s.options[0]?.value : ''),
    }))
  }

  /** The credentials a plugin declares, with whether each is saved; a secret's value never leaves the kernel. */
  function pluginCredentials(plugin: string): CredentialInfo[] {
    const manifest = manifests.find((m) => m.id === plugin) ?? found.plugins.find((p) => p.manifest.id === plugin)?.manifest
    return Object.entries(manifest?.credentials ?? {}).map(([key, c]) => {
      const value = secrets[plugin]?.[key]
      return { plugin, key, ...c, saved: value !== undefined, ...(c.type === 'text' && value !== undefined ? { value } : {}) }
    })
  }

  /** What a backend's plugin gets with every call, and the first credential it needs that is missing. */
  function credentialsOf(plugin: string): PluginCredentials {
    const fields = pluginCredentials(plugin)
    const missing = fields.find((c) => !c.saved && !c.optional)
    return { fields, values: { ...secrets[plugin] }, ...(missing ? { missing: missing.title } : {}) }
  }

  const logs = new Logs((batch) => emit('log', batch), { file: join(dataDir, 'logs', 'kernel.log') })
  const components = new Components(join(dataDir, 'components'), (list) => emit('components', list))
  const preferences = () => ({ ...defaultPreferences(version), ...prefs.preferences })
  const backends = new Backends(options.backend ?? 'moss', pluginSettings, credentialsOf, (info) => emit('backend', info))
  const settings = (): Settings => prefs.settings ?? defaultSettings(backends.info().models)
  const net = (): NetSettings => prefs.net ?? DEFAULT_NET

  const library = new ModelLibrary(
    join(dataDir, 'library.json'),
    join(dataDir, 'models'),
    (state) => {
      emit('models', state)
      host?.models(library.dir, state.models)
    },
    (message) => logs.add('kernel', 'warn', message),
  )
  const queue = new Downloads(join(dataDir, 'downloads.json'), {
    changed: (downloads) => {
      emit('downloads', { downloads, net: net() })
      host?.downloads(downloads)
    },
    finished: async ({ file, urls, sha256, model }) => {
      if (file.startsWith(library.dir + sep)) await library.downloaded(file, { url: urls[0], ...(sha256 ? { sha256 } : {}), ...model })
    },
    error: (message) => logs.add('kernel', 'error', message),
  })
  /** Puts the network settings to work: in the kernel, the plugin host and the queue. */
  const applyNet = () => {
    const n = net()
    useProxy(n.proxy)
    host?.proxy(n.proxy)
    queue.limit(n.parallel, n.bandwidth)
  }

  function current(): Session {
    if (!session) throw new Error('no project is open')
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
    prefs = { ...prefs, lastProject: dir }
    await workspace.savePrefs(prefs)
  }

  /** Opens another project; pages hear it and load the new session. */
  async function switchProject(dir: string, name: string): Promise<void> {
    await openProject(dir, name)
    emit('project', null)
  }

  const builtIn = options.builtInPlugins
  /** Where plugins the user installs go; plugins' own data lives beside it, under plugins/<id>. */
  const installedPlugins = join(dataDir, 'installed-plugins')
  const isBuiltIn = (dir: string) => builtIn !== undefined && dir.startsWith(builtIn)

  /** Every plugin found and where it stands, for the plugins section of settings. */
  function pluginsInfo(): Plugins {
    const off = new Set(prefs.disabledPlugins)
    return {
      plugins: found.plugins.map(({ manifest, dir, entry }): PluginInfo => {
        const status = off.has(manifest.id) ? undefined : host?.status(manifest.id)
        return {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          dir,
          builtIn: isBuiltIn(dir),
          enabled: !off.has(manifest.id),
          state: off.has(manifest.id) ? 'off' : !entry ? 'idle' : (status?.state ?? 'starting'),
          ...(status?.state === 'failed' ? { reason: status.reason } : {}),
          settings: pluginSettings(manifest.id),
          credentials: pluginCredentials(manifest.id),
        }
      }),
      problems: found.problems,
    }
  }

  /** Built-in plugins, the ones the user installed, then the extra folders. */
  async function loadPlugins(): Promise<void> {
    found = await discoverPlugins([...(builtIn ? [builtIn] : []), installedPlugins, ...(options.pluginDirs ?? [])])
    const { plugins, problems } = found
    for (const { dir, reason } of problems) logs.add('kernel', 'warn', `skipped plugin folder ${dir}: ${reason}`)
    const off = new Set(prefs.disabledPlugins)
    const on = plugins.filter((p) => !off.has(p.manifest.id))
    manifests = on.map((p) => p.manifest)
    const hosted = await Promise.all(
      on.flatMap(({ manifest, entry }) => {
        if (!entry) return []
        const pluginData = join(dataDir, 'plugins', manifest.id)
        return [
          mkdir(pluginData, { recursive: true }).then(() => ({
            id: manifest.id,
            entry,
            dataDir: pluginData,
            settings: prefs.plugins?.[manifest.id] ?? {},
            credentials: { ...secrets[manifest.id] },
            backends: manifest.backends?.map((b) => b.id) ?? [],
          })),
        ]
      }),
    )
    host = new PluginHost(hosted, {
      catalog: (backend, catalog) => backends.catalog(backend, catalog),
      library: (backend, state) => backends.library(backend, state),
      status: () => emit('plugins', pluginsInfo()),
      need: (id) => components.need(id),
      log: (source, level, message) => logs.add(source, level, message),
      shared: () => ({ dir: library.dir, models: library.list(), downloads: queue.list(), proxy: net().proxy }),
      register: async (_, entry) => {
        const { card, ...told } = toldSchema.parse(entry)
        await library.register({ path: absolute(entry.path, '模型位置'), ...told, ...(card ? { card } : {}) })
      },
      classify: (plugin, rule) => {
        const parsed = ruleSchema.safeParse(rule)
        if (parsed.success) library.classify(parsed.data)
        else logs.add(plugin, 'error', `a model classifier rule was refused: ${parsed.error.message}`)
      },
      enqueue: async (plugin, id, wanted) => {
        const { file, into, ...request } = requestSchema.parse(wanted)
        return queue.add(plugin, { ...request, file: within(into === 'models' ? library.dir : join(dataDir, 'plugins', plugin), file) }, id)
      },
      cancelDownload: (plugin, id) => {
        if (!queue.list().some((d) => d.id === id && d.owner === plugin)) return
        queue.cancel(id).catch((error: unknown) => logs.add('kernel', 'error', `could not cancel a download: ${String(error)}`))
      },
    })
    backends.attach(
      manifests.flatMap((m) => (m.backends ?? []).map((b) => ({ ...b, plugin: m.id }))),
      host,
    )
    emit('plugins', pluginsInfo())
  }

  /** Stops the plugins and loads them again, after one was turned on or off, installed or removed. */
  async function reloadPlugins(): Promise<void> {
    await host?.stop()
    host = null
    await loadPlugins()
  }

  const shares = new Shares(join(dataDir, 'shares'), (project) => {
    if (session?.project.dir === project) emit('shares', shares.list(project))
  })
  const downloads = new Map<string, { expires: number } & Download>()

  /** The pictures picked, resolved in the open project. */
  async function picturesOf(picks: PicturePick[]): Promise<Picture[]> {
    const s = current()
    const found = await resolvePictures(s.bus.document, picks, (a) => s.project.assetPath(a), backends.info().models)
    if (found.length === 0) throw new Error('所选的图都还没有画面')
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

  const componentId = (id: unknown) => {
    const known = components.list().find((c) => c.id === id)
    if (!known) throw new Error(`没有叫 ${String(id)} 的组件`)
    return known.id
  }

  const kernel: Kernel = {
    version,
    on(channel, listener) {
      const set = listeners.get(channel) ?? new Set()
      listeners.set(channel, set)
      set.add(listener)
      return () => set.delete(listener)
    },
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
        plugins: pluginsInfo(),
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
    execute: async (request) => current().execute(request),
    undo: async (baseRev) => current().bus.undo({ actor: 'user', baseRev: revOf(baseRev) }),
    redo: async (baseRev) => current().bus.redo({ actor: 'user', baseRev: revOf(baseRev) }),
    run: async (nodes) => current().runs.start(strings(nodes)),
    cancel: async (node) => current().runs.cancel(strings([node])[0] ?? ''),
    runSteps: async (node) => current().runSteps(strings([node])[0] ?? ''),
    importImage: async (bytes) => {
      if (!(bytes instanceof Uint8Array)) throw new Error('expected the picture as bytes')
      return current().project.putAsset(bytes)
    },
    importUrl: async (url) => {
      if (typeof url !== 'string') throw new Error('expected an address')
      return current().project.putAsset(await fetchPicture(url))
    },
    async pictureInfo(asset) {
      const path = typeof asset === 'string' ? current().project.assetPath(asset) : null
      if (!path) throw new Error('expected an asset id')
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
      for (const id of strings(assets)) {
        // Ids come from the page, so only well-formed asset names are read, and only from that project's assets folder.
        if (!ASSET_ID.test(id)) continue
        const bytes = await readFile(join(absolute(from, '项目文件夹'), 'assets', id)).catch(() => null)
        if (bytes) await s.project.putAsset(bytes)
        else missing.push(id)
      }
      return missing
    },
    async saveSettings(next) {
      prefs = { ...prefs, settings: settingsSchema.parse(next) }
      await workspace.savePrefs(prefs)
    },
    async savePreferences(next) {
      prefs = { ...prefs, preferences: preferencesSchema.parse(next) }
      await workspace.savePrefs(prefs)
    },
    async moveProjects(dir) {
      workspace.projects = absolute(dir, '项目位置')
      prefs = { ...prefs, projects: workspace.projects }
      await workspace.savePrefs(prefs)
      return workspace.projects
    },
    async newProject() {
      const name = await workspace.freeName()
      await switchProject(workspace.dirOf(name), name)
    },
    async openProject(dir) {
      const path = absolute(dir, '项目文件夹')
      await switchProject(path, basename(path))
    },
    async renameProject(name) {
      if (typeof name !== 'string' || !name.trim()) throw new Error('a project needs a name')
      const s = current()
      s.project.name = name.trim()
      await s.project.save(s.bus.document)
    },
    check: (node, recipe) => current().check(strings([node])[0] ?? '', recipe ? recipeSchema.parse(recipe) : undefined),
    async useBackend(id) {
      if (typeof id !== 'string') throw new Error('expected a backend id')
      backends.use(id)
      prefs = { ...prefs, backend: id }
      await workspace.savePrefs(prefs)
    },
    async savePluginSetting(plugin, key, value) {
      const setting = pluginSettings(String(plugin)).find((s) => s.key === key)
      if (!setting) throw new Error(`no setting ${String(key)} in ${String(plugin)}`)
      const ok =
        setting.type === 'file'
          ? typeof value === 'string'
          : setting.type === 'choice'
            ? setting.options?.some((o) => o.value === value)
            : Array.isArray(value) && value.every((v) => typeof v === 'string')
      if (!ok) throw new Error(`setting ${setting.key} does not take ${JSON.stringify(value)}`)
      const values = { ...prefs.plugins?.[setting.plugin], [setting.key]: value }
      prefs = { ...prefs, plugins: { ...prefs.plugins, [setting.plugin]: values } }
      await workspace.savePrefs(prefs)
      host?.settings(setting.plugin, values)
      backends.refresh()
    },
    async saveCredential(plugin, key, value) {
      const credential = pluginCredentials(String(plugin)).find((c) => c.key === key)
      if (!credential || typeof value !== 'string') throw new Error(`no credential ${String(key)} in ${String(plugin)}`)
      const { [credential.key]: _replaced, ...others } = secrets[credential.plugin] ?? {}
      const values = value.trim() ? { ...others, [credential.key]: value.trim() } : others
      const next = { ...secrets, [credential.plugin]: values }
      await vault.save(next)
      secrets = next
      host?.credentials(credential.plugin, values)
      emit('plugins', pluginsInfo())
      backends.refresh()
    },
    balance: () => backends.balance(),
    async libraryCall(method, args) {
      if (!LIBRARY_METHODS.includes(method)) throw new Error(`no library method ${String(method)}`)
      const text = (a: unknown) => typeof a === 'string'
      if (!Array.isArray(args) || args.length > 1 || !args.every((a) => text(a) || (Array.isArray(a) && a.every(text)))) {
        throw new Error('library calls take a string or a list of strings')
      }
      return backends.libraryCall(method as LibraryMethod, args)
    },
    async importModels(paths) {
      if (!Array.isArray(paths)) throw new Error('expected a list of paths')
      await library.import(paths.map((p) => absolute(p, '模型位置')))
    },
    forgetModels: (path) => library.forget(absolute(path, '模型位置')),
    removeModel: (id) => library.remove(text(id, 'a model id')),
    setModelCard: (id, card) => library.setCard(text(id, 'a model id'), cardSchema.parse(card)),
    rescanModels: (tools) => library.rescan(tools === true),
    async downloadModel(request) {
      const { file, into: _models, ...wanted } = requestSchema.parse({ ...request, into: 'models' })
      const hosts = Object.values(MODEL_SITE_HOSTS).flat()
      if (!wanted.urls.every((url) => onHosts(url, hosts))) throw new Error('只能从模型网站下载模型')
      if (!MODEL_FORMATS[extname(file).toLowerCase()]) throw new Error('只能下载模型文件（.safetensors、.gguf、.ckpt 等）')
      const target = within(library.dir, file)
      // A file already there is never replaced, unless the library has hashed it and it is the very file asked for, which
      // the queue then finds complete. A download not finished yet has only its part file there.
      const there = await stat(target).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false
          throw error
        },
      )
      const same = (m: ModelEntry) => m.sha256 === wanted.sha256 && (m.path === target || m.copies.includes(target))
      if (there && !(wanted.sha256 && library.list().some(same))) throw new Error('模型库中已有同名文件，没有覆盖')
      // Not a plugin's: no plugin can see or cancel it.
      queue.add('app', { ...wanted, file: target })
    },
    pauseDownload: async (id) => queue.pause(text(id, 'a download id')),
    resumeDownload: async (id) => queue.resume(text(id, 'a download id')),
    cancelDownload: (id) => queue.cancel(text(id, 'a download id')),
    clearDownloads: async () => queue.clear(),
    async saveNetSettings(settings) {
      prefs = { ...prefs, net: netSchema.parse(settings) }
      await workspace.savePrefs(prefs)
      applyNet()
      emit('downloads', { downloads: queue.list(), net: net() })
    },
    async enablePlugin(id, on) {
      if (!found.plugins.some((p) => p.manifest.id === id) || typeof on !== 'boolean') throw new Error(`no plugin ${String(id)}`)
      const off = new Set(prefs.disabledPlugins)
      if (on) off.delete(id)
      else off.add(id)
      prefs = { ...prefs, disabledPlugins: [...off] }
      await workspace.savePrefs(prefs)
      await reloadPlugins()
    },
    async installPlugin(source) {
      const path = absolute(source, '插件位置')
      // What a model site put there is not a plugin the user picked: a page could otherwise download code and install it.
      await mkdir(library.dir, { recursive: true })
      const [real, models] = await Promise.all([realpath(path), realpath(library.dir)])
      if (real === models || real.startsWith(models + sep)) throw new Error('不能从模型库文件夹安装插件')
      const taken = new Set(found.plugins.filter((p) => isBuiltIn(p.dir)).map((p) => p.manifest.id))
      const manifest = await installPlugin(path, installedPlugins, taken)
      await reloadPlugins()
      return manifest.name
    },
    async removePlugin(id) {
      const plugin = found.plugins.find((p) => p.manifest.id === id)
      if (!plugin || isBuiltIn(plugin.dir)) throw new Error('内置插件无法卸载，可将其停用')
      await rm(plugin.dir, { recursive: true, force: true })
      await reloadPlugins()
    },
    componentInstall: (id) => components.install(componentId(id)),
    componentRemove: (id) => components.remove(componentId(id)),
    async componentCheck() {
      await components.detect()
      await components.check()
    },
    listFolder: (path) => listFolder(absolute(path, '文件夹')),
    folderRoots: () => folderRoots(workspace.projects),
    assetPath: (id) => session?.project.assetPath(id) ?? null,
    preview: (node) => session?.runs.preview(node) ?? null,
    async thumbnail(id) {
      const path = session?.project.assetPath(id)
      return path && isPictureAsset(id) ? thumbnailAt(id, path) : null
    },
    thumbnailAt,
    async exportPictures(options, folder, job) {
      const o = exportSchema.parse(options)
      const pictures = await picturesOf(o.pictures)
      const total = pictures.length
      const name = typeof job === 'string' ? job : ''
      return exportToFolder(pictures, o, absolute(folder, '导出位置'), (done) => emit('export', { job: name, done, total }))
    },
    async saveSheet(options, folder) {
      const o = sheetSchema.parse(options)
      const sheet = await contactSheet(await picturesOf(o.pictures), o)
      const dir = absolute(folder, '保存位置')
      const extension = extensionOf[o.format]
      const name = `${await freeName(dir, `${o.title.trim() || current().project.name} ${day(new Date())}`, extension)}.${extension}`
      await writeFile(join(dir, name), sheet, { flag: 'wx' })
      return { files: 1, bytes: sheet.length, folder: dir }
    },
    async prepareDownload(kind, options) {
      const now = Date.now()
      for (const [id, d] of downloads) if (d.expires < now) downloads.delete(id)
      const id = randomUUID()
      const stamp = day(new Date())
      let download: Download
      if (kind === 'zip') {
        const o: ExportOptions = exportSchema.parse(options)
        const pictures = await picturesOf(o.pictures)
        download = {
          name: `${current().project.name} ${stamp}.zip`,
          type: 'application/zip',
          send: (write) => exportZip(pictures, o, write),
        }
      } else if (kind === 'sheet') {
        const o: SheetOptions = sheetSchema.parse(options)
        const pictures = await picturesOf(o.pictures)
        const extension = extensionOf[o.format]
        download = {
          name: `${o.title.trim() || current().project.name} ${stamp}.${extension}`,
          type: o.format === 'jpeg' ? 'image/jpeg' : `image/${o.format}`,
          send: async (write) => write(await contactSheet(pictures, o)),
        }
      } else throw new Error(`no download of kind ${String(kind)}`)
      downloads.set(id, { ...download, expires: now + DOWNLOAD_MS })
      return `/export/${id}/${encodeURIComponent(download.name)}`
    },
    download(id) {
      const d = downloads.get(id)
      return d && d.expires >= Date.now() ? d : null
    },
    async createShare(picks, title) {
      const o = shareSchema.parse({ pictures: picks, title })
      const s = current()
      const pictures = await picturesOf(o.pictures)
      if (pictures.some((p) => p.kind !== 'image')) throw new Error('分享链接只能分享图片，请不要选择视频')
      return shares.create(
        s.project.dir,
        o.title || s.project.name,
        pictures.map(({ name, asset, width, height }) => ({ name, asset, width, height })),
      )
    },
    listShares: async () => shares.list(current().project.dir),
    async revokeShare(id) {
      if (typeof id !== 'string') throw new Error('expected a share id')
      await shares.revoke(current().project.dir, id)
    },
    share: (id, key) => shares.open(id, key),
    logs: async () => logs.state(),
    markLogsSeen: async () => logs.markSeen(),
    async close() {
      clearInterval(checking)
      // The plugins stop first, so no backend hears its runs cancelled: they are kept and picked up at the next start.
      // The session closes in the same tick, before its runs hear their requests fail, so it keeps them rather than
      // forgetting them as failed.
      const stopped = host?.stop()
      host = null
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
  prefs = await workspace.prefs()
  try {
    secrets = await vault.load()
  } catch (error) {
    // Without them a provider asks for its key again; the app itself still works.
    logs.add('kernel', 'error', `could not read the saved credentials: ${error instanceof Error ? error.message : String(error)}`)
    notice = '保存的插件凭据无法读取，需要重新填写。'
  }
  if (!options.backend && prefs.backend) backends.use(prefs.backend)
  if (prefs.projects) workspace.projects = prefs.projects
  const last = prefs.lastProject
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
  loadPlugins().catch((error: unknown) =>
    logs.add('kernel', 'error', `could not load the plugins: ${error instanceof Error ? error.message : String(error)}`),
  )
  return kernel
}
