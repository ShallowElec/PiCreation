import type { KeyboardEvent } from 'react'

/** Enter that submits: not the Enter that picks a candidate in a Chinese input method. */
export const isEnter = (e: KeyboardEvent): boolean => e.key === 'Enter' && !e.nativeEvent.isComposing
