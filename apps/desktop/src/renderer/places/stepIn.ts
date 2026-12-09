/**
 * Pages a step in from a list in a place, such as a plugin's page under 插件's list or 添加机器 under 引擎与平台's
 * cards: each opens at its top, and going back shows the list where it was left, at the row that opened the page, not
 * at the list's top.
 */
import { createContext, use, useLayoutEffect, useState } from 'react'
import { flushSync } from 'react-dom'

/** The scroll of the place shown (places/Stage.tsx): how far down it is now, and moving it. */
export interface PlaceScroll {
  top(): number
  to(top: number): void
}

export const PlaceScrollContext = createContext<PlaceScroll>({ top: () => 0, to: () => undefined })

/**
 * For a page a step in: `back`, which leaves it for its list, made to return the list to where it was. The list's place
 * is read as the page first draws, while the list still shows: once the page does, the place is cut to its height.
 */
export function useStepIn(back: () => void): () => void {
  const place = use(PlaceScrollContext)
  const [top] = useState(place.top)
  useLayoutEffect(() => {
    place.to(0)
  }, [place])
  return () => {
    // Drawn first, so the list is there to scroll and a slide out of the page is measured from where it ends up.
    flushSync(back)
    place.to(top)
  }
}
