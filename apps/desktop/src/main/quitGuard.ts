/**
 * Quitting while the kernel cannot write the project's file, whose last changes are then lost, while a film is being
 * exported or a task runs that a new start could not take up again, or while a remote machine would go on billing without
 * the app: one paid for by the time, in a session, with idle shutdown off, which nothing turns off once the app is gone.
 * The shell asks once about each, natively, before the kernel stops; a machine with idle shutdown on is left to its worker, which turns it off by
 * itself. Shutting down a machine opened to several people asks again first, naming who is online there and how many jobs
 * run and wait, as they lose their work with it. A GPU of Google Colab that a task holds, or that was not seen to be given
 * back, is asked about too, and so is a kernel that cannot tell of any, also before the window goes to a server, whose
 * pages show none of it, or the app starts on one.
 */
import type { Work } from '@picreation/kernel/shared/admin'
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { because, messageOf, saying, type Worded } from '@picreation/kernel/shared/reason'
import { inFull } from '../shared/failure'
import { logged, unsavedDialog } from './leaveGuard'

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

/** What a question comes before, as its buttons say it: quitting, closing the window, or a move to a server or back. */
export type Then = '退出' | '关闭' | '继续'

const COLAB_TITLE = 'Google Colab 的 GPU 仍在占用'

/**
 * The question about a GPU of Google Colab, its buttons in the order of `QUIT_CHOICES`. Enter gives the GPU back, as
 * nothing but this app's own task uses it. One still `running` is said to end: on quitting with the kernel, whatever is
 * chosen, but on a move, which the kernel outlives, only with its GPU.
 */
export const colabDialog = (then: Then, running: boolean): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: COLAB_TITLE,
  message: COLAB_TITLE,
  ...(running && { detail: then === '退出' ? '正在生成的任务会中断' : '释放后，正在生成的任务会中断' }),
  buttons: [`释放并${then}`, `仍然${then}`, '取消'],
  defaultId: 0,
  cancelId: QUIT_CHOICES.length - 1,
  noLink: true,
})

/**
 * What the window says while the GPU is given back, which can take minutes. Whoever tries to quit once more meanwhile
 * finds 仍然退出 there, which does not wait; 取消 stays, as Escape does.
 */
export const releasingDialog = (then: Then): Electron.MessageBoxOptions => ({
  type: 'info',
  title: '正在释放 GPU',
  message: `正在释放 GPU，完成后${then}`,
  buttons: ['取消', `仍然${then}`],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
})

const UNREAD_TITLE = '无法确认 Google Colab 的 GPU 是否已释放'

/** The question while it cannot be told whether a GPU of Google Colab is left, and why: its safe answer first. */
export const unreadDialog = ({ message }: Worded, then: Then): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: UNREAD_TITLE,
  message: UNREAD_TITLE,
  detail: message,
  buttons: ['取消', `仍然${then}`],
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

/** What the kernel's end cuts off for good (`Work.ended`): how many tasks, and whether a platform may charge for one. */
export type Ended = Work['ended']

/** The question before tasks under way are cut off: going on with them first, which Enter and Escape pick. */
export const generatingDialog = ({ runs, billed }: Ended): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: '正在生成',
  message: `还有 ${runs} 个任务正在生成`,
  detail: billed ? '关闭后会中断，平台可能仍会计费' : '关闭后会中断',
  buttons: ['继续生成', '关闭'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
})

/** The question before the export of `cut` is cut short: going on with it first, which Enter and Escape pick. */
export const exportDialog = (cut: string): Electron.MessageBoxOptions => ({
  type: 'warning',
  title: '正在导出',
  message: `正在导出「${cut}」，退出后会中断`,
  buttons: ['继续导出', '退出'],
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
  /** Why the project's last changes are not on disk; null when they are. */
  unsaved(): Promise<string | null>
  /** Whether the kernel has answered since it was started: one that never did holds nothing anyone typed. */
  answered(): boolean
  /** The name of the cut being exported; null while none is. */
  exporting(): Promise<string | null>
  /** The tasks that quitting cuts off for good; none as the computer itself shuts down, which no question holds up. */
  generating(): Promise<Ended>
  /** The machines, none while remote machines are off. */
  machines(): Promise<MachineInfo[]>
  colab(): Promise<ColabLeft>
  /** Asks the person with `dialog`, whose buttons are answered as `QUIT_CHOICES` are. */
  ask(dialog: Electron.MessageBoxOptions): Promise<QuitAnswer>
  /** Who uses the server on machine `m`, opened to several people. */
  serverLoad(m: MachineInfo): Promise<ServerLoad>
  /**
   * Asks with `dialog`, whose first button leaves everything as it is: whether the second was picked. Its `signal`
   * closes it, as if the first was.
   */
  confirm(dialog: Electron.MessageBoxOptions): Promise<boolean>
  /** Has machine `id` shut down once its jobs end (`machineShutdown`). */
  shutdown(id: string): Promise<void>
  /** Gives back the GPU of Google Colab's task `id`, which ends if it still runs (`colabRelease`). */
  release(id: string): Promise<void>
  /** Says why a machine could not be told to shut down, or a GPU not be given back. */
  failed(message: string): void
  log(message: string): void
}

/** What asking about the GPUs of Google Colab alone takes. */
type ColabDeps = Pick<QuitDeps, 'colab' | 'ask' | 'confirm' | 'release' | 'failed' | 'log'>

/**
 * Whether the app may quit now, having asked about changes that are not saved, an export under way, tasks
 * it cuts off and what would go on billing, and done what was chosen. A kernel that cannot say, as one being started again, is asked about nothing, but
 * one that answered before and does not in time now, as while its disk hangs, may have changes that are not saved.
 */
export async function mayQuit(deps: QuitDeps): Promise<boolean> {
  const d = logged(deps)
  d.log('asks the kernel what quitting would end')
  const unsaved = await d.unsaved().then(
    (why) => why && `项目：${why}`,
    (error: unknown) => cannotSay(d, 'whether the project is saved', isLate(error) && d.answered() ? undefined : null)(error),
  )
  if (unsaved !== null && !(await d.confirm(unsavedDialog(unsaved, '退出')))) return false
  const cut = await d.exporting().catch(cannotSay<string | null>(d, 'the export', null))
  if (cut !== null && !(await d.confirm(exportDialog(cut)))) return false
  const ended = await d.generating().catch(cannotSay<Ended>(d, 'the tasks', { runs: 0, billed: false }))
  if (ended.runs > 0 && !(await d.confirm(generatingDialog(ended)))) return false
  const staying = (await d.machines().catch(cannotSay<MachineInfo[]>(d, 'the machines', []))).filter(staysBilling)
  // Nothing is done before both are answered, as 取消 to the second is to leave everything as it was.
  const machines = staying.length ? await askMachines(d, staying) : 'quit'
  if (machines === 'cancel') return false
  // Read only now, as a task can begin while the person is asked about the machines.
  const left = await colabLeft(d)
  const colab = await askColab(d, left, '退出')
  if (colab === 'cancel') return false
  const [off, goes] = await Promise.all([
    failure('远程机器关机失败', machines === 'shutdown' ? staying.map((m) => d.shutdown(m.id)) : []),
    colab === 'shutdown' ? giveBack(d, left, '退出') : true,
  ])
  // The person wanted them off; quitting now would leave them billing with nobody told.
  if (off !== null) d.failed(off)
  return goes && off === null
}

/** Whether the window may go to a server now, having asked about the GPUs of Google Colab and done what was chosen. */
export async function mayMove(deps: ColabDeps): Promise<boolean> {
  const d = logged(deps)
  const left = await colabLeft(d)
  const answer = await askColab(d, left, '继续')
  return answer === 'shutdown' ? giveBack(d, left, '继续') : answer === 'quit'
}

/** Whether there is a GPU of Google Colab for `mayMove` to ask about, or may be. */
export async function asksToMove(d: ColabDeps): Promise<boolean> {
  const { held, pending, unread } = await colabLeft(d)
  return held.length + pending.length > 0 || unread !== undefined
}

/** Takes `nothing` for `what` a kernel does not say, as before there were questions: one would only hold the app open. */
const cannotSay =
  <T>(d: ColabDeps, what: string, nothing: T) =>
  (error: unknown) => {
    d.log(`could not read ${what}: ${messageOf(error)}`)
    return nothing
  }

/** Whether `error` says that no answer came in time (`AbortSignal.timeout`). */
const isLate = (error: unknown): boolean => error instanceof Error && error.name === 'TimeoutError'

const colabLeft = (d: ColabDeps) => d.colab().catch(cannotSay<ColabLeft>(d, 'Google Colab’s GPUs', { held: [], pending: [] }))

/** Why any of `work` failed, after `what` did; null once all of it is done. */
const failure = (what: string, work: Promise<void>[]) =>
  Promise.all(work).then(
    () => null,
    (error: unknown) => inFull(because(what, error)),
  )

/** What to do with the machines that would go on billing, asked again before servers in use are shut down. */
async function askMachines(d: QuitDeps, staying: MachineInfo[]): Promise<QuitAnswer> {
  const answer = await d.ask(quitDialog(`${staying.map((m) => m.name).join('、')} 仍开着并在计费，关闭应用后它不会自己关机`))
  if (answer !== 'shutdown') return answer
  const used = (await Promise.all(staying.map((m) => inUse(d, m)))).filter((said) => said !== null)
  return used.length && !(await d.confirm(busyDialog(`${used.join('\n')}\n关机后，他们没做完的工作会中断`))) ? 'cancel' : answer
}

/** What to do about the GPUs of Google Colab, asked only while there is one, or may be. */
async function askColab(d: ColabDeps, { held, pending, unread }: ColabLeft, then: Then): Promise<QuitAnswer> {
  const running = held.some((gpu) => !gpu.releasing)
  if (held.length + pending.length > 0) return d.ask(colabDialog(then, running))
  return unread === undefined || (await d.confirm(unreadDialog(unread, then))) ? 'quit' : 'cancel'
}

/**
 * Gives the GPUs back, saying so meanwhile: whether to go on, as they all were or as the person would not wait. When the
 * person stays instead, the kernel goes on with it, and the billing pill tells how it ends.
 */
async function giveBack(d: ColabDeps, { held, pending }: ColabLeft, then: Then): Promise<boolean> {
  const over = new AbortController()
  const released = failure(
    'GPU 释放失败',
    [...held, ...pending].map((gpu) => release(d, gpu.id)),
  ).finally(() => over.abort())
  const anyway = await d.confirm({ ...releasingDialog(then), signal: over.signal })
  if (anyway || !over.signal.aborted) return anyway
  const why = await released
  if (why !== null) d.failed(why)
  return why === null
}

/** Gives back the GPU of task `id`, asked for again when that takes longer than `fetch` waits: the kernel joins the two. */
async function release(d: ColabDeps, id: string): Promise<void> {
  for (;;)
    try {
      return await d.release(id)
    } catch (error) {
      const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined
      if (cause?.code !== 'UND_ERR_HEADERS_TIMEOUT') throw error
    }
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
    d.log(`could not read who uses ${m.name}: ${messageOf(error)}`)
    return saying(`无法读取「${m.name}」的使用情况`, error)
  }
}

export interface QuestionDeps {
  /** Asks what there is to ask and does what was chosen (`mayQuit`): whether the app may quit. */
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
        this.#d.log(`could not ask before quitting: ${messageOf(error)}`)
        this.#answer = true
        this.#d.quit()
      },
    )
    return false
  }

  /**
   * Asks the same before the app ends to restart into an update. A yes is for this once, as a rollback can still be
   * cancelled after it. False too while the question is open already: that one's answer decides.
   */
  async ask(): Promise<boolean> {
    if (this.#answer) return false
    const asking = this.#d.ask()
    this.#answer = asking
    return asking.finally(() => (this.#answer = null))
  }
}
