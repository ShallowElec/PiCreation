/**
 * Quitting while a film is being exported, which ends with the kernel, or while a remote machine would go on billing
 * without the app: one paid for by the time, in a session, with idle shutdown off, which nothing turns off once the app
 * is gone. The shell asks once about each, natively, before the kernel stops; a machine with idle shutdown on is left to
 * its worker, which turns it off by itself. Shutting down a machine opened to several people asks again first, naming
 * who is online there and how many jobs run and wait, as they lose their work with it.
 */
import { staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'

/** The person's answer: shut the machines down and quit, quit leaving them on, or stay. */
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

export interface QuitDeps {
  /** The name of the cut being exported; null while none is. */
  exporting(): Promise<string | null>
  /** Asks with `exportDialog` whether to quit all the same. */
  interrupt(cut: string): Promise<boolean>
  /** The machines, none while remote machines are off. */
  machines(): Promise<MachineInfo[]>
  /** Asks the person `message`, with `QUIT_CHOICES`. */
  ask(message: string): Promise<QuitAnswer>
  /** Who uses the server on machine `m`, opened to several people. */
  serverLoad(m: MachineInfo): Promise<ServerLoad>
  /** Asks `message` with `busyDialog`'s buttons: whether to shut the servers down all the same. */
  confirm(message: string): Promise<boolean>
  /** Has machine `id` shut down once its jobs end (`machineShutdown`). */
  shutdown(id: string): Promise<void>
  /** Says why a machine could not be told to shut down. */
  failed(message: string): void
  log(message: string): void
}

/**
 * Whether the app may quit now, having asked about an export under way and the machines that would go on billing, and
 * done what was chosen. A kernel that cannot say quits as it would have before: the question would only hold the app open.
 */
export async function mayQuit(d: QuitDeps): Promise<boolean> {
  const unread = (what: string) => (error: unknown) => {
    d.log(`could not read ${what} before quitting: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
  const cut = await d.exporting().catch(unread('the export'))
  if (cut !== null && !(await d.interrupt(cut))) return false
  const staying = ((await d.machines().catch(unread('the machines'))) ?? []).filter(staysBilling)
  if (!staying.length) return true
  const answer = await d.ask(`${staying.map((m) => m.name).join('、')} 仍开着并在计费，关闭应用后它不会自己关机`)
  if (answer !== 'shutdown') return answer === 'quit'
  const used = (await Promise.all(staying.map((m) => inUse(d, m)))).filter((said) => said !== null)
  if (used.length && !(await d.confirm(`${used.join('\n')}\n关机后，他们没做完的工作会中断`))) return false
  try {
    await Promise.all(staying.map((m) => d.shutdown(m.id)))
    return true
  } catch (error) {
    // The person wanted the machine off; quitting now would leave it billing with nobody told.
    d.failed(`远程机器关机失败：${error instanceof Error ? error.message : String(error)}`)
    return false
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
    return `「${m.name}」：无法读取使用情况（${error instanceof Error ? error.message : String(error)}）`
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
        this.#d.log(`could not ask before quitting: ${error instanceof Error ? error.message : String(error)}`)
        this.#answer = true
        this.#d.quit()
      },
    )
    return false
  }
}
