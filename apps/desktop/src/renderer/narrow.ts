/**
 * Two lines a narrow window crosses, which the stylesheets draw under the same media queries; these are for what only
 * the script can decide, such as where a bar is placed. Below 900 px the inspector is a sheet along the bottom
 * (canvas2d.css); below 640 px the window is a phone's, with no room for a focus view (shell.css). A short window is
 * neither: it only tightens spacing, which the stylesheets do alone.
 */
import { useSyncExternalStore } from 'react'

function watch(query: string): { is(): boolean; use(): boolean } {
  const is = () => matchMedia(query).matches
  const subscribe = (changed: () => void): (() => void) => {
    const list = matchMedia(query)
    list.addEventListener('change', changed)
    return () => list.removeEventListener('change', changed)
  }
  // Renders again whenever the window crosses the line.
  return { is, use: () => useSyncExternalStore(subscribe, is) }
}

export const { is: isNarrow, use: useNarrow } = watch('(width < 640px)')

export const { is: isSheet, use: useSheet } = watch('(width < 900px)')
