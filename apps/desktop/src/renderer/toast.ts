/**
 * Short messages at the bottom of the window: something was refused or failed and the user should know why, or was
 * done and can be taken back with the toast's one action.
 */
import { useSyncExternalStore } from 'react'

export interface ToastAction {
  label: string
  run(): void
  /** Runs once the toast goes without its action taken, its time up or closed: what the action would have kept from happening. */
  lapse?(): void
}

export interface Toast {
  id: number
  text: string
  action?: ToastAction
  /** What went wrong in the words it came in, such as a system error, behind 「详情」. */
  detail?: string
  /** Stays until closed: opened to read its detail, or not to be missed. */
  kept?: boolean
  /** Shown long enough that waiting for it to go is a chore: it can be closed. */
  closable?: boolean
}

/** How many toasts show at once, as far as the ones that must not be missed allow. */
const MOST = 3
/** From how long a toast shows on, it has a close button. */
const CLOSABLE_MS = 8000

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/** What each toast's action holds back, done once the toast goes without it (`ToastAction.lapse`). */
const lapses = new Map<number, () => void>()

/** Each toast's time left: counting down from `since`, or stopped while the pointer is on it. */
const clocks = new Map<number, { left: number; since: number; timer?: ReturnType<typeof setTimeout>; held: boolean }>()

const stop = (id: number) => {
  const clock = clocks.get(id)
  if (clock?.timer === undefined) return
  clearTimeout(clock.timer)
  clock.left -= Date.now() - clock.since
  delete clock.timer
}

const start = (id: number) => {
  const clock = clocks.get(id)
  if (!clock || clock.held || clock.timer !== undefined) return
  clock.since = Date.now()
  clock.timer = setTimeout(() => {
    clocks.delete(id)
    if (!toasts.find((t) => t.id === id)?.kept) dismiss(id)
  }, clock.left)
}

export const dismiss = (id: number) => {
  stop(id)
  clocks.delete(id)
  toasts = toasts.filter((t) => t.id !== id)
  emit()
  const lapse = lapses.get(id)
  lapses.delete(id)
  lapse?.()
}

/** Keeps toast `id` until it is closed, as its detail is being read or it must not be missed. */
export const keep = (id: number) => {
  toasts = toasts.map((t) => (t.id === id ? { ...t, kept: true } : t))
  emit()
}

/** Stops toast `id`'s time while `held`, as the pointer rests on it to read it or to reach its action, and starts it again after. */
export function hold(id: number, held: boolean): void {
  const clock = clocks.get(id)
  if (!clock) return
  clock.held = held
  if (held) stop(id)
  else start(id)
}

/**
 * Room for one more among `shown`: the oldest go that nothing is lost with. One being read (kept), or one with an action
 * such as 撤销, stays however many come after it, as the next message would otherwise take away the one way back.
 */
function roomIn(shown: Toast[]): Toast[] {
  const left = [...shown]
  while (left.length >= MOST) {
    const plain = left.findIndex((t) => !t.kept && !t.action)
    if (plain < 0) break
    const [gone] = left.splice(plain, 1)
    if (gone) {
      stop(gone.id)
      clocks.delete(gone.id)
    }
  }
  return left
}

/**
 * Shows `text` for `ms`, with `action` and `detail` if given. The same text again replaces the toast already showing it,
 * which shows for `ms` again from then, rather than standing twice in the stack. Not when either has an action: each
 * action is bound to what its own message did, such as two projects of one name deleted, so each keeps its toast.
 * Returns the toast's id, for one that must stay until closed (`keep`).
 */
export function toast(text: string, ms = 3600, action?: ToastAction, detail?: string): number {
  const same = action ? undefined : toasts.find((t) => t.text === text && !t.action)
  const id = same?.id ?? next++
  // Taken once: a second click would undo what the first brought back.
  const once = action && {
    label: action.label,
    run: () => {
      lapses.delete(id)
      dismiss(id)
      action.run()
    },
  }
  if (action?.lapse) lapses.set(id, action.lapse)
  const shown: Toast = {
    id,
    text,
    ...(once ? { action: once } : {}),
    ...(detail ? { detail } : {}),
    ...(same?.kept ? { kept: true } : {}),
    ...(ms >= CLOSABLE_MS ? { closable: true } : {}),
  }
  toasts = [...roomIn(toasts.filter((t) => t.id !== id)), shown]
  stop(id)
  clocks.set(id, { left: ms, since: Date.now(), held: clocks.get(id)?.held ?? false })
  start(id)
  emit()
  return id
}

export const useToasts = (): Toast[] =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => toasts,
  )
