/**
 * Quitting while a remote machine would go on billing without the app: one paid for by the time, in a session, with
 * idle shutdown off, which nothing turns off once the app is gone. The shell asks once, natively, before the kernel
 * stops; a machine with idle shutdown on is left to its worker, which turns it off by itself.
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

export interface QuitDeps {
  /** The machines, none while remote machines are off. */
  machines(): Promise<MachineInfo[]>
  /** Asks the person `message`, with `QUIT_CHOICES`. */
  ask(message: string): Promise<QuitAnswer>
  /** Has machine `id` shut down once its jobs end (`machineShutdown`). */
  shutdown(id: string): Promise<void>
  /** Says why a machine could not be told to shut down. */
  failed(message: string): void
  log(message: string): void
}

/** Whether the app may quit now, having asked about the machines that would go on billing and done what was chosen. */
export async function mayQuit(d: QuitDeps): Promise<boolean> {
  const staying = await d.machines().then(
    (machines) => machines.filter(staysBilling),
    // A kernel that cannot say quits as it would have before: the question would only hold the app open.
    (error: unknown) => {
      d.log(`could not read the machines before quitting: ${error instanceof Error ? error.message : String(error)}`)
      return []
    },
  )
  if (!staying.length) return true
  const answer = await d.ask(`${staying.map((m) => m.name).join('、')} 仍开着并在计费，关闭应用后它不会自己关机`)
  if (answer !== 'shutdown') return answer === 'quit'
  try {
    await Promise.all(staying.map((m) => d.shutdown(m.id)))
    return true
  } catch (error) {
    // The person wanted the machine off; quitting now would leave it billing with nobody told.
    d.failed(`没能让远程机器关机：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export interface QuestionDeps {
  /** Asks about the machines and does what was chosen (`mayQuit`): whether the app may quit. */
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
        this.#d.log(`could not ask about the remote machines: ${error instanceof Error ? error.message : String(error)}`)
        this.#answer = true
        this.#d.quit()
      },
    )
    return false
  }
}
