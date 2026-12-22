/**
 * The page's half of the view channel: it tells the kernel what this tab looks at, so an agent can work on "these" and
 * "here", and shows what the kernel points this tab at. The kernel's half is `packages/kernel/src/views.ts`.
 */
import { useEffect, useRef } from 'react'
import type { Opened } from '@picreation/kernel/shared/film'
import type { ClientView, ViewCommand } from '@picreation/kernel/shared/view'
import { api, client } from '../bridge'
import { useStore, type State, type Store } from '../store'
import type { Camera, Rect, Viewport } from './camera'
import { bounds } from './geometry'
import { SETTLE_MS, type Navigation } from './navigation'
import type { View } from './view'

/** The least time between two reports: an agent reads the view once a turn, not once a frame. */
export const REPORT_GAP_MS = 500

/**
 * What the page reports: the part of the world in the window and of it the part `free` on screen, in world units, and
 * what is selected and open.
 */
function clientView(
  camera: Camera,
  viewport: Viewport,
  free: Rect | null,
  selection: Iterable<string>,
  open: string | undefined,
  film: Opened,
  focused: boolean,
): ClientView {
  const { x, y, z } = camera
  return {
    viewport: { x: -x / z, y: -y / z, width: viewport.w / z, height: viewport.h / z, zoom: z },
    ...(free && { free: { x: (free.x - x) / z, y: (free.y - y) / z, width: free.w / z, height: free.h / z } }),
    selection: [...selection],
    ...(open !== undefined && { open }),
    film,
    focused,
  }
}

/**
 * What the page reports now, with `free` the part of the window, in screen px, nothing floats over; or null when it has
 * nothing to report: offline, the kernel keeps no view of a page without a stream; in the library, the camera is the
 * library's, so its rect matches nothing in the project.
 */
export function reportOf(
  state: Pick<State, 'online' | 'focus' | 'opened'>,
  view: Pick<View, 'camera' | 'viewport' | 'open'>,
  free: Rect | null,
  selection: Iterable<string>,
  focused: boolean,
): ClientView | null {
  if (!state.online || state.focus.library) return null
  return clientView(view.camera, view.viewport, free, selection, view.open?.node, state.opened, focused)
}

/** What a view command acts on. */
export interface CommandTargets {
  /** Where a picture, card or frame is drawn now; null for an id the canvas does not show. */
  rectOf(id: string): Rect | null
  goTo(rect: Rect, o: { pulse?: string }): void
  /** Compares those of `ids` that can be compared. */
  compare(ids: string[]): void
  /** What covers the plain canvas now: the library, another scene (depth, an edit, a draft), or nothing. */
  covered(): 'library' | 'scene' | null
}

/**
 * Acts on a view command if it is for the page `self`: another tab's command moves nothing here. Focus glides to fit
 * the nodes shown, and makes a single one flash; compare opens only on the plain canvas, where the C key works, so it
 * never lands on top of another scene.
 */
export function onViewCommand({ client: to, kind, nodes }: ViewCommand, self: string, t: CommandTargets): void {
  if (to !== self) return
  const covered = t.covered()
  // The library's camera is not the project's: the project's rects mean nothing there.
  if (covered === 'library') return
  const ids = [...new Set(nodes)]
  if (kind === 'compare') {
    if (covered === null) t.compare(ids)
    return
  }
  const box = bounds(ids.flatMap((id) => t.rectOf(id) ?? []))
  const [only] = ids
  if (box) t.goTo(box, ids.length === 1 ? { pulse: only } : {})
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

interface Reported {
  store: Store
  view: View
  selected: ReadonlySet<string>
  /** The part of the window, in screen px, that nothing floats over now; null where the canvas does not show. */
  free(): Rect | null
}

/**
 * Reports this tab's view when the camera settles, the selection or what is open of the film changes, the Agent's line
 * opens or closes, the window gains or loses the focus, the connection comes back and the canvas is back from the
 * library. A page that may not edit does not: it needs `edit`.
 */
export function useViewReport({ store, view, selected, free }: Reported): void {
  const may = useStore(store, (s) => s.principal.scopes.includes('edit'))
  const online = useStore(store, (s) => s.online)
  const library = useStore(store, (s) => s.focus.library)
  // The line takes room at the bottom of the window, which what the agent then adds keeps out of.
  const agentLine = useStore(store, (s) => s.agentLine)
  const opened = useStore(store, (s) => s.opened)
  const latest = useRef({ selected, free })
  latest.current = { selected, free }
  const reporting = useRef<Reporter | null>(null)

  useEffect(() => {
    if (!may) return
    let focused = document.hasFocus()
    const report = reporter(() => {
      // The stream coming back and the flight back from the library report again.
      const shown = reportOf(store.state, view, latest.current.free(), latest.current.selected, focused)
      if (!shown) return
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
    if (online && !library) reporting.current?.changed()
  }, [selected, online, library, agentLine, opened])
}

/** Reports the canvas's view (`useViewReport`) and acts on the kernel's view commands for this tab, which need `edit` too. */
export function useViewChannel({
  navigation,
  rectOf,
  compare,
  covered,
  ...reported
}: Reported & Omit<CommandTargets, 'goTo'> & { navigation: Navigation }): void {
  useViewReport(reported)
  const may = useStore(reported.store, (s) => s.principal.scopes.includes('edit'))
  const latest = useRef({ rectOf, compare, covered })
  latest.current = { rectOf, compare, covered }
  useEffect(() => {
    if (!may) return
    const goTo: CommandTargets['goTo'] = (rect, o) => navigation.goTo(rect, o)
    return api.on('view', (command) => onViewCommand(command, client, { ...latest.current, goTo }))
  }, [may, navigation])
}
