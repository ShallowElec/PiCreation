/**
 * The Electron shell: starts the kernel as a child process, opens the window on the page the kernel serves, and adds
 * what only a desktop app has: native dialogs, the file manager, the window and menu, updates, and the model sites'
 * windows (`browser.ts`).
 */
import { execFile, fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, safeStorage, session, shell } from 'electron'
import type { KernelReport, ShellMessage } from '@picreation/kernel'
import kernelPackage from '@picreation/kernel/package.json' with { type: 'json' }
import type { Calls, Install } from '@picreation/kernel/shared/api'
import type { MachinesState } from '@picreation/kernel/shared/calls/machines'
import { cleanName } from '@picreation/kernel/shared/delivery'
import { ASSET_ID } from '@picreation/kernel/shared/image'
import { shellChannels, type LocalPort, type UpdatePreferences } from '../shared/shell'
import { siteBrowser } from './browser'
import { readLocalPort, saveLocalPort } from './localPort'
import { trackSessions } from './proxy'
import { mayQuit, QUIT_CHOICES, QuitQuestion } from './quitGuard'
import { ownAppImage, security, type AdminCalls } from './remote'
import { Updates, type RollbackKernel } from './updates'
import icon from '../../build/icon.png?asset'

// Tests (and anyone who wants a separate setup) move everything the app writes under one folder.
const home = process.env['PICREATION_HOME']
if (home) app.setPath('userData', join(home, 'user-data'))

let window: BrowserWindow | null = null
let kernel: ChildProcess | null = null
let quitting = false
let port = 0
let local: LocalPort
const token = randomBytes(32).toString('base64url')

/**
 * Calls the kernel this shell started at `path` with `args`, as the HTTP API takes them; the answer or its error, with
 * the kernel's `code`. `signal` gives up waiting.
 */
async function callKernel<T>(path: string, authorization: string, args: unknown[], signal?: AbortSignal): Promise<T> {
  // JSON has no undefined: in a list it becomes null, which an optional argument refuses, so a left-out one is dropped.
  while (args.length && args.at(-1) === undefined) args.pop()
  const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
    method: 'POST',
    headers: { authorization },
    body: JSON.stringify(args),
    ...(signal ? { signal } : {}),
  })
  const body = (await res.json()) as unknown
  if (!res.ok) {
    const { error, code } = body as { error?: string; code?: string }
    throw Object.assign(new Error(error ?? `内核返回了 ${res.status}`), { code })
  }
  return body as T
}

/** Calls the kernel with the launch token, as the page does. */
const rpc = <K extends keyof Calls>(name: K, ...args: Parameters<Calls[K]>) =>
  callKernel<Awaited<ReturnType<Calls[K]>>>(`rpc/${name}`, `Bearer ${token}`, args)

const sites = siteBrowser({
  siteRules: () => rpc('siteRules'),
  siteStep: (...args) => rpc('siteStep', ...args),
  downloadModel: (request) => rpc('downloadModel', request),
  captureDownload: (request) => rpc('captureDownload', request),
  reproduceExample: (...args) => rpc('reproduceExample', ...args),
})

/** Calls the admin channel; the launch token does not open it, but the secret the kernel wrote at this start does. */
function admin<N extends keyof AdminCalls>(name: N, ...args: Parameters<AdminCalls[N]>): ReturnType<AdminCalls[N]> {
  return readFile(join(app.getPath('userData'), 'admin.secret'), 'utf8').then((secret) =>
    callKernel(`admin/${name}`, `Admin ${secret}`, args),
  ) as ReturnType<AdminCalls[N]>
}

const rollbackKernel: RollbackKernel = {
  previous: () => callKernel<Install | null>('rpc/installs', `Bearer ${token}`, []),
  downgrade: (to, force) => admin('projects.downgrade', { to, force }),
}

const updates = new Updates(
  (state) => {
    if (window && !window.isDestroyed()) window.webContents.send(shellChannels.updateState, state)
  },
  rollbackKernel,
  () => (window && !window.isDestroyed() ? window : null),
)
const applyProxy = trackSessions(app, () => session.defaultSession)

// electron-vite's dev server, never in a packaged build, where an inherited variable must not redirect the window.
const devServer = !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
/**
 * Where the kernel, its Node, the built-in plugins and the sample board are: in an installed app its resources folder
 * (scripts/runtime.mjs puts the kernel and Node there); run from source, the workspace beside this app, and the Node in
 * PICREATION_NODE or on the PATH.
 */
const workspace = (...path: string[]) => join(app.getAppPath(), '..', '..', ...path)
const resources = (...path: string[]) => join(process.resourcesPath, ...path)
/** The sample board the first run offers, a project file in the app's resources. */
const SAMPLE_BOARD = 'sample-board.picreation'
const kernelEntry = () => (app.isPackaged ? resources('kernel', 'dist', 'cli.js') : workspace('packages', 'kernel', 'dist', 'cli.js'))
const builtInPlugins = () => (app.isPackaged ? resources('plugins') : workspace('plugins'))
const sampleBoard = () => (app.isPackaged ? resources(SAMPLE_BOARD) : workspace('apps', 'desktop', 'resources', SAMPLE_BOARD))
const nodeBinary = () =>
  app.isPackaged
    ? resources('node', process.platform === 'win32' ? 'node.exe' : join('bin', 'node'))
    : (process.env['PICREATION_NODE'] ?? 'node')
// A Node outside the app cannot read inside app.asar, where electron-builder puts the page; it is unpacked beside it.
const webRoot = () => join(import.meta.dirname, '../renderer').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')

/** Whether version `a` is older than `b`, both as numbers separated by dots. */
const older = (a: string, b: string) => {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

/** Refuses a Node the kernel cannot run on, with words for the user, before the kernel fails in some less clear way. */
async function checkNode(node: string): Promise<void> {
  const minimum = kernelPackage.engines.node.match(/\d+(\.\d+)*/)?.[0] ?? '0'
  const version = await promisify(execFile)(node, ['-p', 'process.versions.node']).then(
    ({ stdout }) => stdout.trim(),
    () => {
      throw new Error(`找不到 Node（${node}）。PiCreation 的内核需要 Node ${minimum} 或更高版本，可以用 PICREATION_NODE 指定它的路径。`)
    },
  )
  if (older(version, minimum)) {
    throw new Error(`PiCreation 的内核需要 Node ${minimum} 或更高版本，${node} 是 ${version}。可以用 PICREATION_NODE 指定另一个。`)
  }
}

const localPortFile = () => join(app.getPath('userData'), 'local-port.json')

/**
 * Whether the system has a keychain the kernel can keep its secrets with. Linux without a keyring falls back to a key
 * written in the app's own files (`basic_text`), no better than the kernel's own vault, which then stays.
 */
async function hasKeychain(): Promise<boolean> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false
  return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'
}

/** Encrypts or decrypts for the kernel with the keychain; the answer goes back to it alone, over its IPC channel. */
async function answerKeychain(child: ChildProcess, ask: Extract<KernelReport, { type: 'keychain' }>): Promise<void> {
  let answer: ShellMessage
  try {
    const data =
      ask.op === 'encrypt'
        ? (await safeStorage.encryptStringAsync(ask.data)).toString('base64')
        : (await safeStorage.decryptStringAsync(Buffer.from(ask.data, 'base64'))).result
    answer = { type: 'keychain', id: ask.id, data }
  } catch (error) {
    answer = { type: 'keychain', id: ask.id, error: error instanceof Error ? error.message : String(error) }
  }
  if (child.connected) child.send(answer)
}

/**
 * Starts the kernel on a Node of its own, never on Electron's: sharp, which the kernel decodes pictures with, crashes
 * inside Electron on Linux (electron/electron#46323), and the kernel is meant to run the same without any shell. The
 * plugin host it forks runs on the same Node. Resolves with its port once it listens: `asked`, or the next free one
 * above it when that is taken.
 */
async function startKernel(token: string, asked: number): Promise<number> {
  const node = nodeBinary()
  await checkNode(node)
  const extra = process.env['PICREATION_PLUGIN_DIRS']?.split(delimiter).filter(Boolean) ?? []
  const args = [
    ...['--host', '127.0.0.1'],
    ...['--port', String(asked)],
    // In development the dev server forwards the kernel's routes to its port, so there a taken port must fail.
    ...(devServer ? [] : ['--next-free-port']),
    ...['--data', app.getPath('userData')],
    ...['--projects', home ? join(home, 'projects') : join(app.getPath('documents'), 'PiCreation')],
    ...['--web', webRoot()],
    ...['--builtin-plugins', builtInPlugins()],
    ...['--sample-board', sampleBoard()],
    ...extra.flatMap((dir) => ['--plugins', dir]),
    // From the shell's own environment only: the page cannot set it, so a page cannot open installs to any folder.
    ...(process.env['PICREATION_ALLOW_UNLISTED_PLUGINS'] === '1' ? ['--allow-unlisted-plugins'] : []),
    // Tests read their own catalog, not the published one,
    ...(process.env['PICREATION_PLUGIN_CATALOG'] ? ['--plugin-catalog', process.env['PICREATION_PLUGIN_CATALOG']] : []),
    // and check it with their own key.
    ...(process.env['PICREATION_PLUGIN_CATALOG_KEY'] ? ['--plugin-catalog-key', process.env['PICREATION_PLUGIN_CATALOG_KEY']] : []),
    // Tests make pictures on the demo backend,
    ...(process.env['PICREATION_FAKE_BACKEND'] === '1' ? ['--fake-backend'] : []),
    // and run the agent on a scripted model.
    ...(process.env['PICREATION_FAKE_AGENT'] === '1' ? ['--fake-agent'] : []),
    ...((await hasKeychain()) ? ['--keychain'] : []),
    ...['--app-version', app.getVersion()],
  ]
  // The token goes in the environment, which only this user can read, not in the arguments, which anyone can list.
  const env = { ...process.env, PICREATION_TOKEN: token }
  // Its output joins the app's own, so the kernel's and the plugins' logs are where the app's are.
  const child = fork(kernelEntry(), args, {
    execPath: node,
    env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    // Not 'advanced': V8's structured clone format differs between Electron's V8 and the kernel's Node, and the kernel
    // could not read anything the shell sent, its shutdown and keychain answers included.
    serialization: 'json',
  })
  kernel = child
  return new Promise((resolve, reject) => {
    child.on('message', (report: KernelReport) => {
      if (report.type === 'ready') resolve(report.port)
      else if (report.type === 'failed') reject(new Error(report.message))
      else if (report.type === 'keychain') void answerKeychain(child, report)
      else applyProxy(report.proxy).catch((error: unknown) => console.error('[proxy] could not apply the proxy:', error))
    })
    child.once('exit', (code, signal) => {
      kernel = null
      const problem = `内核退出了（${code ?? signal}）`
      reject(new Error(problem))
      // Without the kernel the window can do nothing; say so rather than leave it looking alive.
      if (!quitting && window) {
        dialog.showErrorBox('PiCreation 意外停止', `${problem}，请重新打开应用。`)
        app.quit()
      }
    })
  })
}

function handleShellRequests(): void {
  const pick = async (properties: Electron.OpenDialogOptions['properties'], title: unknown, extensions?: unknown) => {
    const filters = Array.isArray(extensions) ? [{ name: String(title), extensions: extensions.map(String) }] : undefined
    const options: Electron.OpenDialogOptions = { title: String(title), properties, ...(filters ? { filters } : {}) }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return picked.canceled ? [] : picked.filePaths
  }
  const which = (kind: unknown) => (kind === 'folder' ? 'openDirectory' : 'openFile')
  ipcMain.handle(shellChannels.pickPath, async (_event, kind: unknown, title: unknown, extensions: unknown) => {
    const [path] = await pick([which(kind), 'createDirectory'], title, extensions)
    return path ?? null
  })
  ipcMain.handle(shellChannels.pickPaths, (_event, kind: unknown, title: unknown) => pick([which(kind), 'multiSelections'], title))
  ipcMain.handle(shellChannels.reveal, async (_event, path: unknown) => {
    if (typeof path !== 'string') throw new Error('expected a path')
    // A file is shown in its folder, never opened: opening would let the page run any program on the machine.
    if (!(await stat(path)).isDirectory()) return shell.showItemInFolder(path)
    const problem = await shell.openPath(path)
    if (problem) throw new Error(problem)
  })
  ipcMain.handle(shellChannels.copyImage, async (_event, png: unknown, text: unknown) => {
    if (!(png instanceof Uint8Array) || typeof text !== 'string') throw new Error('expected a PNG and a text')
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(png)], { type: 'image/png' }), 'text/plain': text })])
  })
  ipcMain.handle(shellChannels.dragOut, (event, project: unknown, asset: unknown, name: unknown) => {
    // Only a picture file of a project, by the name the kernel gives assets: the page cannot hand out any other file.
    if (typeof project !== 'string' || !isAbsolute(project) || typeof asset !== 'string' || !ASSET_ID.test(asset)) {
      throw new Error('expected a project folder and an asset id')
    }
    const source = join(project, 'assets', asset)
    // A dropped file keeps the name it is dragged with, and an asset's own name is the hash of its bytes. Copied at
    // once, not awaited: the system's drag must start while the pointer is still down.
    const folder = join(app.getPath('temp'), 'picreation-drag')
    mkdirSync(folder, { recursive: true })
    const file = join(folder, `${cleanName(String(name))}${extname(asset)}`)
    copyFileSync(source, file)
    // macOS refuses a drag without an icon; nativeImage reads PNG and JPEG, so a WebP gets a blank one.
    const picture = nativeImage.createFromPath(source)
    const icon = picture.isEmpty() ? nativeImage.createFromBitmap(Buffer.alloc(4), { width: 1, height: 1 }) : picture.resize({ width: 160 })
    event.sender.startDrag({ file, icon })
  })
  ipcMain.handle(shellChannels.updates, () => updates.state)
  ipcMain.handle(shellChannels.configureUpdates, (_event, preferences: UpdatePreferences) => updates.configure(preferences))
  ipcMain.handle(shellChannels.checkUpdates, () => updates.check())
  ipcMain.handle(shellChannels.installUpdate, () => updates.install())
  ipcMain.handle(shellChannels.previous, () => updates.previous())
  ipcMain.handle(shellChannels.rollback, () => updates.rollback())
  ipcMain.handle(shellChannels.resumeUpdates, () => updates.resume())
  ipcMain.handle(shellChannels.openSite, (_event, site: unknown) => sites.open(site))
  ipcMain.handle(shellChannels.clearSiteSession, (_event, site: unknown) => sites.clear(site))
  ipcMain.handle(shellChannels.localPort, () => local)
  // An AppImage's own file is the one path to it that lasts: it runs from a new mount at each launch.
  const access = security(admin, () => window, app.isPackaged ? ownAppImage(process.env, process.execPath) : undefined)
  // Only the app's own window may ask: a model site's window has a preload of its own and no business here.
  const fromWindow =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (event: Electron.IpcMainInvokeEvent, ...args: A) => {
      if (!window || event.sender !== window.webContents) throw new Error('only the app window may change who reaches the kernel')
      return call(...args)
    }
  ipcMain.handle(shellChannels.remote, fromWindow(access.remote))
  ipcMain.handle(shellChannels.setRemote, fromWindow(access.setRemote))
  ipcMain.handle(shellChannels.pair, fromWindow(access.pair))
  ipcMain.handle(shellChannels.createToken, fromWindow(access.createToken))
  ipcMain.handle(
    shellChannels.setLocalPort,
    fromWindow(async (wanted: unknown) => (local = { ...local, port: await saveLocalPort(localPortFile(), wanted) })),
  )
}

async function openWindow(port: number, token: string): Promise<void> {
  window = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    // Matches Starry's --sr-void, so the window never flashes white before the page paints.
    backgroundColor: '#090705',
    // macOS and Windows take the window's icon from the app's package; on Linux the window carries its own.
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, '../preload/index.cjs'),
    },
  })
  const opened = window
  opened.once('ready-to-show', () => opened.show())
  opened.on('closed', () => sites.close())
  // Closing the window quits the app on Linux and Windows, so it asks first about machines left billing, over the window.
  opened.on('close', (event) => {
    if (process.platform !== 'darwin' && kernel && !quitQuestion.answered()) event.preventDefault()
  })
  // The window only ever shows our own page: no pop-ups, no navigating away. Loading that page again is allowed, since
  // the page reloads itself when another project opens.
  // A link the page opens, such as NVIDIA's driver page, goes to the user's browser; the app never opens a web window.
  opened.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  opened.webContents.on('will-navigate', (event) => {
    if (event.url !== opened.webContents.getURL()) event.preventDefault()
  })
  try {
    if (devServer) {
      // The dev server passes the kernel's routes on with the cookies, so the page gets the kernel's cookie up front.
      await session.defaultSession.cookies.set({
        url: devServer,
        name: `picreation-${port}`,
        value: encodeURIComponent(token),
        httpOnly: true,
        sameSite: 'strict',
      })
      await opened.loadURL(devServer)
    } else {
      // The kernel trades the token in the address for its cookie and sends the page on to its own address.
      await opened.loadURL(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`)
    }
  } finally {
    // Shown even when the page fails, so the app is never left running with no window.
    if (!opened.isDestroyed()) opened.show()
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && kernel) void openWindow(port, token)
})

/** How long quitting waits for the kernel to list the machines before it quits without asking. */
const QUIT_ASK_MS = 5000

/** Asks, before the kernel stops, about each remote machine that would go on billing once the app is gone. */
const askQuit = () =>
  mayQuit({
    machines: () =>
      // A kernel that does not answer soon must not keep the app from quitting.
      callKernel<MachinesState>('rpc/machinesList', `Bearer ${token}`, [], AbortSignal.timeout(QUIT_ASK_MS)).then(
        (state) => state.machines,
        // Refused while remote machines are off, when there is none to ask about.
        (error: unknown) => {
          if ((error as { code?: string }).code === 'refused') return []
          throw error
        },
      ),
    ask: async (message) => {
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        message,
        buttons: QUIT_CHOICES.map((c) => c.label),
        defaultId: QUIT_CHOICES.length - 1,
        cancelId: QUIT_CHOICES.length - 1,
        noLink: true,
      }
      // On macOS the app goes on with its window closed, so the question may have no window to sit on.
      const parent = window && !window.isDestroyed() ? window : null
      const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
      return QUIT_CHOICES[response]?.answer ?? 'cancel'
    },
    shutdown: async (id) => void (await rpc('machineShutdown', id)),
    failed: (message) => dialog.showErrorBox('PiCreation 没有退出', message),
    log: (message) => console.error(`[quit] ${message}`),
  })

const quitQuestion = new QuitQuestion({
  ask: askQuit,
  quit: () => app.quit(),
  hasWindow: () => BrowserWindow.getAllWindows().length > 0,
  openWindow: () => {
    if (kernel) void openWindow(port, token)
  },
  log: (message) => console.error(`[quit] ${message}`),
})

// Quitting waits for the kernel, which stops after its last save, and first asks about machines left billing.
app.on('before-quit', (event) => {
  if (!kernel) return
  event.preventDefault()
  if (quitting || !quitQuestion.answered()) return
  quitting = true
  // The save can take a while; a window left open would send edits to a kernel that is stopping.
  for (const open of BrowserWindow.getAllWindows()) open.hide()
  kernel.once('exit', () => app.quit())
  // A kernel that already lost its channel is on its way out by itself.
  if (kernel.connected) kernel.send({ type: 'shutdown' } satisfies ShellMessage)
})

/**
 * Started as `<app> mcp --data <dir>`, which an agent's stdio config does on an AppImage (see `remote.ts`), the app runs
 * only the kernel's stdio proxy on its Node, with the client's stdin and stdout, and opens nothing.
 */
const proxying = app.isPackaged && process.argv.slice(1).find((arg) => !arg.startsWith('-')) === 'mcp'

if (proxying) {
  const proxy = spawn(nodeBinary(), [kernelEntry(), ...process.argv.slice(process.argv.indexOf('mcp'))], { stdio: 'inherit' })
  proxy.once('error', (error) => {
    console.error('[mcp] could not start the proxy:', error)
    app.exit(1)
  })
  proxy.once('exit', (code) => app.exit(code ?? 1))
} else {
  void app
    .whenReady()
    .then(async () => {
      // The window is all canvas; on macOS the menu stays, since the system bar holds it and Cmd+Q lives there.
      if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
      handleShellRequests()
      try {
        const asked = devServer ? Number(process.env['PICREATION_DEV_KERNEL_PORT'] ?? 0) : await readLocalPort(localPortFile())
        port = await startKernel(token, asked)
        local = { port: asked, asked, listening: port }
      } catch (error) {
        // Without a kernel and its project there is nothing to show; say why instead of running on with no window.
        dialog.showErrorBox('PiCreation 无法启动', error instanceof Error ? error.message : String(error))
        app.quit()
        return
      }
      await openWindow(port, token)
    })
    .catch((error: unknown) => console.error('[window] the app did not start:', error))
}
