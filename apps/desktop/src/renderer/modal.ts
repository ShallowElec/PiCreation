/**
 * What holds the keyboard over the canvas: a place beside it, the delivery card, the file browser, a question, a menu.
 * These open over each other and close in any order, so each takes back only its own hold, and Escape belongs to one of
 * them at a time. All but a menu cover the canvas: its keys rest, and pictures waiting to be compared stop waiting.
 */
import { useEffect, useId, useRef, type KeyboardEvent as KeyEvent } from 'react'
import { holdsWords } from './keys'

interface Hold {
  readonly name: string
  readonly above: boolean
  readonly covers: boolean
}

const holds: Hold[] = []

/**
 * Holds the keyboard as `name` until the returned release. A hold `above` the rest (a question, whose card is drawn
 * over every other) keeps Escape from those under it, whenever they opened. One that does not `cover` the canvas (a
 * menu, gone at the next press elsewhere) takes Escape while it is open and leaves the canvas as it was.
 */
export function holdModal(name: string, { above = false, covers = true }: { above?: boolean; covers?: boolean } = {}): () => void {
  const hold = { name, above, covers }
  holds.push(hold)
  return () => {
    const i = holds.indexOf(hold)
    if (i !== -1) holds.splice(i, 1)
  }
}

/** Something that covers the canvas holds the keyboard over it. */
export const covered = (): boolean => holds.some((h) => h.covers)

/** Something is open over the page, a menu too: what is on the page leaves the keyboard to it. */
export const held = (): boolean => holds.length > 0

/** Whether Escape is `name`'s: the last opened of the holds above the rest, or of all when none is. */
export const ownsKeys = (name: string): boolean => (holds.findLast((h) => h.above) ?? holds.at(-1))?.name === name

/** Escape, but for the one an input method takes to let go of the word being composed. */
export const escapes = (e: Pick<KeyboardEvent, 'key' | 'isComposing'>): boolean => e.key === 'Escape' && !e.isComposing

/** What keeps the window on the page shown, the last held first, each with what it says instead of leaving. */
const stays: (() => void)[] = []

/**
 * While the caller is drawn, the sidebar, the header's pages and a place's section list and search do not take the
 * window elsewhere and call `refuse` instead: a page that shows something once, such as a token just made, is not left
 * by a click that would throw it away. Its own back and Escape are its `useBackTo`'s (places/stepIn.ts).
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
      if (e.defaultPrevented || !escapes(e) || !ownsKeys(name)) return
      // Closing can release our hold before the next window listener sees this very same Escape.
      e.stopImmediatePropagation()
      latest.current()
    }
    window.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('keydown', key)
    }
  }, [name, on])
}

/**
 * While the caller is drawn, and `on`, it closes as menus do: at Escape while it is the last opened, and at a press that
 * is not `inside` it, which still does what it is on.
 */
export function useDismiss(inside: (target: Node) => boolean, close: () => void, on = true): void {
  const latest = useRef({ inside, close })
  useEffect(() => {
    latest.current = { inside, close }
  })
  const name = `open ${useId()}`
  useEffect(() => {
    if (!on) return
    const release = holdModal(name, { above: true, covers: false })
    const press = (e: PointerEvent) => {
      if (ownsKeys(name) && !latest.current.inside(e.target as Node)) latest.current.close()
    }
    // Heard on the document, which it reaches before the window the canvas hears its keys on, and after a field inside
    // that uses Escape itself and stops it.
    const key = (e: KeyboardEvent) => {
      if (!escapes(e) || !ownsKeys(name)) return
      e.stopPropagation()
      latest.current.close()
    }
    window.addEventListener('pointerdown', press, true)
    document.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('pointerdown', press, true)
      document.removeEventListener('keydown', key)
    }
  }, [name, on])
}

/**
 * For a panel beside a page, which can have the focus itself, and for its button: Escape closes it, with the focus in it
 * or on that, once nothing is open over the page. From a field with words in it, the first only leaves the field.
 */
export const closesOnEscape = (close: () => void) => (e: KeyEvent<HTMLElement>) => {
  if (!escapes(e.nativeEvent)) return
  const writing = holdsWords(e.target)
  if (!writing && held()) return
  // The canvas would let go of what is selected as well.
  e.stopPropagation()
  if (writing) e.currentTarget.focus({ preventScroll: true })
  else close()
}
