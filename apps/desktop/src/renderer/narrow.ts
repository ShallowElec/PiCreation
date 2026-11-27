/**
 * Whether the window is a phone's, or as small: narrower than 640 px or shorter than 500 px. shell.css lays the page out
 * for it under the same media query; these are for what only the script can decide, such as where a bar is placed.
 */
import { useSyncExternalStore } from 'react'

const NARROW = '(width < 640px), (height < 500px)'

export const isNarrow = (): boolean => matchMedia(NARROW).matches

const subscribe = (changed: () => void): (() => void) => {
  const query = matchMedia(NARROW)
  query.addEventListener('change', changed)
  return () => query.removeEventListener('change', changed)
}

/** `isNarrow`, rendering again whenever the window crosses the line. */
export const useNarrow = (): boolean => useSyncExternalStore(subscribe, isNarrow)
