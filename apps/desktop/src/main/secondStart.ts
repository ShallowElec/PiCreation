/**
 * A start of the app while its data folder is in use, or seems to be. One of an app that runs has that one bring its
 * window to the front. Otherwise the kernel's lock on the folder decides (`packages/kernel/src/lock.ts`): where the
 * process it names is certainly a PiCreation there is nothing to do but wait for one that is closing, or leave, and where
 * that cannot be told, as after a crash of a version before the lock could, or with a home that a network shares, the
 * person knows better.
 */
import { existsSync, readlinkSync, rmSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { FolderHeld } from '@picreation/kernel'

/** Chromium's own mark in the data folder off Windows, a link to `<computer>-<pid>`. */
const MARK = 'SingletonLock'
/** The computer that mark names; null when there is none. */
function markedComputer(userData: string): string | null {
  try {
    const mark = readlinkSync(join(userData, MARK))
    return mark.slice(0, mark.lastIndexOf('-'))
  } catch {
    return null
  }
}

/**
 * Whether another start of the app on `userData` runs, which `request` (Electron's `requestSingleInstanceLock`) told to
 * come to the front. Chromium also refuses with nobody told: off Windows when its mark names another computer, one
 * sharing the home over a network or this one before it was renamed, or the first ended just now; on Windows when it
 * could not make the `lockfile` that the first holds open. The kernel's lock then says who has the folder, if anyone.
 */
export function toldTheFirst(request: () => boolean, userData: string, platform = process.platform): boolean {
  if (request()) return false
  return platform === 'win32' ? existsSync(join(userData, 'lockfile')) : markedComputer(userData) === hostname()
}

/**
 * Has later starts on `userData` come to this app, which went on although Chromium refused it, now that its kernel holds
 * the folder: a mark naming another computer is left behind, and nothing else ever removes it.
 */
export function takeStarts(request: () => boolean, userData: string): void {
  const marked = markedComputer(userData)
  if (marked !== null && marked !== hostname()) rmSync(join(userData, MARK), { force: true })
  request()
}

/** Asks with a message box, which closes by itself at its `signal`; answers with the button chosen. */
type Ask = (question: Electron.MessageBoxOptions) => Promise<number>

/**
 * macOS shows a message that belongs to no window with everything else stopped until it is answered, and does not close
 * it at a signal, so there is none there while the app starts; its icon says that it does.
 */
const canSay = process.platform !== 'darwin'

/**
 * Answers someone who starts the app again while this one has no window to bring to the front yet, as it may hang at its
 * start: one message at a time, until `started`.
 */
export function startingNotice(ask: Ask, openLogs: () => void, started: AbortSignal): () => Promise<void> {
  let open = false
  return async () => {
    if (open || started.aborted || !canSay) return
    open = true
    const title = 'PiCreation 正在启动'
    const buttons = ['知道了', '打开日志文件夹']
    const answer = await ask({ type: 'info', title, message: title, buttons, defaultId: 0, cancelId: 0, noLink: true, signal: started })
    open = false
    if (answer === 1) openLogs()
  }
}

/** The kernel did not start, as another has the data folder. */
export class FolderInUse extends Error {
  readonly held: FolderHeld

  constructor(message: string, held: FolderHeld) {
    super(message)
    this.held = held
  }
}

const LEAVE = '退出'
const START = '仍要启动'

function heldDialog({ sure, host }: FolderHeld): Electron.MessageBoxOptions {
  const title = sure ? 'PiCreation 已在运行' : host ? `「${host}」可能正在运行 PiCreation` : 'PiCreation 可能已在运行'
  const detail = sure
    ? '请使用已打开的窗口。如果刚刚退出，请稍后再启动。'
    : host
      ? `两台电脑共用这个数据文件夹，同时运行会损坏数据。确认「${host}」上的 PiCreation 已退出后，再选择「${START}」。`
      : `同时运行两个会损坏数据。如果上次没有正常退出，确认没有别的 PiCreation 窗口后，再选择「${START}」。`
  const buttons = sure ? [LEAVE] : [LEAVE, START]
  return { type: sure ? 'info' : 'warning', title, message: title, detail, buttons, defaultId: 0, cancelId: 0, noLink: true }
}

const closingDialog = (signal: AbortSignal): Electron.MessageBoxOptions => {
  const title = '正在关闭上次打开的 PiCreation'
  return { type: 'info', title, message: `${title}，稍后自动打开`, buttons: [LEAVE], defaultId: 0, cancelId: 0, noLink: true, signal }
}

/** The longest a kernel takes to stop (`packages/kernel/src/stopping.ts`). */
const CLOSING_MS = 40_000
const AGAIN_MS = 1000
/** Most have closed by then, so no message flashes by. */
const SAY_AFTER_MS = 2000

/**
 * Starts the kernel (`start`), asking while its data folder may be in use; null when the person leaves. `start` is given
 * the pid they said is no PiCreation's. With `alone`, no other app takes the starts on this folder, which one gives up as
 * it quits, so a kernel that has the folder is about to stop, and is waited for.
 */
export async function startOrLeave<T>(start: (over?: number) => Promise<T>, ask: Ask, alone: boolean): Promise<T | null> {
  const until = Date.now() + (alone ? CLOSING_MS : 0)
  const waited = new AbortController()
  const left = Promise.withResolvers<null>()
  const say = () =>
    ask(closingDialog(waited.signal)).then(() => {
      // Closed by the signal, it says nothing of the person.
      if (!waited.signal.aborted) left.resolve(null)
    }, left.reject)
  let saying: NodeJS.Timeout | undefined
  const stopWaiting = () => {
    clearTimeout(saying)
    waited.abort()
  }
  let over: number | undefined
  try {
    for (;;) {
      try {
        return await Promise.race([start(over), left.promise])
      } catch (error) {
        if (!(error instanceof FolderInUse)) throw error
        const { held } = error
        if (held.sure && Date.now() < until) {
          if (canSay) saying ??= setTimeout(() => void say(), SAY_AFTER_MS)
          const waiting = new Promise<undefined>((resolve) => setTimeout(resolve, AGAIN_MS))
          if ((await Promise.race([waiting, left.promise])) === null) return null
          continue
        }
        stopWaiting()
        if ((await ask(heldDialog(held))) !== 1) return null
        over = held.pid
      }
    }
  } finally {
    stopWaiting()
  }
}
