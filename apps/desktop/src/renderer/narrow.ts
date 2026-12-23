/**
 * The lines a narrow window crosses, which the stylesheets draw under the same media queries; these are for what only
 * the script can decide, such as where a bar is placed. Below 900 px the inspector is a sheet along the bottom
 * (canvas2d.css); below 640 px the window is a phone's, with no room for a focus view (shell.css). A short window
 * mostly tightens spacing, which the stylesheets do alone; one wide enough as well, such as 1280×800, also moves the
 * 模型库's toolbar onto the place's heading line (Models.tsx).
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

/** Below 1200 px a page of a film has room for one panel beside it (panels.ts). */
export const { is: isCramped, use: useCramped } = watch('(width < 1200px)')

/**
 * At most 860 px high, where the stylesheets tighten a place, and wide enough for the 模型库's toolbar beside the
 * heading's title, tabs and Esc: about 523 px of them, and up to 513 px of the bar with its search open while a scan
 * shows, in a column 96 px narrower than the window and its scrollbar.
 */
export const { use: useShortWide } = watch('(height <= 860px) and (width >= 1200px)')
