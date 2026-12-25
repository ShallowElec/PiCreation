/**
 * What the page in the app's window has not saved, before the page goes: as the app quits, its window closes or goes to
 * a server or back, or it is loaded anew. The page saves it then (`Shell.onLeave`), and the person is asked only about what could not be.
 */
import { messageOf } from '@picreation/kernel/shared/reason'
import { withoutPaths } from '@picreation/kernel/withoutPaths'
import type { QuitDeps, Then } from './quitGuard'

/** How long the page may take to save. Of one that says nothing by then, such as a page that hangs, nobody knows. */
export const SAVE_MS = 5000

/** The question before `left`, undefined where nobody knows, is given up: staying first, which Enter and Escape pick. */
export function unsavedDialog(left: string | undefined, then: Then) {
  const title = left === undefined ? '有修改可能没有保存' : '还有未保存的改动'
  return {
    type: 'warning',
    title,
    message: title,
    ...(left && { detail: left }),
    buttons: ['取消', `仍然${then}`],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  } satisfies Electron.MessageBoxOptions
}

export interface LeaveDeps {
  /** Has the page save what it holds: resolves with what it could not, each with why, or with `failed`, why it did not get to it. */
  save(): Promise<unknown>
  /** Asks with `dialog`, whose first button leaves everything as it is: whether the second was picked. */
  confirm(dialog: Electron.MessageBoxOptions): Promise<boolean>
  log(message: string): void
}

/**
 * `d` whose log tells each question as it is asked, and its answer: an app that stays open behind one, which may be out
 * of sight, shows nowhere else why.
 */
export function logged<D extends Pick<LeaveDeps, 'confirm' | 'log'> & Partial<Pick<QuitDeps, 'ask'>>>(d: D): D {
  const { ask } = d
  const tells = async <A extends boolean | string>(dialog: Electron.MessageBoxOptions, asks: () => Promise<A>): Promise<A> => {
    const said = [...new Set([dialog.title, dialog.message, dialog.detail])].filter(Boolean).join(': ')
    d.log(`asks ${withoutPaths(said, []).replaceAll('\n', ' ')}`)
    const answer = await asks()
    const picked = typeof answer === 'boolean' ? `「${dialog.buttons![Number(answer)]}」` : answer
    // Closed as what it waited for is over, nobody picked anything.
    d.log(dialog.signal?.aborted ? 'the question closed by itself' : `answered ${picked}`)
    return answer
  }
  return {
    ...d,
    confirm: (dialog) => tells(dialog, () => d.confirm(dialog)),
    ...(ask && { ask: (dialog: Electron.MessageBoxOptions) => tells(dialog, () => ask(dialog)) }),
  }
}

/** What a page said it could not save, a line for each. A server's page is not the app's own: it gets a few short ones. */
const lines = (said: unknown): string | undefined =>
  Array.isArray(said)
    ? said
        .filter((line) => typeof line === 'string')
        .slice(0, 5)
        .map((line) => line.slice(0, 200))
        .join('\n')
    : undefined

/** What the page `said` once it was to save, for the log: how much is left, or why it did not get to it. */
const answer = (said: unknown): string => {
  if (Array.isArray(said)) return `the page saved what it could, with ${said.length} left`
  const { failed } = Object(said) as { failed?: unknown }
  return `the page failed to save: ${withoutPaths(String(failed).slice(0, 200), []).replaceAll('\n', ' ')}`
}

/**
 * Has the page save what it holds; resolves with what it could not, empty when that is nothing, undefined when it does
 * not say. Each step is logged, as a quit that never ends tells nowhere else what it waits for.
 */
export async function savePage(d: LeaveDeps): Promise<string | undefined> {
  let late: ReturnType<typeof setTimeout> | undefined
  const silent = new Promise<undefined>((resolve) => {
    late = setTimeout(() => {
      d.log(`the page did not say within ${SAVE_MS} ms what it could not save`)
      resolve(undefined)
    }, SAVE_MS)
  })
  d.log('asks the page to save')
  const saved = d.save().then((said) => {
    d.log(answer(said))
    return lines(said)
  })
  try {
    return await Promise.race([saved, silent])
  } finally {
    clearTimeout(late)
  }
}

/**
 * Whether the page may go: it saved everything, or the person gives up the rest, which it does not try again then.
 * `others` asks what else there is to ask first, which can take minutes, so what came in meanwhile is saved after it.
 */
export async function mayLeave(deps: LeaveDeps, then: Then, others?: () => Promise<boolean>): Promise<boolean> {
  const d = logged(deps)
  const left = await savePage(d)
  if (left !== '' && !(await d.confirm(unsavedDialog(left, then)))) return false
  if (!others) return true
  if (!(await others())) return false
  const since = left === '' ? await savePage(d) : ''
  return since === '' || d.confirm(unsavedDialog(since, then))
}

/**
 * Has a page that is loaded anew, as from macOS's menu, saved first. `mayGo` answers its asking to stay, which it does
 * while anything waits, if only for the answer to a save, and cannot wait for: it stays, and is loaded anew by `load` once
 * it saved or the person gave up the rest. `gone` says that it went.
 */
export function savedToReload(d: LeaveDeps, load: () => void) {
  let going: 'saving' | 'yes' | undefined
  return {
    mayGo(): boolean {
      if (going) return going === 'yes'
      going = 'saving'
      mayLeave(d, '继续').then(
        (go) => {
          going = go ? 'yes' : undefined
          if (go) load()
        },
        (error: unknown) => {
          going = undefined
          d.log(`could not have the page save before it is loaded anew: ${withoutPaths(messageOf(error), [])}`)
        },
      )
      return false
    },
    gone(): void {
      going = undefined
    },
  }
}
