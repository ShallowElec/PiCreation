/**
 * The page's half of the view channel: it tells the kernel what this tab looks at, so an agent can work on "these" and
 * "here", and shows what the kernel points this tab at. The kernel's half is `packages/kernel/src/views.ts`.
 */
import { useEffect, useRef } from 'react'
import type { ClientView } from '@picreation/kernel/shared/view'
import { api, client } from '../bridge'
import { useStore, type Store } from '../store'
import type { Camera, Rect, Viewport } from './camera'
import { bounds } from './geometry'
import { SETTLE_MS, type Navigation } from './navigation'
import type { View } from './view'

/** The least time between two reports: an agent reads the view once a turn, not once a frame. */
export const REPORT_GAP_MS = 500

/** What the page reports: the part of the world in the window, in world units, and what is selected and open. */
export function clientView(
  camera: Camera,
  viewport: Viewport,
  selection: Iterable<string>,
  open: string | undefined,
  focused: boolean,
): ClientView {
  const { x, y, z } = camera
  return {
    viewport: { x: -x / z, y: -y / z, width: viewport.w / z, height: viewport.h / z, zoom: z },
    selection: [...selection],
    ...(open !== undefined && { open }),
    focused,
  }
}

export interface Reporter {
  /** The camera moved: report once it has stood still for `settleMs`. */
  moved(): void
  /** Something else the report holds changed: report now, or once the camera settles if it is moving. */
  changed(): void
  stop(): void
}

/**
 * When to report: never while the camera moves, since it moves every frame of a pan, and never twice within `gapMs`; a
 * report due sooner waits for the gap to pass. `send` reads the view as it is then, so a wait loses nothing.
 */
export function reporter(send: () => void, settleMs = SETTLE_MS, gapMs = REPORT_GAP_MS): Reporter {
  let settling: ReturnType<typeof setTimeout> | undefined
  let waiting: ReturnType<typeof setTimeout> | undefined
  let last = -Infinity
  const now = () => {
    waiting = undefined
    last = Date.now()
    send()
  }
  const due = () => {
    if (settling !== undefined || waiting !== undefined) return
    const wait = last + gapMs - Date.now()
    if (wait <= 0) now()
    else waiting = setTimeout(now, wait)
  }
  return {
    moved() {
      // A report waiting out the gap would land in the middle of the move.
      clearTimeout(waiting)
      waiting = undefined
      clearTimeout(settling)
      settling = setTimeout(() => {
        settling = undefined
        due()
      }, settleMs)
    },
    changed: due,
    stop() {
      clearTimeout(settling)
      clearTimeout(waiting)
    },
  }
}

interface Options {
  store: Store
  view: View
  navigation: Navigation
  selected: ReadonlySet<string>
  /** Where a picture, card or frame is drawn now; null for an id the canvas does not show. */
  rectOf(id: string): Rect | null
  /** Compares those of `ids` that can be compared. */
  compare(ids: string[]): void
}

/**
 * Reports this tab's view when the camera settles, the selection changes, the window gains or loses the focus and the
 * connection comes back, and acts on the kernel's view commands for this tab. A page that may not edit does neither:
 * both need `edit`.
 */
export function useViewChannel({ store, view, navigation, selected, rectOf, compare }: Options): void {
  const may = useStore(store, (s) => s.principal.scopes.includes('edit'))
  const online = useStore(store, (s) => s.online)
  const latest = useRef({ selected, rectOf, compare })
  latest.current = { selected, rectOf, compare }
  const reporting = useRef<Reporter | null>(null)

  useEffect(() => {
    if (!may) return
    let focused = document.hasFocus()
    const report = reporter(() => {
      // The stream coming back reports again, and the kernel keeps no view of a page without one.
      if (!store.state.online) return
      const shown = clientView(view.camera, view.viewport, latest.current.selected, view.open?.node, focused)
      api.reportView(shown).catch((error: unknown) => console.error('[view] could not report:', error))
    })
    const focus = (has: boolean) => () => {
      focused = has
      report.changed()
    }
    const [onFocus, onBlur] = [focus(true), focus(false)]
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    const unsubscribe = view.subscribe(report.moved)
    reporting.current = report
    return () => {
      reporting.current = null
      unsubscribe()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      report.stop()
    }
  }, [may, store, view])

  useEffect(() => {
    if (online) reporting.current?.changed()
  }, [selected, online])

  useEffect(() => {
    if (!may) return
    return api.on('view', ({ client: to, kind, nodes }) => {
      if (to !== client) return
      if (kind === 'compare') return latest.current.compare(nodes)
      const box = bounds(nodes.flatMap((id) => latest.current.rectOf(id) ?? []))
      const [only] = nodes
      if (box) navigation.goTo(box, nodes.length === 1 ? { pulse: only } : {})
    })
  }, [may, navigation])
}
