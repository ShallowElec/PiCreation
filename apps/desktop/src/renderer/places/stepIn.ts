/**
 * What a page in a place reaches of it (places/Stage.tsx): its scroll, its way back, and room on its heading's line.
 * Pages a step in from a list in a place, such as a plugin's page under 插件's list or 添加机器 under 引擎与平台's
 * cards, each open at their top, and going back shows the list where it was left, at the row that opened the page, not
 * at the list's top.
 */
import { createContext, use, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useEscapeBack } from '../modal'

/** The scroll of the place shown (places/Stage.tsx): how far down it is now, and moving it. */
export interface PlaceScroll {
  top(): number
  to(top: number): void
}

export const PlaceScrollContext = createContext<PlaceScroll>({ top: () => 0, to: () => undefined })

/**
 * Room on the place's heading line, between its tabs and its way back, for a page's own tools, laid out in that line:
 * the 模型库's toolbar in a short window (Models.tsx). None where the page is in no place.
 */
export const PlaceToolsContext = createContext<HTMLElement | null>(null)

/**
 * The place's way back in its head (places/Stage.tsx), which a page a step in takes over until the returned release:
 * there the head goes back to the list, as Escape does, not to the canvas.
 */
export const PlaceBackContext = createContext<(back: () => void) => () => void>(() => () => undefined)

/**
 * For a page a step in, while it is drawn: the place's head says 返回 and goes back to the page's list with `back`,
 * and so does Escape, held as `name` (modal.ts), before the place goes back to the canvas.
 */
export function useBackTo(name: string, back: () => void): void {
  useEscapeBack(name, back)
  const latest = useRef(back)
  useEffect(() => {
    latest.current = back
  })
  const take = use(PlaceBackContext)
  useEffect(() => take(() => latest.current()), [take])
}

/**
 * For a page a step in: `back`, which leaves it for its list, made to return the list to where it was. The list's place
 * is read as the page first draws, while the list still shows: once the page does, the place is cut to its height.
 *
 * `fromTop` scrolls the place to the page's top as it opens, for a page the place does not know it opened, such as one
 * shown from a component's own state. Leave it off for a page the place opens by `where` (places/Stage.tsx): the place
 * scrolls that to its top itself, after a slide has measured where the list shows, which a scroll from this page's
 * effects, run before its parents', would come too early for.
 */
export function useStepIn(back: () => void, { fromTop = false }: { fromTop?: boolean } = {}): () => void {
  const place = use(PlaceScrollContext)
  const [top] = useState(place.top)
  useLayoutEffect(() => {
    if (fromTop) place.to(0)
  }, [place, fromTop])
  return () => {
    // Drawn first, so the list is there to scroll and a slide out of the page is measured from where it ends up.
    flushSync(back)
    place.to(top)
  }
}
