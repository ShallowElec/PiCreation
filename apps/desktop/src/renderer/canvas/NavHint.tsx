/**
 * How to move round the canvas, said once: zooming by the wheel follows node editors and Miro, not Figma, so a person
 * used to the other would find nothing telling them which is in use. Gone for good once they move round the canvas, by
 * the wheel, a trackpad or a drag with the right or middle button, or set what the wheel does from it. A page that may
 * not change the person's preferences (`own`), such as a guest's, keeps it gone for as long as it is open, apart from
 * them (`navNoticedHere`), and is not offered the wheel's setting, as 设置 does not offer it either.
 */
import { useEffect, type RefObject } from 'react'
import * as act from '../actions'
import { holds, useStore, type Store } from '../store'
import { UI } from './hooks/usePointerGestures'
import { OWN_WHEEL } from './hooks/useWheel'

/** Whether an event went to the canvas itself, not to a panel or control over it that takes it. */
const onCanvas = (e: Event, panels: string) => !(e.target as Element | null)?.closest(panels)

/** The right and middle buttons in a pointer event's `buttons`. */
const RIGHT = 2
const MIDDLE = 4

export function NavHint({ store, rootRef, busy }: { store: Store; rootRef: RefObject<HTMLElement | null>; busy: boolean }) {
  const noticed = useStore(store, (s) => s.preferences.navNoticed || s.navNoticedHere)
  const wheel = useStore(store, (s) => s.preferences.wheel)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  // The notice of a lost or paused link to the kernel has the top's middle then, and what it says matters more.
  const away = useStore(store, (s) => !s.online || s.paused)
  useEffect(() => {
    const root = rootRef.current
    if (noticed || !root) return
    // Once: a gesture sends many events before the hint is gone.
    const done = () => {
      if (store.state.preferences.navNoticed || store.state.navNoticedHere) return
      if (holds(store.state, 'own')) act.savePreferences(store, { navNoticed: true })
      else store.set({ navNoticedHere: true })
    }
    const scrolled = (e: WheelEvent) => {
      if (onCanvas(e, OWN_WHEEL)) done()
    }
    // A drag, not a press: a right press alone opens the menu, which moves nothing.
    const drag = (e: PointerEvent) => {
      if (e.buttons & (RIGHT | MIDDLE) && onCanvas(e, UI)) done()
    }
    root.addEventListener('wheel', scrolled, { passive: true })
    root.addEventListener('pointermove', drag)
    return () => {
      root.removeEventListener('wheel', scrolled)
      root.removeEventListener('pointermove', drag)
    }
  }, [noticed, rootRef, store])
  if (noticed || away || busy) return null
  const zooms = wheel === 'zoom'
  return (
    <p className="nav-hint cluster">
      <span>{zooms ? '滚轮缩放，按住右键或中键拖动平移' : '滚轮平移，按住 Ctrl 滚动缩放'}</span>
      {mayOwn && (
        <button className="chip" onClick={() => act.savePreferences(store, { wheel: zooms ? 'pan' : 'zoom', navNoticed: true })}>
          {zooms ? '改为滚轮平移' : '改为滚轮缩放'}
        </button>
      )}
    </p>
  )
}
