import { randomUUID } from 'node:crypto'
import { basename, delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from 'electron'
import { ASSET_SCHEME, channels, type Request, type Session as SessionData, type Settings } from '../shared/api'
import { MockBackend } from './backend'
import { startPluginHost } from './pluginHost'
import { discoverPlugins } from './plugins'
import { Project } from './project'
import { Session } from './session'
import { defaultSettings, NEW_PROJECT, settingsSchema, Workspace, type Prefs } from './workspace'

// Pictures reach the page as pic-asset://asset/<id>, served from the open project's assets folder.
protocol.registerSchemesAsPrivileged([{ scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }])

// Tests (and anyone who wants a separate setup) move everything the app writes under one folder.
const home = process.env['PICREATION_HOME']
if (home) app.setPath('userData', join(home, 'user-data'))
const workspace = new Workspace(
  home ? join(home, 'projects') : join(app.getPath('documents'), 'PiCreation'),
  join(app.getPath('userData'), 'prefs.json'),
)
// The mock pretends each sampling step takes this long, so progress and the queue can be seen; tests set 0.
const backend = new MockBackend(Number(process.env['PICREATION_MOCK_STEP_MS'] ?? 60))

let window: BrowserWindow | null = null
let session: Session | null = null
let prefs: Prefs = {}
/** Something the user should hear about when the page first loads, such as why their last project did not open. */
let notice: string | undefined

function send(channel: string, payload: unknown): void {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload)
}

function current(): Session {
  if (!session) throw new Error('no project is open')
  return session
}

async function openProject(dir: string, name: string): Promise<void> {
  const project = await Project.open(dir, name)
  await session?.close()
  session = new Session(
    project,
    backend,
    {
      update: (update) => send(channels.update, update),
      runs: (runs) => send(channels.runs, runs),
      error: (error) => {
        console.error('[project]', error)
        send(channels.error, `没能保存项目：${error instanceof Error ? error.message : String(error)}`)
      },
    },
    randomUUID,
  )
  prefs = { ...prefs, lastProject: dir }
  await workspace.savePrefs(prefs)
}

/** Opens another project and reloads the page, which then asks for the new session. */
async function switchProject(dir: string, name: string): Promise<void> {
  await openProject(dir, name)
  window?.webContents.reload()
}

function settings(): Settings {
  return prefs.settings ?? defaultSettings(backend.info.models)
}

function sessionData(): SessionData {
  const s = current()
  return {
    project: { name: s.project.name, dir: s.project.dir },
    document: s.bus.document,
    rev: s.bus.rev,
    history: s.history(),
    backend: backend.info,
    runs: s.runs.states(),
    settings: settings(),
    notice,
  }
}

const strings = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new Error('expected a list of node ids')
  return value
}
const revOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)

function handleRequests(): void {
  ipcMain.handle(channels.session, () => {
    const data = sessionData()
    notice = undefined
    return data
  })
  ipcMain.handle(channels.execute, (_event, request: Request) => current().execute(request))
  ipcMain.handle(channels.undo, (_event, baseRev: unknown) => current().bus.undo({ actor: 'user', baseRev: revOf(baseRev) }))
  ipcMain.handle(channels.redo, (_event, baseRev: unknown) => current().bus.redo({ actor: 'user', baseRev: revOf(baseRev) }))
  ipcMain.handle(channels.run, (_event, nodes: unknown) => current().runs.start(strings(nodes)))
  ipcMain.handle(channels.cancel, (_event, node: unknown) => current().runs.cancel(strings([node])[0] ?? ''))
  ipcMain.handle(channels.importImage, (_event, bytes: unknown) => {
    if (!(bytes instanceof Uint8Array)) throw new Error('expected the picture as bytes')
    return current().project.putAsset(bytes)
  })
  ipcMain.handle(channels.saveSettings, async (_event, next: unknown) => {
    prefs = { ...prefs, settings: settingsSchema.parse(next) }
    await workspace.savePrefs(prefs)
  })
  ipcMain.handle(channels.newProject, async () => {
    const name = await workspace.freeName()
    await switchProject(workspace.dirOf(name), name)
  })
  ipcMain.handle(channels.openProject, async () => {
    const options = { title: '打开项目', properties: ['openDirectory', 'createDirectory'] } satisfies Electron.OpenDialogOptions
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const dir = picked.filePaths[0]
    if (!picked.canceled && dir) await switchProject(dir, basename(dir))
  })
  ipcMain.handle(channels.renameProject, async (_event, name: unknown) => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('a project needs a name')
    const s = current()
    s.project.name = name.trim()
    await s.project.save(s.bus.document)
  })
  ipcMain.handle(channels.revealProject, async () => {
    const problem = await shell.openPath(current().project.dir)
    if (problem) throw new Error(problem)
  })
}

async function openWindow(): Promise<void> {
  window = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    // Matches Starry's --sr-void, so the window never flashes white before the page paints.
    backgroundColor: '#090705',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, '../preload/index.cjs'),
    },
  })
  const opened = window
  opened.once('ready-to-show', () => opened.show())
  // The window only ever shows our own page: no pop-ups, no navigating away.
  opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  opened.webContents.on('will-navigate', (event) => event.preventDefault())
  // electron-vite's dev server, never in a packaged build, where an inherited variable must not redirect the window.
  const devServer = !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
  try {
    await (devServer ? opened.loadURL(devServer) : opened.loadFile(join(import.meta.dirname, '../renderer/index.html')))
  } finally {
    // Shown even when the page fails, so the app is never left running with no window.
    if (!opened.isDestroyed()) opened.show()
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void openWindow()
})

// Quitting waits for the last save.
let quitting = false
app.on('before-quit', (event) => {
  if (quitting || !session) return
  event.preventDefault()
  quitting = true
  void session.flush().finally(() => app.quit())
})

/** Built-in plugins in the workspace's plugins/ folder, then any folders listed in PICREATION_PLUGIN_DIRS. */
function pluginDirs(): string[] {
  const extra = process.env['PICREATION_PLUGIN_DIRS']?.split(delimiter).filter(Boolean) ?? []
  return [join(app.getAppPath(), '..', '..', 'plugins'), ...extra]
}

async function loadPlugins(): Promise<void> {
  const { plugins, problems } = await discoverPlugins(pluginDirs())
  for (const { dir, reason } of problems) console.warn(`[plugins] skipped ${dir}: ${reason}`)
  startPluginHost(plugins)
}

/** Opens the project used last time; when it is gone, the default project instead. */
async function openFirstProject(): Promise<void> {
  prefs = await workspace.prefs()
  const last = prefs.lastProject
  if (last) {
    try {
      await openProject(last, basename(last))
      return
    } catch (error) {
      console.warn(`[project] could not reopen ${last}:`, error)
      notice = `上次的项目「${basename(last)}」打不开（${error instanceof Error ? error.message : String(error)}），先打开了默认项目。`
    }
  }
  await openProject(workspace.dirOf(NEW_PROJECT), NEW_PROJECT)
}

// The window comes first; plugins activate once it has loaded, so start-up is never held up by a plugin.
void app
  .whenReady()
  .then(async () => {
    protocol.handle(ASSET_SCHEME, (request) => {
      const path = session?.project.assetPath(new URL(request.url).pathname.slice(1))
      return path ? net.fetch(pathToFileURL(path).toString()) : new Response(null, { status: 404 })
    })
    // The window is all canvas; on macOS the menu stays, since the system bar holds it and Cmd+Q lives there.
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
    handleRequests()
    try {
      await openFirstProject()
    } catch (error) {
      // Without a project there is nothing to show; say why instead of running on with no window.
      dialog.showErrorBox('PiCreation 打不开项目', error instanceof Error ? error.message : String(error))
      app.quit()
      return
    }
    await openWindow()
  })
  .catch((error: unknown) => console.error('[window] the app did not start:', error))
  .then(loadPlugins)
