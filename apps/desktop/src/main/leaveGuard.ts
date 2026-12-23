/**
 * What the page in the app's window has not saved, before the page goes: as the app quits, or its window closes or goes
 * to a server or back. The page saves it then (`Shell.onLeave`), and the person is asked only about what could not be.
 */
import type { Then } from './quitGuard'

/** How long the page may take to save. One that says nothing by then, such as a page that hangs, has nothing to say. */
export const SAVE_MS = 5000

const TITLE = '还有未保存的改动'

/** The question before `left` is given up: staying first, which Enter and Escape pick. */
export const unsavedDialog = (left: string, then: Then) =>
  ({
    type: 'warning',
    title: TITLE,
    message: TITLE,
    ...(left && { detail: left }),
    buttons: ['取消', `仍然${then}`],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }) satisfies Electron.MessageBoxOptions

export interface LeaveDeps {
  /** Has the page save what it holds: resolves with what it could not, each with why. */
  save(): Promise<unknown>
  /** Asks with `dialog`, whose first button leaves everything as it is: whether the second was picked. */
  confirm(dialog: Electron.MessageBoxOptions): Promise<boolean>
  log(message: string): void
}

/** What a page said it could not save, a line for each. A server's page is not the app's own: it gets a few short ones. */
const lines = (said: unknown): string =>
  (Array.isArray(said) ? said : [])
    .filter((line) => typeof line === 'string')
    .slice(0, 5)
    .map((line) => line.slice(0, 200))
    .join('\n')

/** Has the page save what it holds; resolves with what it could not, empty when that is nothing. */
export async function savePage(d: LeaveDeps): Promise<string> {
  let late: ReturnType<typeof setTimeout> | undefined
  const silent = new Promise<string>((resolve) => {
    late = setTimeout(() => {
      d.log(`the page did not say within ${SAVE_MS} ms what it could not save`)
      resolve('')
    }, SAVE_MS)
  })
  try {
    return await Promise.race([d.save().then(lines), silent])
  } finally {
    clearTimeout(late)
  }
}

/**
 * Whether the page may go: it saved everything, or the person gives up the rest, which it does not try again then.
 * `others` asks what else there is to ask first, which can take minutes, so what came in meanwhile is saved after it.
 */
export async function mayLeave(d: LeaveDeps, then: Then, others?: () => Promise<boolean>): Promise<boolean> {
  const left = await savePage(d)
  if (left && !(await d.confirm(unsavedDialog(left, then)))) return false
  if (!others) return true
  if (!(await others())) return false
  const since = left ? '' : await savePage(d)
  return !since || d.confirm(unsavedDialog(since, then))
}
