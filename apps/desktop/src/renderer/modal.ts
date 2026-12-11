/**
 * What holds the keyboard over the canvas: a place beside it, the delivery card, the file browser, a question. The canvas's
 * keys rest while anything holds it. These open over each other and close in any order, so each takes back only its
 * own hold, and Escape belongs to one of them at a time.
 */
import { useEffect, useRef } from 'react'

interface Hold {
  readonly name: string
  readonly above: boolean
}

const holds: Hold[] = []

/**
 * Holds the keyboard as `name` until the returned release. A hold `above` the rest (a question, whose card is drawn
 * over every other) keeps Escape from those under it, whenever they opened.
 */
export function holdModal(name: string, above = false): () => void {
  const hold = { name, above }
  holds.push(hold)
  return () => {
    const i = holds.indexOf(hold)
    if (i !== -1) holds.splice(i, 1)
  }
}

/** Something holds the keyboard over the canvas. */
export const covered = (): boolean => holds.length > 0

/** Whether Escape is `name`'s: the last opened of the holds above the rest, or of all when none is. */
export const ownsKeys = (name: string): boolean => (holds.findLast((h) => h.above) ?? holds.at(-1))?.name === name

/** What keeps the window on the page shown, the last held first, each with what it says instead of leaving. */
const stays: (() => void)[] = []

/**
 * While the caller is drawn, the ✦ row and a place's section list and search do not take the window elsewhere and call
 * `refuse` instead: a page that shows something once, such as a token just made, is not left by a click that would
 * throw it away. Its own back and Escape are its `useBackTo`'s (places/stepIn.ts).
 */
export function useStay(refuse: () => void): void {
  const latest = useRef(refuse)
  useEffect(() => {
    latest.current = refuse
  })
  useEffect(() => {
    const stay = () => latest.current()
    stays.push(stay)
    return () => {
      const i = stays.indexOf(stay)
      if (i !== -1) stays.splice(i, 1)
    }
  }, [])
}

/** Whether a page keeps the window where it is; if one does, it has said why. */
export function stayed(): boolean {
  const stay = stays.at(-1)
  stay?.()
  return stay !== undefined
}

/**
 * While the caller is drawn, and `on`, Escape is `name`'s and calls `back`: a page a step into a place, such as 添加机器
 * or a plugin's own page, goes back one level as its ‹ does, before the place goes back to the canvas.
 */
export function useEscapeBack(name: string, back: () => void, on = true): void {
  const latest = useRef(back)
  useEffect(() => {
    latest.current = back
  })
  useEffect(() => {
    if (!on) return
    const release = holdModal(name)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ownsKeys(name)) latest.current()
    }
    window.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('keydown', key)
    }
  }, [name, on])
}
