import type { KeyboardEvent } from 'react'

/** Focus is in something the user types into, which keeps its keys. */
export const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/**
 * Focus is on a control whose own action Enter is, which keeps the key. Not an element that is only `role="button"`, such
 * as a focus view's card: Enter does nothing there but the canvas's binding.
 */
export const isPressable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && target.matches('button, a[href], summary')

/** Enter that submits: not the Enter that picks a candidate in a Chinese input method. */
export const isEnter = (e: KeyboardEvent): boolean => e.key === 'Enter' && !e.nativeEvent.isComposing
