/**
 * Quitting while the kernel cannot write the project's file, whose last changes are then lost, while a film is being
 * exported or a task runs that a new start could not take up again, or while a remote machine would go on billing without
 * the app: one paid for by the time, in a session, with idle shutdown off, which nothing turns off once the app is gone.
 * The shell asks once about each, natively, before the kernel stops; a machine with idle shutdown on is left to its worker, which turns it off by
 * itself. Shutting down a machine opened to several people asks again first, naming who is online there and how many jobs
 * run and wait, as they lose their work with it. The window also asks about Google Colab before quitting or going to a
 * server, where the page shows none of it. A local plan must be cancelled and a reserved GPU given back before leaving.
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
 * While a release takes minutes, the person may stay or leave without waiting. A required cancellation or release
 * has no shortcut: leaving could otherwise start a new session out of sight.
 */
export const releasingDialog = (then: Then, required?: string): Electron.MessageBoxOptions => ({
  type: 'info',
  title: `正在${required ?? '释放 GPU'}`,
  message: `正在${required ?? '释放 GPU'}，完成后${then}`,
  buttons: required ? [then === '退出' ? '暂不退出' : '留在本机'] : ['取消', `仍然${then}`],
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

/** A local plan, GPUs held and those left held, or why that cannot be told. */
type ColabLeft = Pick<ColabStatus, 'held' | 'pending' | 'unread'>

interface ColabExit {
  release: { id: string }[]
  required?: '取消 GPU 申请' | '释放 GPU'
}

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
  /** Cancels plan `id` or gives back its GPU, ending any task still using it (`colabRelease`). */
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
  const connected: MachineInfo[] = []
  const offline: string[] = []
  for (const m of await d.machines().catch(cannotSay<MachineInfo[]>(d, 'the machines', []))) {
    if (!staysBilling(m)) continue
    if (m.state.state === 'connected') connected.push(m)
    else offline.push(m.name)
  }
  // Nothing is done before both are answered, as 取消 to the second is to leave everything as it was.
  const machines = connected.length || offline.length ? await askMachines(d, connected, offline) : 'quit'
  if (machines === 'cancel') return false
  // Read only now, as a task can begin while the person is asked about the machines.
  const colab = await askColab(d, await colabLeft(d), '退出')
  if (!colab) return false
  const [off, goes] = await Promise.all([
    failure('远程机器关机失败', machines === 'shutdown' ? connected.map((m) => d.shutdown(m.id)) : []),
    giveBack(d, colab, '退出'),
  ])
  // The person wanted them off; quitting now would leave them billing with nobody told.
  if (off !== null) d.failed(off)
  return goes && off === null
}

/** Whether the window may go to a server now, having asked about the GPUs of Google Colab and done what was chosen. */
export async function mayMove(deps: ColabDeps): Promise<boolean> {
  const d = logged(deps)
  const left = await d.colab().catch((error: unknown) => {
    // A slow kernel, unlike a stopped one, could still start a scheduled session after the window moves.
    if (!isLate(error)) return noColab(d)(error)
    d.failed('无法确认 Google Colab 是否还有申请，请稍后再试')
    return null
  })
  const colab = left && (await askColab(d, left, '继续'))
  return colab ? giveBack(d, colab, '继续') : false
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

const noColab = (d: ColabDeps) => cannotSay<ColabLeft>(d, 'Google Colab’s GPUs', { held: [], pending: [] })
const colabLeft = (d: ColabDeps) => d.colab().catch(noColab(d))

/** Why any of `work` failed, after `what` did; null once all of it is done. */
const failure = (what: string, work: Promise<void>[]) =>
  Promise.all(work).then(
    () => null,
    (error: unknown) => inFull(because(what, error)),
  )

/** What to do with the machines that would go on billing, asked again before servers in use are shut down. */
async function askMachines(d: QuitDeps, connected: MachineInfo[], offline: string[]): Promise<QuitAnswer> {
  const unknown = offline.length ? `${offline.join('、')} 未连接，可能仍在计费。请到服务商处核实；已停机可在「引擎与平台」中确认。` : ''
  if (!connected.length) {
    const title = '无法确认机器是否已停止计费'
    const quit = await d.confirm({
      type: 'warning',
      title,
      message: title,
      detail: unknown,
      buttons: ['取消', '仍然退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return quit ? 'quit' : 'cancel'
  }
  const running = `${connected.map((m) => m.name).join('、')} 仍开着并在计费，关闭应用后它不会自己关机`
  const question = quitDialog(unknown ? `${running}\n${unknown}` : running)
  if (unknown) question.buttons = ['仅关闭已连接的机器并退出', '仍然退出', '取消']
  const answer = await d.ask(question)
  if (answer !== 'shutdown') return answer
  const used = (await Promise.all(connected.map((m) => inUse(d, m)))).filter((said) => said !== null)
  return used.length && !(await d.confirm(busyDialog(`${used.join('\n')}\n关机后，他们没做完的工作会中断`))) ? 'cancel' : answer
}

/** What to release before leaving, or null to stay. Recovery of older sessions is a separate choice. */
async function askColab(d: ColabDeps, { held, pending, unread }: ColabLeft, then: Then): Promise<ColabExit | null> {
  const managed = held.filter((gpu) => gpu.waiting || gpu.reserved)
  const exit: ColabExit = { release: managed }
  if (managed.length) {
    const waiting = managed.some((gpu) => gpu.waiting)
    const title = waiting ? 'Google Colab 的 GPU 申请尚未完成' : COLAB_TITLE
    const question: Electron.MessageBoxOptions = {
      type: 'warning',
      title,
      message: title,
      ...(managed.some((gpu) => gpu.running) && { detail: '释放后，正在生成的任务会中断' }),
      buttons: [then === '退出' ? '暂不退出' : '留在本机', `${waiting ? '取消申请' : '释放'}并${then}`],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    if (!(await d.confirm(question))) return null
    exit.required = waiting ? '取消 GPU 申请' : '释放 GPU'
  }
  if (held.length > managed.length || pending.length) {
    const running = held.some((gpu) => !gpu.waiting && !gpu.reserved && !gpu.releasing)
    const answer = await d.ask(colabDialog(then, running))
    if (answer === 'cancel') return null
    if (answer === 'shutdown') exit.release = [...held, ...pending]
  } else if (unread && !(await d.confirm(unreadDialog(unread, then)))) return null
  return exit
}

/**
 * Gives the GPUs back, saying so meanwhile: whether to go on, as they all were or as the person would not wait. When the
 * person stays instead, the kernel goes on with it, and the billing pill tells how it ends.
 */
async function giveBack(d: ColabDeps, { release: gpus, required }: ColabExit, then: Then): Promise<boolean> {
  if (!gpus.length) return true
  const over = new AbortController()
  const released = failure(
    required === '取消 GPU 申请' ? '取消 GPU 申请失败' : 'GPU 释放失败',
    gpus.map((gpu) => release(d, gpu.id)),
  ).finally(() => over.abort())
  const anyway = await d.confirm({ ...releasingDialog(then, required), signal: over.signal })
  if (anyway && !required) return true
  if (!over.signal.aborted) return false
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
