/** Short messages at the bottom of the window: something was refused or failed and the user should know why. */
import { useSyncExternalStore } from 'react'

export interface Toast {
  id: number
  text: string
}

let toasts: Toast[] = []
let next = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export function toast(text: string, ms = 3600): void {
  const id = next++
  toasts = [...toasts.slice(-2), { id, text }]
  emit()
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id)
    emit()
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
