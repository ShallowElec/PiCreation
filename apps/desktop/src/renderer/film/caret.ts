import { stretches } from '@picreation/core'
import { flushSync } from 'react-dom'

/**
 * Has the page show what others wrote, which `update` tells it of, with the caret of the field one types in at the words
 * it was at: a field given another text puts its caret at the end.
 */
export function keepCaret(update: () => void): void {
  const field = document.activeElement as HTMLTextAreaElement | null
  const [from, to] = [field?.selectionStart, field?.selectionEnd]
  if (!field || typeof from !== 'number' || typeof to !== 'number') return update()
  const { value, selectionDirection } = field
  flushSync(update)
  if (field.value === value) return
  const changes = stretches(value, field.value)
  /** Where the words at `at` are now; where they were replaced, the end of what took their place at the most. */
  const moved = (at: number) =>
    changes.reduce((now, { start, end, text }) => {
      if (at <= start) return now
      return now + (at < end ? Math.min(start + text.length - at, 0) : start + text.length - end)
    }, at)
  field.setSelectionRange(moved(from), moved(to), selectionDirection)
}
