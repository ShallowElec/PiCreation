/**
 * The Electron shell: starts the kernel as a child process, opens the window on the page the kernel serves, and adds
 * what only a desktop app has: native dialogs, the file manager, the window and menu, updates, and the model sites'
 * windows (`browser.ts`). The window can move to a server instead (`servers.ts`), with a narrower shell (`senders.ts`).
 */
import { execFile, fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  safeStorage,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron'
import type { KernelReport, ShellMessage } from '@picreation/kernel'
import { hearKernel } from '@picreation/kernel/faults'
import kernelPackage from '@picreation/kernel/package.json' with { type: 'json' }
import { ADMIN_CALLS, type Work } from '@picreation/kernel/shared/admin'
import type { Calls, Install } from '@picreation/kernel/shared/api'
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import type { MachinesState } from '@picreation/kernel/shared/calls/machines'
import { cleanName } from '@picreation/kernel/shared/delivery'
import { GATEWAY_CALLS } from '@picreation/kernel/shared/gateway'
import { MEDIA_ID } from '@picreation/kernel/shared/mediaId'
import { messageOf } from '@picreation/kernel/shared/reason'
import { parseArgs } from '@picreation/kernel/shared/rpc'
import { opensExternally } from '../shared/external'
import { inFull } from '../shared/failure'
import { shellChannels, type AgentTokenRequest, type LocalPort, type UpdatePreferences } from '../shared/shell'
import { siteBrowser } from './browser'
import { endKernel } from './kernelEnd'
import { kernelMemory } from './kernelMemory'
import { mayLeave, savedToReload, savePage, type LeaveDeps } from './leaveGuard'
import { LocalKernel, openFirst, rejoin } from './localKernel'
import { portFree, readLocalPort, saveLocalPort } from './localPort'
import { pasteOnGesture, takeGesture, watchGestures } from './pasteGate'
import { trackSessions } from './proxy'
import { openOutside } from './outside'
import { boundQuit } from './quitBound'
import { asksToMove, mayMove, mayQuit, QUIT_CHOICES, QuitQuestion } from './quitGuard'
import {
  agentName,
  agentTokenRequest,
  confirmAgentToken,
  confirmInvite,
  confirmJoin,
  confirmLetLoose,
  confirmRaise,
  inviteName,
  ownAppImage,
  security,
  type AdminCalls,
} from './remote'
import { AppWindow } from './appWindow'
import { saveSkill } from './agentInstall'
import { FolderInUse, startingNotice, startOrLeave, takeStarts, toldTheFirst } from './secondStart'
import { serve, type Shown } from './senders'
import { startMark, type StartMark } from './startMark'
import type { Keychain, ServerEntry } from './serverList'
import { Servers } from './servers'
import { Updates, type RollbackKernel } from './updates'
import { DeviceBackgrounds } from './deviceBackground'
import icon from '../../build/icon.png?asset'

// Tests (and anyone who wants a separate setup) move everything the app writes under one folder.
const home = process.env['PICREATION_HOME']
if (home) app.setPath('userData', join(home, 'user-data'))

const theWindow = new AppWindow<BrowserWindow>()
let kernel: ChildProcess | null = null
/** The kernels that got as far as to listen. */
const listened = new WeakSet<ChildProcess>()
/** The kernel stopped on purpose, while the window shows a server, whose exit is no failure. */
let stopping: ChildProcess | null = null
/** Whether the app got as far as its first window, after which one can be opened again. */
let started = false
const quitting = new AbortController()
let port = 0
let local: LocalPort
const token = randomBytes(32).toString('base64url')
let servers: Servers
/** This launch's mark, until its window painted; none when the app only runs the MCP proxy. */
let launch: StartMark | undefined
const deviceBackgrounds = new DeviceBackgrounds(join(app.getPath('userData'), 'canvas-backgrounds'))

/** The kernel's log, which a user can send along with a problem; every message that the app failed names it. */
const logFolder = () => join(app.getPath('userData'), 'logs')
/**
 * Says why the app cannot go on, and where its log is, before it quits. Not with `showErrorBox`, whose title and button
 * are English on Linux.
 */
const showFailure = (title: string, problem: string) =>
  dialog.showMessageBoxSync({ type: 'error', title, message: title, detail: `${problem}\n\n日志在 ${logFolder()}`, buttons: ['退出'] })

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
    const { error, code, detail } = body as { error?: string; code?: string; detail?: string }
    throw Object.assign(new Error(error ?? `PiCreation 出错（状态码 ${res.status}）`, { cause: detail }), { code })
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

/** What opens the admin channel, which the launch token does not: the secret the kernel wrote at this start. */
const adminSecret = async () => `Admin ${await readFile(join(app.getPath('userData'), 'admin.secret'), 'utf8')}`

/** Calls the admin channel. */
function admin<N extends keyof AdminCalls>(name: N, ...args: Parameters<AdminCalls[N]>): ReturnType<AdminCalls[N]> {
  return adminSecret().then((secret) => callKernel(`admin/${name}`, secret, args)) as ReturnType<AdminCalls[N]>
}

const rollbackKernel: RollbackKernel = {
  previous: () => callKernel<Install | null>('rpc/installs', `Bearer ${token}`, []),
  downgrade: (to, force) => admin('projects.downgrade', { to, force }),
}

const updates = new Updates(
  (state) => {
    const window = theWindow.window
    if (window && theWindow.shown.page === 'local') window.webContents.send(shellChannels.updateState, state)
  },
  rollbackKernel,
  () => theWindow.window,
  {
    ask: () => quitQuestion.ask(),
    stop: () => {
      hideWindows()
      return localKernel.stop()
    },
    makeWay: () => app.releaseSingleInstanceLock(),
    reopen: () => {
      app.requestSingleInstanceLock()
      void openWindow(null).catch(cannotStart)
    },
  },
)
const proxies = trackSessions(app, () => session.defaultSession)

// electron-vite's dev server, never in a packaged build, where an inherited variable must not redirect the window.
const devServer = !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
/**
 * Where the kernel, its Node, the built-in plugins and the sample board are: in an installed app its resources folder
 * (scripts/runtime.mjs puts the kernel and Node there, and on macOS scripts/ffmpeg-mac.mjs an FFmpeg); run from source,
 * the workspace beside this app, and the Node in PICREATION_NODE or on the PATH.
 */
const workspace = (...path: string[]) => join(app.getAppPath(), '..', '..', ...path)
const resources = (...path: string[]) => join(process.resourcesPath, ...path)
/** The sample board the first run offers, a project file in the app's resources. */
const SAMPLE_BOARD = 'sample-board.picreation'
const kernelEntry = () => (app.isPackaged ? resources('kernel', 'dist', 'cli.js') : workspace('packages', 'kernel', 'dist', 'cli.js'))
const builtInPlugins = () => (app.isPackaged ? resources('plugins') : workspace('plugins'))
const builtInSkills = () => (app.isPackaged ? resources('skills') : workspace('packages', 'agent', 'skills'))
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
  const version = await promisify(execFile)(node, ['-p', 'process.versions.node'], { windowsHide: true }).then(
    ({ stdout }) => stdout.trim(),
    (error: unknown) => {
      const problem = `找不到 Node（${node}）。PiCreation 需要 Node ${minimum} 或更高版本，可以用 PICREATION_NODE 指定它的路径。`
      throw new Error(problem, { cause: error })
    },
  )
  if (older(version, minimum)) {
    throw new Error(`PiCreation 需要 Node ${minimum} 或更高版本，${node} 是 ${version}。可以用 PICREATION_NODE 指定另一个。`)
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
    answer = { type: 'keychain', id: ask.id, error: messageOf(error) }
  }
  if (child.connected) child.send(answer)
}

/** Seals the device tokens of the servers in `servers.json` with the system's keychain. */
const keychain: Keychain = {
  seal: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
  open: async (sealed) => (await safeStorage.decryptStringAsync(Buffer.from(sealed, 'base64'))).result,
}

/**
 * Starts the kernel on a Node of its own, never on Electron's: sharp, which the kernel decodes pictures with, crashes
 * inside Electron on Linux (electron/electron#46323), and the kernel is meant to run the same without any shell. The
 * plugin host it forks runs on the same Node. Resolves with its port once it listens: `asked`, or the next free one
 * above it when that is taken. `over` is the pid the person said is no PiCreation's although the data folder's lock
 * names it.
 */
async function startKernel(token: string, asked: number, until: AbortSignal, over?: number): Promise<number> {
  until.throwIfAborted()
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
    // Only on macOS does the app come with one; elsewhere the kernel finds or downloads its own.
    ...(app.isPackaged && process.platform === 'darwin' ? ['--ffmpeg', resources('ffmpeg')] : []),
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
    '--desktop-app',
    ...(over === undefined ? [] : ['--take-over', String(over)]),
    ...['--app-version', app.getVersion()],
  ]
  // The token goes in the environment, which only this user can read, not in the arguments, which anyone can list.
  const env = { ...process.env, PICREATION_TOKEN: token }
  // Windows opens a console window for a console program whose parent has no console to share, which the app has not; what
  // the kernel starts shares the kernel's. `fork` hands this on to `spawn`, though its types leave it out.
  const hidden = { windowsHide: true }
  // Its output joins the app's own, so the kernel's and the plugins' logs are where the app's are.
  // The user can quit while Node or the keychain is being checked, when there is no child to send a shutdown to.
  until.throwIfAborted()
  const child = fork(kernelEntry(), args, {
    execPath: node,
    env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    // Not 'advanced': V8's structured clone format differs between Electron's V8 and the kernel's Node, and the kernel
    // could not read anything the shell sent, its shutdown and keychain answers included.
    serialization: 'json',
    ...hidden,
  })
  kernel = child
  return new Promise((resolve, reject) => {
    const hear = (report: KernelReport) => {
      if (report.type === 'failed') {
        const error = report.held ? new FolderInUse(report.message, report.held) : new Error(report.message, { cause: report.detail })
        // Never start a replacement before the failed CLI exits. Its last report can also arrive after exit.
        if (child.exitCode !== null || child.signalCode !== null) reject(error)
        else child.once('exit', () => reject(error))
        return
      }
      if (kernel !== child) return
      if (report.type === 'ready') {
        listened.add(child)
        resolve(report.port)
      } else if (report.type === 'keychain') void answerKeychain(child, report)
      else if (report.type === 'proxy')
        proxies.apply(report.proxy).catch((error: unknown) => console.error('[proxy] could not apply the proxy:', error))
    }
    const exited = (status: string) =>
      status === 'SIGKILL' ? '后台服务被强制终止（SIGKILL），请查看系统日志了解原因。' : `后台服务已退出（${status}）`
    hearKernel(child, hear, (status) => reject(new Error(exited(status))))
    child.on('error', (error: NodeJS.ErrnoException) => {
      console.error('[kernel]', error)
      // One that never began gives no `exit`; one that a message did not reach is followed by it.
      if (child.pid !== undefined) return
      if (kernel === child) kernel = null
      reject(new Error(`后台服务无法启动（${error.code}）`))
    })
    child.once('exit', (code, signal) => {
      if (kernel !== child) return
      kernel = null
      const problem = exited(String(code ?? signal))
      if (listened.has(child) && !until.aborted && child !== stopping)
        localKernel.ended(problem).catch((error: unknown) => {
          if (!quitting.signal.aborted && !updates.installing) console.error('[kernel] could not start the kernel again:', error)
        })
    })
  })
}

/** Has kernel `child` make its last save and exit; resolves once it did. */
const end = (child: ChildProcess) => endKernel(child, listened.has(child), (message) => console.error(`[kernel] ${message}`))

/** Stops the kernel after its last save, as quitting does; resolves once it exited. */
function stopKernel(): Promise<void> {
  const child = kernel
  if (!child) return Promise.resolve()
  stopping = child
  // A model site's window downloads through the kernel, which would no longer answer it.
  sites.close()
  return end(child)
}

/** Hides the windows while the kernel stops, as its last save can take a while and they would still send it edits. */
function hideWindows(): void {
  for (const open of BrowserWindow.getAllWindows()) open.hide()
}

/**
 * Says why there is no kernel, and quits: without one there is nothing to show, and a window whose page did not load
 * stays black.
 */
function cannotStart(error: unknown): void {
  // Quitting ended the kernel, or the person was told why there is none already (`askToRestart`).
  if (quitting.signal.aborted || updates.installing) return
  showFailure('PiCreation 无法启动', inFull(error))
  app.quit()
}

/** How long quitting, or a window moved to a server, waits for the kernel to say what goes on. */
const ANSWER_MS = 5000

/**
 * The kernel's remote machines. A kernel that does not answer soon fails, so it cannot keep the app from quitting;
 * one with remote machines off refuses, and has none.
 */
const listMachines = () =>
  callKernel<MachinesState>('rpc/machinesList', `Bearer ${token}`, [], AbortSignal.timeout(ANSWER_MS)).then(
    (state) => state.machines,
    (error: unknown) => {
      if ((error as { code?: string }).code === 'refused') return []
      throw error
    },
  )

/** What the kernel knows of the GPUs of Google Colab its tasks hold or left held, waited for as the machines are. */
const colabStatus = () => callKernel<ColabStatus>('rpc/colabStatus', `Bearer ${token}`, [false], AbortSignal.timeout(ANSWER_MS))

const localKernel = new LocalKernel({
  start: async (signal) => {
    // Where it listened before: the address the window and anything outside the app was given this launch.
    const before = local.listening
    await portFree(before, () => signal.aborted)
    port = await startKernel(token, before, signal)
    local = { ...local, listening: port }
    // Quitting, the window is hidden and goes with this kernel.
    if (signal.aborted) return
    const child = kernel
    if (port !== before && theWindow.window && theWindow.shown.page === 'local')
      void dialog.showMessageBox({
        type: 'warning',
        title: 'PiCreation 的端口被占用',
        message: `端口 ${before} 被其他程序占用，已改用 ${port}。`,
        detail: `窗口会重新载入，未保存的输入可能丢失。\n浏览器扩展和外部 Agent 需改用 ${port}。`,
        buttons: ['知道了'],
      })
    await rejoin(port !== before, {
      window: theWindow,
      current: () => servers.list.current,
      open: (server) => servers.open(server),
      show: (to) => {
        if (!signal.aborted && kernel === child) showWindow(to)
      },
    })
  },
  stop: stopKernel,
  available: () =>
    kernelMemory().catch((error: NodeJS.ErrnoException) => {
      console.error('[kernel] could not read available memory:', error.code)
      return undefined
    }),
  askToRestart: async (why, signal, low) => {
    const memory = low === undefined ? '' : `可用内存约 ${Math.floor(low / 2 ** 20)} MiB。请关闭占用内存较多的程序。\n`
    // A standalone question on macOS blocks the memory check until it is answered.
    const automatic = process.platform !== 'darwin' || theWindow.window
    const options: Electron.MessageBoxOptions = {
      type: 'error',
      title: 'PiCreation 意外停止',
      message:
        low === undefined
          ? '后台服务多次意外停止，可以重新打开。'
          : automatic
            ? '后台服务已停止，内存充足后会自动重连。'
            : '后台服务已停止，请释放内存后重试。',
      detail: `${why}\n${memory}上次保存后的修改可能丢失。恢复后请先检查项目和任务状态，避免重复提交。\n日志在 ${logFolder()}`,
      buttons: [low === undefined ? '重新打开' : '立即重试', '查看日志', '退出'],
      defaultId: 0,
      cancelId: 2,
      signal,
    }
    // Opening a missing window would itself wait for this restart.
    while (!signal.aborted) {
      const parent = theWindow.window
      const chosen = parent ? (await dialog.showMessageBox(parent, options)).response : await askAlone(options)
      if (signal.aborted || chosen === 0) return 'retry'
      if (chosen !== 1) return 'quit'
      await openLogs()
    }
    return 'retry'
  },
  quit: async (signal) => {
    // A server page can still have changes to save even with this machine's kernel gone.
    if (theWindow.shown.page === 'server' && !(await quitQuestion.ask())) return
    if (signal.aborted) return
    quitting.abort()
    theWindow.stay()
    app.quit()
  },
  quitting: quitting.signal,
  // A server reached over SSH is reached through this kernel's tunnel.
  onServer: () => theWindow.shown.page === 'server' && !servers.list.current?.ssh,
  // Settled within ANSWER_MS, which fails them all: a kernel that does not answer is kept running.
  reliance: async () => {
    const [tokens, remote, machines, colab, work] = await Promise.all([
      admin('tokens.list'),
      admin('remote.get'),
      listMachines(),
      colabStatus(),
      underWay(),
    ])
    return { tokens, remote: remote.enabled, machines, colab, ...work }
  },
  log: (message) => console.error(`[kernel] ${message}`),
})

/** Drags `file` out of the window from `sender`, its picture `source` as the icon. */
function startDrag(sender: Electron.WebContents, file: string, source: string): void {
  // macOS refuses a drag without an icon; nativeImage reads PNG and JPEG, so a WebP gets a blank one.
  const picture = nativeImage.createFromPath(source)
  const icon = picture.isEmpty() ? nativeImage.createFromBitmap(Buffer.alloc(4), { width: 1, height: 1 }) : picture.resize({ width: 160 })
  sender.startDrag({ file, icon })
}

/** The server the window shows, which a server's own calls act on. */
function shownServer(): ServerEntry {
  const entry = servers.list.current
  const { shown } = theWindow
  if (shown.page !== 'server' || !entry || entry.id !== shown.serverId || entry.url !== shown.origin)
    throw new Error('the window shows no server')
  return entry
}

/**
 * Moves the window to server `id`, or to 本机 with null, and opens there at the next start; false when the person stays
 * where they are, for what the page there could not save or a GPU left on.
 */
async function choose(id: string | null): Promise<boolean> {
  const isThere = () => {
    const { shown } = theWindow
    return id === null
      ? shown.page === 'local'
      : shown.page === 'server' && shown.serverId === id && shown.origin === servers.list.get(id)?.url
  }
  // The local page stays interactive while the server connects. Close admission before checking its outstanding GPUs.
  const local = kernel
  const move = id !== null && local && theWindow.shown.page === 'local' ? randomUUID() : undefined
  let opening: Promise<void> | undefined
  try {
    if (move) await admin('colabMove', move, true)
    const others = async () => id === null || (await mayMove(beforeMove))
    if (!(await (isThere() ? others() : mayLeave(beforeLeaving, '继续', others)))) return false
    await servers.choose(id)
    // A window already there stays, as 断开 is asked from 本机 after a server was not shown, and a move under way to
    // elsewhere is dropped: the window goes where it was asked to last.
    if (isThere()) theWindow.stay()
    else
      // Not awaited: the page that asked is replaced before the new one loads. What is typed until then is saved too.
      opening = openWindow(id === null ? null : servers.list.get(id)!, () => savePage(beforeLeaving)).catch((error: unknown) =>
        console.error('[window] could not move the window:', error),
      )
    return true
  } finally {
    if (move) {
      const resume = async () => {
        if (kernel === local) await admin('colabMove', move, false)
      }
      if (opening) void opening.then(resume).catch((error: unknown) => console.error('[window] could not resume Colab:', error))
      else await resume()
    }
  }
}

function handleShellRequests(): void {
  const pick = async (properties: Electron.OpenDialogOptions['properties'], title: unknown, extensions?: unknown) => {
    const filters = Array.isArray(extensions) ? [{ name: String(title), extensions: extensions.map(String) }] : undefined
    const options: Electron.OpenDialogOptions = { title: String(title), properties, ...(filters ? { filters } : {}) }
    const window = theWindow.window
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return picked.canceled ? [] : picked.filePaths
  }
  const which = (kind: unknown) => (kind === 'folder' ? 'openDirectory' : 'openFile')
  const access = security(
    admin,
    () => theWindow.window,
    // A separate setup keeps to its folder here too, or trying it out would change the person's own agents.
    { ...(home ? { home, env: {} } : { home: app.getPath('home'), env: process.env }), skillSource: builtInSkills() },
    // An AppImage's own file is the one path to it that lasts: it runs from a new mount at each launch.
    app.isPackaged ? ownAppImage(process.env, process.execPath) : undefined,
  )
  const text = (value: unknown) => {
    if (typeof value !== 'string') throw new Error('expected a text')
    return value
  }
  // Only the app's own window may call, and each channel only from the page its audience names (`senders.ts`): a
  // model site's window has a preload of its own and no business here.
  const pageOf = (event: IpcMainInvokeEvent) => theWindow.pageOf(event.sender, event.senderFrame?.origin)
  serve(ipcMain, pageOf, {
    pickPath: async (_event, kind: unknown, title: unknown, extensions: unknown) => {
      const [path] = await pick([which(kind), 'createDirectory'], title, extensions)
      return path ?? null
    },
    pickPaths: (_event, kind: unknown, title: unknown) => pick([which(kind), 'multiSelections'], title),
    reveal: async (_event, path: unknown) => {
      if (typeof path !== 'string') throw new Error('expected a path')
      // A file is shown in its folder, never opened: opening would let the page run any program on the machine.
      if (!(await stat(path)).isDirectory()) return shell.showItemInFolder(path)
      const problem = await shell.openPath(path)
      if (problem) throw new Error(problem)
    },
    saveSkill: async (_event, skill: unknown) => {
      const [folder] = await pick(['openDirectory', 'createDirectory'], '保存 Skill 到文件夹')
      return folder === undefined ? { state: 'cancelled' } : saveSkill(builtInSkills(), text(skill), folder)
    },
    copyImage: async (_event, png: unknown, text: unknown, html: unknown) => {
      // A server's page from before the HTML was passed sends none: its picture and text still go.
      if (!(png instanceof Uint8Array) || typeof text !== 'string' || !(html === undefined || typeof html === 'string')) {
        throw new Error('expected a PNG, a text and HTML')
      }
      const image = new Blob([Buffer.from(png)], { type: 'image/png' })
      await clipboard.write([
        new ClipboardItem({ 'image/png': image, 'text/plain': text, ...(html === undefined ? {} : { 'text/html': html }) }),
      ])
    },
    dragOut: (event, project: unknown, asset: unknown, name: unknown) => {
      // Only a picture file of a project, by the name the kernel gives assets: the page cannot hand out any other file.
      if (typeof project !== 'string' || !isAbsolute(project) || typeof asset !== 'string' || !MEDIA_ID.test(asset)) {
        throw new Error('expected a project folder and an asset id')
      }
      const source = join(project, 'assets', asset)
      // A dropped file keeps the name it is dragged with, and an asset's own name is the hash of its bytes. Copied at
      // once, not awaited: the system's drag must start while the pointer is still down.
      const folder = join(app.getPath('temp'), 'picreation-drag')
      mkdirSync(folder, { recursive: true })
      const file = join(folder, `${cleanName(String(name))}${extname(asset)}`)
      copyFileSync(source, file)
      startDrag(event.sender, file, source)
    },
    updates: () => updates.state,
    configureUpdates: (_event, preferences: UpdatePreferences) => updates.configure(preferences),
    checkUpdates: () => updates.check(),
    installUpdate: () => updates.install(),
    previous: () => updates.previous(),
    rollback: () => updates.rollback(),
    resumeUpdates: () => updates.resume(),
    openSite: (_event, site: unknown) => sites.open(site),
    clearSiteSession: (_event, site: unknown) => sites.clear(site),
    localPort: () => local,
    setLocalPort: async (_event, wanted: unknown) => (local = { ...local, port: await saveLocalPort(localPortFile(), wanted) }),
    deviceBackground: (_event, account: unknown) => deviceBackgrounds.load(account),
    saveDeviceBackground: (_event, account: unknown, background: unknown) => deviceBackgrounds.save(account, background),
    remote: () => access.remote(),
    setRemote: (_event, change: Parameters<typeof access.setRemote>[0]) => access.setRemote(change),
    lanShare: () => access.lanShare(),
    setLanShare: (_event, enabled: boolean) => access.setLanShare(enabled),
    pair: (_event, request: Parameters<typeof access.pair>[0]) => access.pair(request),
    createToken: (_event, request: Parameters<typeof access.createToken>[0]) => access.createToken(request),
    raiseToken: (_event, id: unknown) => access.raiseToken(text(id)),
    letLoose: (_event, request: Parameters<typeof access.letLoose>[0]) => access.letLoose(request),
    installAgent: (_event, request: Parameters<typeof access.installAgent>[0]) => access.installAgent(request),
    agentConnections: () => access.agentConnections(),
    disconnectAgent: (_event, client: Parameters<typeof access.disconnectAgent>[0]) => access.disconnectAgent(client),
    removeAgent: (_event, request: Parameters<typeof access.removeAgent>[0]) => access.removeAgent(request),
    servers: () => servers.list.view(servers.problems),
    serverStatus: (_event, id: unknown) => servers.status(text(id)),
    chooseServer: async (_event, id: unknown) => void (await choose(id === null ? null : text(id))),
    addServer: (_event, invite: unknown, trust: unknown) => servers.add(text(invite), trust === undefined ? undefined : text(trust)),
    addSshServer: (_event, invite: unknown, login: unknown) => {
      const { alias, host, port, user } = (login ?? {}) as Record<string, unknown>
      if (typeof port !== 'number') throw new Error('expected an SSH login')
      // The kernel checks each part again before ssh is given any.
      return servers.addSsh(text(invite), { alias: text(alias), host: text(host), port, user: text(user) })
    },
    serverOnMachine: (_event, machine: unknown, address: unknown) =>
      servers.list.onMachine(text(machine), address === undefined ? undefined : text(address))?.id ?? null,
    removeServer: (_event, id: unknown) => servers.remove(text(id)),
    trustServer: (_event, id: unknown, typed: unknown) => servers.trust(text(id), text(typed)),
    openExternal: (_event, url: unknown) => {
      if (new URL(text(url)).protocol !== 'https:') throw new Error('expected an https address')
      return shell.openExternal(text(url))
    },
    pickAndUpload: async (_event, target: unknown, title: unknown, extensions: unknown) => {
      const entry = shownServer()
      // A project file opens the project it brings, so only one is taken; pictures come in any number.
      const many = text(target).endsWith('/assets')
      return servers.upload(entry, text(target), await pick(many ? ['openFile', 'multiSelections'] : ['openFile'], title, extensions))
    },
    paste: (event) => {
      if (!pasteOnGesture(event.sender)) throw new Error('只在点按或按键之后粘贴')
    },
    prefetch: (_event, path: unknown, name: unknown) => servers.prefetch(shownServer(), text(path), text(name)),
    dragOutFetched: (event, path: unknown) => {
      const file = servers.fetched(text(path))
      startDrag(event.sender, file, file)
    },
    saveDownload: (event, path: unknown, again: unknown) =>
      servers.saveDownload(
        shownServer(),
        text(path),
        again === true,
        () => takeGesture(event.sender),
        async (name, folder) => {
          // The Linux dialog replaces a file of the name typed without asking unless told to; Windows' and macOS's ask.
          const options: Electron.SaveDialogOptions = {
            defaultPath: join(folder ?? app.getPath('downloads'), name),
            properties: ['showOverwriteConfirmation'],
          }
          const window = theWindow.window
          const chosen = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
          return chosen.canceled || !chosen.filePath ? null : chosen.filePath
        },
      ),
    hasSaveFolder: () => shownServer().folder !== undefined,
    backToLocal: async () => void (await choose(null)),
    signOut: async () => {
      const { id } = shownServer()
      // The window leaves first: signing out ends the page's session, which would show it signed out until it moved.
      if (await choose(null)) await servers.remove(id)
    },
    createServerToken: async (_event, asked: AgentTokenRequest) => {
      const entry = shownServer()
      // Checked as the server checks it before the user is asked, so the user never allows one the server then refuses.
      const request = agentTokenRequest(GATEWAY_CALLS['agentTokens.create'], asked)
      if (!(await confirmAgentToken(theWindow.window, request, entry.name))) return null
      return servers.agentToken(entry, request)
    },
    raiseServerToken: async (_event, asked: unknown) => {
      const entry = shownServer()
      const id = text(asked)
      const token = (await servers.agentTokens(entry)).find((t) => t.id === id)
      if (!token) throw new Error('没有这个访问令牌')
      if (!(await confirmRaise(theWindow.window, token, entry.name))) return false
      await servers.raiseToken(entry, id)
      return true
    },
    letLooseOnServer: async (event, asked: unknown) => {
      const entry = shownServer()
      const [request] = parseArgs(ADMIN_CALLS['agents.letLoose'], [asked])
      // The page's own address, which the server gave it: one open project's kernel sets it for all of the person's.
      const project = /^\/p\/([0-9a-f]{16})\//.exec(new URL(event.sender.getURL()).pathname)?.[1]
      if (!project) throw new Error('没有打开的项目')
      const name = agentName(request.agent, await servers.agentTokens(entry))
      if (!(await confirmLetLoose(theWindow.window, name, request, entry.name))) return false
      await servers.letLoose(entry, project, request)
      return true
    },
    approveJoin: async (_event, asked: unknown) => {
      const entry = shownServer()
      const id = text(asked)
      // Read from the server, as the page could name another device than the one it has let in.
      const join = (await servers.joins(entry)).find((waiting) => waiting.id === id)
      if (!join) throw new Error('这台设备已经不在等待加入')
      if (!(await confirmJoin(theWindow.window, join, entry.name, await servers.marked(entry)))) return false
      await servers.approveJoin(entry, id)
      return true
    },
    invite: async (_event, asked: unknown) => {
      const entry = shownServer()
      const name = inviteName(asked)
      return (await confirmInvite(theWindow.window, name, entry.name, { marked: await servers.marked(entry) }))
        ? servers.invite(entry, name)
        : null
    },
    reinvite: async (_event, asked: unknown) => {
      const entry = shownServer()
      const id = text(asked)
      const member = (await servers.members(entry)).find((one) => one.id === id)
      if (!member) throw new Error('没有这个成员')
      const marked = await servers.marked(entry)
      return (await confirmInvite(theWindow.window, member.name, entry.name, { marked, again: true })) ? servers.reinvite(entry, id) : null
    },
  })
}

/** Sends the window back to 本机 from server `to`, which could not be shown, keeping why for the 服务器 place. */
async function fallBack(to: ServerEntry, error: unknown): Promise<void> {
  await servers.unreachable(to, error)
  return openWindow(null)
}

/**
 * Opens the window on this machine's kernel, started again if it was stopped, or with `to` on that server, in place of
 * the one open: a server's page gets a session and a preload of its own (`servers.ts`), which a window cannot change
 * once made. A move overtaken while it waited makes nothing (`appWindow.ts`). A server that cannot be shown, or speaks
 * another protocol, sends the window back to 本机, where the 服务器 place says why. Once a server shows, this machine's
 * kernel stops unless something else relies on it (`localKernel.ts`). `last` is done right before the window goes.
 */
async function openWindow(to: ServerEntry | null, last?: () => Promise<unknown>): Promise<void> {
  // A server reached over SSH is where its tunnel opened, which may be another port than last time.
  let at = to
  const ready = async (): Promise<Shown> => {
    if (to) {
      if (to.ssh) await localKernel.run()
      at = await servers.open(to)
      await last?.()
      return { page: 'server', serverId: at.id, origin: at.url }
    }
    await localKernel.run()
    await last?.()
    return { page: 'local', origin: devServer ? new URL(devServer).origin : `http://127.0.0.1:${port}` }
  }
  let opened: BrowserWindow | null
  try {
    opened = await theWindow.move(ready, (before) => makeWindow(at, before))
  } catch (error) {
    if (!to) throw error
    return fallBack(to, error)
  }
  // Another move overtook this one.
  if (!opened) return
  await load(opened, at)
  if (to && theWindow.is(opened)) {
    void localKernel.settle().catch((error: unknown) => console.error('[kernel] could not stop the kernel:', error))
    // A tunnel that closes for good, as for a changed host key, leaves a page that no longer answers: 本机 says why.
    const shown = at ?? to
    servers.watch(shown, (error) => {
      mayLeave(beforeLeaving, '继续')
        .then((go) => (go ? fallBack(shown, error) : undefined))
        .catch((failure: unknown) => console.error('[window] could not go back to 本机:', failure))
    })
  }
}

/** How long a kernel whose connections broke has to be heard to end. */
const EXIT_MS = 1000

/** Opens the app's first window as `openWindow` does, also over a kernel that ends meanwhile (`openFirst`). */
const openFirstWindow = (to: ServerEntry | null) =>
  openFirst(
    () => openWindow(to),
    () =>
      new Promise((resolve) => {
        if (!kernel) return resolve()
        kernel.once('exit', () => resolve())
        setTimeout(resolve, EXIT_MS)
      }),
    localKernel,
  )

/** Moves the window as `openWindow` does, for what does not wait for it: a move that fails is logged. */
function showWindow(to: ServerEntry | null): void {
  openWindow(to).catch((error: unknown) => console.error('[window] could not move the window:', error))
}

/** A window for `to`, or for this machine's kernel with null, where `before` was. */
function makeWindow(to: ServerEntry | null, before: BrowserWindow | null): BrowserWindow {
  return new BrowserWindow({
    width: 1600,
    height: 1000,
    ...before?.getBounds(),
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
      preload: join(import.meta.dirname, to ? '../preload/server.cjs' : '../preload/index.cjs'),
      ...(to && { partition: servers.partition(to) }),
    },
  })
}

/** Loads the page of `to`, or of this machine's kernel with null, in `opened`, the app's window now. */
async function load(opened: BrowserWindow, to: ServerEntry | null): Promise<void> {
  opened.once('ready-to-show', () => {
    opened.show()
    launch?.done()
  })
  opened.webContents.once('did-navigate', () => paged.add(opened.webContents))
  if (to) watchGestures(opened.webContents)
  // A page that crashed leaves the window black, which must not pass for an app still starting.
  opened.webContents.on('render-process-gone', (_event, { reason }) => {
    if (reason === 'clean-exit' || !theWindow.is(opened)) return
    const options = {
      type: 'error' as const,
      title: 'PiCreation 的页面意外停止',
      message: '页面意外停止了，可以重新载入。',
      detail: `原因：${reason}\n日志在 ${logFolder()}`,
      buttons: ['重新载入', '退出'],
      defaultId: 0,
      cancelId: 1,
    }
    void dialog.showMessageBox(opened, options).then(({ response }) => {
      if (response === 1) app.quit()
      else if (!opened.isDestroyed()) opened.reload()
    })
  })
  opened.on('closed', () => {
    if (theWindow.is(opened)) sites.close()
  })
  /** On macOS, whether the page is asked before the window closes, or was and the window may. */
  let closing: 'asked' | 'yes' | undefined
  // Without its kernel this machine's page can save nothing more, and the app would go on for good, its window hidden or
  // deaf to its close button.
  const goes = () => quitting.signal.aborted || closing === 'yes' || (!to && !kernel)
  // Closing the window quits the app on Linux and Windows, so all that asks before that is asked first, over the window.
  opened.on('close', (event) => {
    if (goes()) return
    if (process.platform !== 'darwin') {
      if (!quitQuestion.answered()) event.preventDefault()
      return
    }
    event.preventDefault()
    if (closing) return
    closing = 'asked'
    void mayLeave(beforeLeaving, '关闭').then((go) => {
      closing = go ? 'yes' : undefined
      if (go && !opened.isDestroyed()) opened.close()
    })
  })
  // What the page holds is saved before each way out above. The only other one is 重新加载, as in macOS's menu, where the
  // page asks to stay while something waits, which Electron takes for a no and says nothing.
  const reload = savedToReload(beforeLeaving, () => {
    if (!opened.isDestroyed()) opened.reload()
  })
  opened.webContents.on('did-navigate', reload.gone)
  opened.webContents.on('will-prevent-unload', (event) => {
    if (goes() || reload.mayGo()) event.preventDefault()
  })
  // The window only ever shows our own page, or the server's: no pop-ups, no navigating away. Loading this machine's
  // page again is allowed, since it reloads itself when another project opens; a server's page goes to another of its
  // projects by navigating.
  // A link the page opens, such as NVIDIA's driver page or the page of an engine this machine runs, goes to the user's
  // browser; the app never opens a web window.
  opened.webContents.setWindowOpenHandler(({ url }) => {
    if (opensExternally(url, !to)) openOutside(url, opened)
    return { action: 'deny' }
  })
  opened.webContents.on('will-navigate', (event) => {
    const stays = to ? new URL(event.url).origin === to.url : event.url === opened.webContents.getURL()
    if (!stays) event.preventDefault()
  })
  try {
    if (to) {
      // The gateway turns this short-lived marker into the joined cookie before it opens the project page.
      await opened.loadURL(`${to.url}/${servers.joined(to.id) ? '?joined' : ''}`)
      // There, its certificate is the one pinned again.
      servers.problems.delete(to.id)
    } else if (devServer) {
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
  } catch (error) {
    // A page the window moved on from while it loaded is no matter.
    if (!theWindow.is(opened)) return
    if (to) return fallBack(to, error)
    theWindow.notLoaded(opened)
    throw error
  } finally {
    // Shown even when the page fails, so the app is never left running with no window.
    if (!opened.isDestroyed()) opened.show()
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && started && !quitting.signal.aborted) showWindow(servers.list.current ?? null)
})

/** Asks natively, on no window. */
const askAlone = async (question: Electron.MessageBoxOptions) => (await dialog.showMessageBox(question)).response
/** Aborted once the app is about to open its first window. */
const starting = new AbortController()
const openLogs = async () => {
  const problem = await shell.openPath(logFolder())
  if (problem) dialog.showErrorBox('无法打开日志文件夹', inFull(problem))
}
const sayStarting = startingNotice(askAlone, () => void openLogs(), starting.signal)

// Someone started the app again. One without a window, as on macOS, opens one.
app.on('second-instance', () => {
  if (updates.installing) return
  const { window } = theWindow
  if (window?.isMinimized()) window.restore()
  if (window) window.focus()
  else if (started && !quitting.signal.aborted) showWindow(servers.list.current ?? null)
  else if (!quitting.signal.aborted) void sayStarting()
})

/** Asks natively, on the window if there is one: on macOS the app goes on with it closed. Answers which button was chosen. */
async function choice(options: Electron.MessageBoxOptions): Promise<number> {
  // There a signal closes no question without a window, so one that has a signal gets the window back.
  if (options.signal && !theWindow.window && started)
    await openWindow(servers.list.current ?? null).catch((error: unknown) => console.error('[window] could not open the window:', error))
  const parent = theWindow.window
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  return response
}

/** What asks about the GPUs of Google Colab, and gives them back. */
const colabAsks = {
  colab: colabStatus,
  ask: async (question: Electron.MessageBoxOptions) => QUIT_CHOICES[await choice(question)]?.answer ?? 'cancel',
  confirm: async (question: Electron.MessageBoxOptions) => (await choice(question)) === 1,
  release: async (id: string) => void (await rpc('colabRelease', id)),
}

/** The windows' contents that show a page: until then there is nothing that could be saved, or answer. */
const paged = new WeakSet<Electron.WebContents>()

/** What has the page in the window save, and asks about what it could not. */
const beforeLeaving: LeaveDeps = {
  save: () =>
    new Promise((resolve) => {
      const page = theWindow.window?.webContents
      if (!page || page.isCrashed() || !paged.has(page)) return resolve([])
      const { port1, port2 } = new MessageChannelMain()
      port1.on('message', ({ data }) => resolve(data))
      port1.on('close', () => resolve([]))
      port1.start()
      page.postMessage(shellChannels.save, null, [port2])
    }),
  confirm: colabAsks.confirm,
  log: (message) => console.error(`[window] ${message}`),
}

/** The same as `colabAsks` before the window goes to a server, as the pages there show no GPU held from here. */
const beforeMove = {
  ...colabAsks,
  failed: (message: string) => dialog.showErrorBox('没有切换到服务器', message),
  log: (message: string) => console.error(`[window] ${message}`),
}

/** What the kernel is at, as it says itself. */
const underWay = async () => callKernel<Work>('admin/work', await adminSecret(), [], AbortSignal.timeout(ANSWER_MS))

/**
 * How long the computer is taken to be shutting down once it says so. A person may call that off, as macOS lets them, and
 * nothing tells of it.
 */
const SHUTDOWN_MS = 60_000
let shutdownAt = -Infinity

/**
 * Asks, before the kernel stops, about changes that are not saved, a film being exported, tasks cut off, then each remote machine and
 * Colab GPU that would go on billing without it. One stopped already, as a server's window needs none, has nothing to
 * ask about.
 */
const askKernel = async () =>
  !kernel ||
  mayQuit({
    ...colabAsks,
    unsaved: async () => (await underWay()).unsaved,
    answered: () => kernel !== null && listened.has(kernel),
    exporting: async () => {
      const { film } = await underWay()
      return film?.kind === 'export' ? film.cut : null
    },
    generating: async () => (Date.now() - shutdownAt < SHUTDOWN_MS ? { runs: 0, billed: false } : (await underWay()).ended),
    machines: listMachines,
    serverLoad: async (m) => {
      const entry = m.transport.kind === 'ssh' ? servers.list.onMachine(m.id, m.transport.server?.address) : undefined
      if (!entry) throw new Error('这台电脑没有以所有者身份登录这台服务器')
      const [jobs, online] = await Promise.all([rpc('machineJobs', m.id), servers.online(entry)])
      return { ...jobs, online }
    },
    shutdown: async (id) => void (await rpc('machineShutdown', id)),
    failed: (message) => dialog.showErrorBox('PiCreation 没有退出', message),
    log: (message) => console.error(`[quit] ${message}`),
  })

const quitQuestion = new QuitQuestion({
  ask: () => mayLeave(beforeLeaving, '退出', askKernel),
  quit: () => app.quit(),
  hasWindow: () => BrowserWindow.getAllWindows().length > 0,
  openWindow: () => {
    if (started) showWindow(servers.list.current ?? null)
  },
  log: (message) => console.error(`[quit] ${message}`),
})

// Quitting first has the page save, and asks about what it could not and what quitting would end or leave billing. Then
// it waits for the kernel, which stops after its last save.
app.on('before-quit', (event) => {
  if (quitting.signal.aborted) {
    if (kernel) event.preventDefault()
    return
  }
  // Without its kernel this machine's page can save nothing more, but a restart may still be waiting to fork.
  if ((kernel || theWindow.shown.page !== 'local') && !quitQuestion.answered()) return event.preventDefault()
  quitting.abort()
  theWindow.stay()
  if (!kernel) return
  event.preventDefault()
  // From now on a new start is not to come to this app's window, which is gone.
  app.releaseSingleInstanceLock()
  hideWindows()
  console.error('[quit] tells the kernel to stop')
  void end(kernel).then(() => {
    console.error('[quit] the kernel ended')
    app.quit()
    // A page hidden right after a click may never say that it may close: Chromium waits a second for it, but without end
    // while a debugger is attached, such as Playwright's.
    setTimeout(() => BrowserWindow.getAllWindows().forEach((open) => open.destroy()), 1000)
  })
})

/**
 * Started as `<app> mcp --data <dir>`, which an agent's stdio config does on an AppImage (see `remote.ts`), the app runs
 * only the kernel's stdio proxy on its Node, with the client's stdin and stdout, and opens nothing.
 */
const proxying = app.isPackaged && process.argv.slice(1).find((arg) => !arg.startsWith('-')) === 'mcp'

if (proxying) {
  const args = [kernelEntry(), ...process.argv.slice(process.argv.indexOf('mcp'))]
  const proxy = spawn(nodeBinary(), args, { stdio: 'inherit', windowsHide: true })
  proxy.once('error', (error) => {
    console.error('[mcp] could not start the proxy:', error)
    app.exit(1)
  })
  proxy.once('exit', (code) => app.exit(code ?? 1))
} else if (toldTheFirst(() => app.requestSingleInstanceLock(), app.getPath('userData'))) {
  app.exit()
} else {
  const mark = startMark(join(app.getPath('userData'), 'start-pending'))
  launch = mark
  // A launch that died before its window painted died where no handler sees it, as in a graphics driver that cannot
  // set up the GPU. Electron's fallback for a broken GPU stack is to go without it, which only works when set before
  // ready; the launch after this one tries the GPU again.
  if (mark.failed) app.disableHardwareAcceleration()
  // Quitting before the window painted is no crash, as when the kernel could not start and the user was told why.
  app.on('will-quit', () => mark.done())
  // Added only here, to come last: electron-updater installs an update in a `quit` listener of its own, which may take
  // longer than the bound.
  app.on('will-quit', () => {
    app.releaseSingleInstanceLock()
    app.once('quit', () => boundQuit(nodeBinary()))
  })
  void app
    .whenReady()
    .then(async () => {
      powerMonitor.on('shutdown', () => (shutdownAt = Date.now()))
      // The window is all canvas; on macOS the menu stays, since the system bar holds it and Cmd+Q lives there.
      if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
      // The system's own dialogs, as the security questions that must stay out of the page's reach, are drawn dark
      // like the app on Windows and macOS; Linux draws them in the GTK theme.
      nativeTheme.themeSource = 'dark'
      handleShellRequests()
      if (mark.failed) {
        void dialog.showMessageBox({
          type: 'warning',
          title: 'PiCreation 上次没有打开',
          message: '上次启动时窗口无法打开，这次已关闭硬件加速。',
          detail: `画面改用软件绘制，可能会慢一些；下次启动会再用硬件加速。\n日志在 ${logFolder()}`,
          buttons: ['知道了'],
        })
      }
      const asked = devServer ? Number(process.env['PICREATION_DEV_KERNEL_PORT'] ?? 0) : await readLocalPort(localPortFile())
      const listening = await startOrLeave(
        (over) => startKernel(token, asked, quitting.signal, over),
        askAlone,
        app.hasSingleInstanceLock(),
      )
      if (quitting.signal.aborted) return
      if (listening === null) return app.quit()
      if (!app.hasSingleInstanceLock()) takeStarts(() => app.requestSingleInstanceLock(), app.getPath('userData'))
      port = listening
      local = { port: asked, asked, listening: port }
      servers = new Servers(join(app.getPath('userData'), 'servers.json'), keychain, app.getPath('temp'), proxies.leave, {
        open: (server, local) => rpc('sshTunnel', server, local),
        close: async (alias) => void (await rpc('sshTunnelClose', alias)),
        check: async (alias) => {
          // One being started again opens the tunnel again first (`rejoin`).
          await localKernel.run()
          await rpc('sshTunnelCheck', alias)
        },
      })
      await servers.list.load()
      if (quitting.signal.aborted) return
      started = true
      starting.abort()
      const { current } = servers.list
      if (current && (await asksToMove(beforeMove))) {
        // As before any move there: asked over 本机, where 取消 stays and the page shows the GPU.
        await servers.choose(null)
        await openFirstWindow(null)
        await choose(current.id)
      } else await openFirstWindow(current ?? null)
    })
    .catch(cannotStart)
}
