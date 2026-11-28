/**
 * Short messages at the bottom of the window: something was refused or failed and the user should know why, or was
 * done and can be taken back with the toast's one action.
 */
import { useSyncExternalStore } from 'react'

export interface ToastAction {
  label: string
  run(): void
}

export interface Toast {
  id: number
  text: string
  action?: ToastAction
  /** What went wrong in the words it came in, such as a system error, behind 「详情」. */
  detail?: string
  /** Opened to read its detail: it stays until closed. */
  kept?: boolean
}

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export const dismiss = (id: number) => {
  toasts = toasts.filter((t) => t.id !== id)
  emit()
}

/** Keeps toast `id` until it is closed, as its detail is being read. */
export const keep = (id: number) => {
  toasts = toasts.map((t) => (t.id === id ? { ...t, kept: true } : t))
  emit()
}

export function toast(text: string, ms = 3600, action?: ToastAction, detail?: string): void {
  const id = next++
  // Taken once: a second click would undo what the first brought back.
  const once = action && {
    label: action.label,
    run: () => {
      dismiss(id)
      action.run()
    },
  }
  toasts = [...toasts.slice(-2), { id, text, ...(once ? { action: once } : {}), ...(detail ? { detail } : {}) }]
  emit()
  setTimeout(() => {
    if (!toasts.find((t) => t.id === id)?.kept) dismiss(id)
  }, ms)
}

export const useToasts = (): Toast[] =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => toasts,
  )
