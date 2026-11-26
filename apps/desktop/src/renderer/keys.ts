import type { KeyboardEvent } from 'react'

/** Focus is in something the user types into, which keeps its keys. */
export const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/** Enter that submits: not the Enter that picks a candidate in a Chinese input method. */
export const isEnter = (e: KeyboardEvent): boolean => e.key === 'Enter' && !e.nativeEvent.isComposing
