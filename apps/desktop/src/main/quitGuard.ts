/**
 * Quitting while a remote machine would go on billing without the app: one paid for by the time, in a session, with
 * idle shutdown off, which nothing turns off once the app is gone. The shell asks once, natively, before the kernel
 * stops; a machine with idle shutdown on is left to its worker, which turns it off by itself. Shutting down a machine
 * opened to several people asks again first, naming who is online there and how many jobs run and wait, as they lose
 * their work with it. A GPU of Google Colab that a task holds, or that was not seen to be given back, is asked about too,
 * and so is a kernel that cannot tell of any.
 */
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'

/** The person's answer: shut the machines down, or give the GPU back, and quit; quit leaving them on; or stay. */
export type QuitAnswer = 'shutdown' | 'quit' | 'cancel'

/** The question's buttons, in order; the last one is what Escape and closing the dialog pick. */
export const QUIT_CHOICES: readonly { answer: QuitAnswer; label: string }[] = [
  { answer: 'shutdown', label: '关闭机器并退出' },
  { answer: 'quit', label: '仍然退出' },
  { answer: 'cancel', label: '取消' },
]

const QUIT_TITLE = '仍有机器在计费'

/**
 * The native dialog that asks `message`: the title is also its headline, as macOS and a window manager that draws no
 * title bars show none, and Escape or closing it cancels.
 */
export const quitDialog = (message: string): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: QUIT_TITLE,
  message: QUIT_TITLE,
  detail: message,
  buttons: QUIT_CHOICES.map((c) => c.label),
  defaultId: QUIT_CHOICES.length - 1,
  cancelId: QUIT_CHOICES.length - 1,
  noLink: true,
})

const COLAB_TITLE = 'Google Colab 的 GPU 仍在占用'

/**
 * The question about a GPU of Google Colab, its buttons in the order of `QUIT_CHOICES`. Enter gives the GPU back, as
 * nothing but this app's own task uses it.
 */
export const COLAB_DIALOG: Electron.MessageBoxOptions = {
  type: 'warning',
  title: COLAB_TITLE,
  message: COLAB_TITLE,
  buttons: ['释放并退出', '仍然退出', '取消'],
  defaultId: 0,
  cancelId: QUIT_CHOICES.length - 1,
  noLink: true,
}

const UNREAD_TITLE = '无法确认 Google Colab 的 GPU 是否已释放'

/** The question while it cannot be told whether a GPU of Google Colab is left, and why: its safe answer first. */
export const unreadDialog = (unread: string): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: UNREAD_TITLE,
  message: UNREAD_TITLE,
  detail: unread,
  buttons: ['取消', '仍然退出'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
})

/** The question before shutting down servers people are using: its safe answer first, which Escape picks too. */
export const busyDialog = (message: string): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: '服务器上有人在用',
  message: '服务器上有人在用',
  detail: message,
  buttons: ['取消', '关闭机器并退出'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
})

/** Who uses a server now: the people online other than the one quitting, and its jobs. */
export interface ServerLoad {
  online: string[]
  running: number
  queued: number
}

/** The tasks of Google Colab that hold a GPU, and those that left one held, or why that cannot be told. */
type ColabLeft = Pick<ColabStatus, 'held' | 'pending' | 'unread'>

export interface QuitDeps {
  /** The machines, none while remote machines are off. */
  machines(): Promise<MachineInfo[]>
  colab(): Promise<ColabLeft>
  /** Asks the person with `dialog`, whose buttons are answered as `QUIT_CHOICES` are. */
  ask(dialog: Electron.MessageBoxOptions): Promise<QuitAnswer>
  /** Who uses the server on machine `m`, opened to several people. */
  serverLoad(m: MachineInfo): Promise<ServerLoad>
  /** Asks with `dialog`, whose first button leaves everything as it is: whether the second was picked. */
  confirm(dialog: Electron.MessageBoxOptions): Promise<boolean>
  /** Has machine `id` shut down once its jobs end (`machineShutdown`). */
  shutdown(id: string): Promise<void>
  /** Gives back the GPU of Google Colab's task `id`, which ends if it still runs (`colabRelease`). */
  release(id: string): Promise<void>
  /** Says why a machine could not be told to shut down, or a GPU not be given back. */
  failed(message: string): void
  log(message: string): void
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Whether the app may quit now, having asked about what would go on billing and done what was chosen. */
export async function mayQuit(d: QuitDeps): Promise<boolean> {
  // A kernel that cannot say quits as it would have before: the question would only hold the app open.
  const cannotSay =
    <T>(what: string, nothing: T) =>
    (error: unknown) => {
      d.log(`could not read ${what} before quitting: ${reason(error)}`)
      return nothing
    }
  const [billed, left] = await Promise.all([
    d.machines().catch(cannotSay<MachineInfo[]>('the machines', [])),
    d.colab().catch(cannotSay<ColabLeft>('Google Colab’s GPUs', { held: [], pending: [] })),
  ])
  const staying = billed.filter(staysBilling)
  // Nothing is done before both are answered, as 取消 to the second is to leave everything as it was.
  const machines = staying.length ? await askMachines(d, staying) : 'quit'
  if (machines === 'cancel') return false
  const colab = await askColab(d, left)
  if (colab === 'cancel') return false
  const failures = await Promise.all([
    failure('远程机器关机失败', machines === 'shutdown' ? staying.map((m) => d.shutdown(m.id)) : []),
    failure('GPU 释放失败', colab === 'shutdown' ? [...left.held, ...left.pending].map((gpu) => d.release(gpu.id)) : []),
  ])
  const said = failures.filter((why) => why !== null)
  // The person wanted them off; quitting now would leave them billing with nobody told.
  if (said.length) d.failed(said.join('\n'))
  return !said.length
}

/** Why any of `work` failed, after `what` did; null once all of it is done. */
const failure = (what: string, work: Promise<void>[]) =>
  Promise.all(work).then(
    () => null,
    (error: unknown) => `${what}：${reason(error)}`,
  )

/** What to do with the machines that would go on billing, asked again before servers in use are shut down. */
async function askMachines(d: QuitDeps, staying: MachineInfo[]): Promise<QuitAnswer> {
  const answer = await d.ask(quitDialog(`${staying.map((m) => m.name).join('、')} 仍开着并在计费，关闭应用后它不会自己关机`))
  if (answer !== 'shutdown') return answer
  const used = (await Promise.all(staying.map((m) => inUse(d, m)))).filter((said) => said !== null)
  return used.length && !(await d.confirm(busyDialog(`${used.join('\n')}\n关机后，他们没做完的工作会中断`))) ? 'cancel' : answer
}

/** What to do about the GPUs of Google Colab, asked only while there is one, or may be. */
async function askColab(d: QuitDeps, { held, pending, unread }: ColabLeft): Promise<QuitAnswer> {
  if (held.length + pending.length > 0) return d.ask(COLAB_DIALOG)
  return unread === undefined || (await d.confirm(unreadDialog(unread))) ? 'quit' : 'cancel'
}

/** Who uses machine `m` now in words, if it is a server; null when nobody is online and no job runs or waits there. */
async function inUse(d: QuitDeps, m: MachineInfo): Promise<string | null> {
  if (m.transport.kind !== 'ssh' || !m.transport.server) return null
  try {
    const { online, running, queued } = await d.serverLoad(m)
    const said = [
      online.length ? `${online.join('、')} 在线` : '',
      running ? `${running} 个任务在运行` : '',
      queued ? `${queued} 个任务在排队` : '',
    ].filter(Boolean)
    return said.length ? `「${m.name}」上 ${said.join('，')}` : null
  } catch (error) {
    // Not knowing is no reason to shut it down unasked.
    return `「${m.name}」：无法读取使用情况（${reason(error)}）`
  }
}

export interface QuestionDeps {
  /** Asks about what would go on billing and does what was chosen (`mayQuit`): whether the app may quit. */
  ask(): Promise<boolean>
  /** Quits the app again, now that it may. */
  quit(): void
  /** Whether the app's window is open. */
  hasWindow(): boolean
  openWindow(): void
  log(message: string): void
}

/**
 * The question asked once before the app quits. Closing the window, which quits the app on Linux and Windows, asks it
 * too, while the window is still there to come back to; staying never leaves the app running with no window, as the
 * machine would then go on billing with nothing on screen to show it or shut it down.
 */
export class QuitQuestion {
  readonly #d: QuestionDeps
  /** The question being asked, or true once it was answered yes. */
  #answer: Promise<boolean> | true | null = null

  constructor(deps: QuestionDeps) {
    this.#d = deps
  }

  /** Whether the app may quit now; if not, the question is asked, only once while it is open, and a yes quits again. */
  answered(): boolean {
    if (this.#answer === true) return true
    if (this.#answer) return false
    const asking = this.#d.ask()
    this.#answer = asking
    asking.then(
      (quit) => {
        this.#answer = quit ? true : null
        if (quit) this.#d.quit()
        else if (!this.#d.hasWindow()) this.#d.openWindow()
      },
      // The question could not be shown: quitting goes on as it did before there was one.
      (error: unknown) => {
        this.#d.log(`could not ask before quitting: ${reason(error)}`)
        this.#answer = true
        this.#d.quit()
      },
    )
    return false
  }
}
