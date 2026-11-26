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
}

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

const dismiss = (id: number) => {
  toasts = toasts.filter((t) => t.id !== id)
  emit()
}

export function toast(text: string, ms = 3600, action?: ToastAction): void {
  const id = next++
  // Taken once: a second click would undo what the first brought back.
  const once = action && {
    label: action.label,
    run: () => {
      dismiss(id)
      action.run()
    },
  }
  toasts = [...toasts.slice(-2), { id, text, ...(once ? { action: once } : {}) }]
  emit()
  setTimeout(() => dismiss(id), ms)
}

export const useToasts = (): Toast[] =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => toasts,
  )
