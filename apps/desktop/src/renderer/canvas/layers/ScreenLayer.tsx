import { Activity, type RefObject } from 'react'
import { ZoomCluster } from '../../chrome/ViewMenu'
import { useStore, type Store } from '../../store'
import { toScreen, type Point, type Rect } from '../camera'
import { CompareView, type Compared } from '../CompareView'
import { EditBar } from '../EditLayer'
import { spanned } from '../geometry'
import { Minimap } from '../Minimap'
import { mapShown, type MapFrame, type MapPicture } from '../minimapModel'
import { Mount } from '../Mount'
import type { Navigation } from '../navigation'
import { ReviewView } from '../ReviewView'
import { Starters, type Starting } from '../Starters'
import type { ReviewState } from '../hooks/useReview'
import { useView, type View } from '../view'

/**
 * What is drawn flat on the window over the world: the minimap in its corner, over the zoom pill, the editing timeline
 * at the bottom, and on the stage comparing or reviewing, the selection box and what an empty canvas starts with. Each
 * of the three places is a mount of its own.
 */
export function ScreenLayer({
  store,
  view,
  markTray,
  empty,
  depth,
  drafting,
  navigation,
  showMinimap,
  mapPictures,
  mapFrames,
  editing,
  stepSettings,
  onStep,
  onHold,
  exitEdit,
  comparing,
  closeCompare,
  reviewing,
  rectOf,
  marquee,
  marqueeRef,
  starting,
}: {
  store: Store
  view: View
  /** Where a failed piece's mark goes: in place it would lie under the header. */
  markTray: HTMLElement | null
  /** The canvas holds nothing. */
  empty: boolean
  /** A picture is open in depth. */
  depth: boolean
  /** A new picture is being written, or made. */
  drafting: boolean
  navigation: Navigation
  /** The corner may hold the minimap, open or folded: not on a phone's small screen. */
  showMinimap: boolean
  mapPictures: MapPicture[]
  mapFrames: MapFrame[]
  editing: { node: string; step: string | null; held: boolean; focused?: boolean } | null
  /** The chosen step's settings show over the timeline, where the inspector does not hold them. */
  stepSettings: boolean
  onStep(step: string | null): void
  onHold(held: boolean): void
  exitEdit(): void
  comparing: Compared[] | null
  /** Comparing is over; `focus`, the picture to open in its focus view next, if one was asked for. */
  closeCompare(focus?: string): void
  reviewing: ReviewState
  rectOf(id: string): Rect | null
  /** Where a box being dragged to select started and is now, on screen, as last rendered. */
  marquee: { start: Point; now: Point } | null
  /** The box's element, which the pointer's moves size directly (usePointerGestures). */
  marqueeRef: RefObject<HTMLDivElement | null>
  /** What an empty canvas starts with (Starters). */
  starting: Starting
}) {
  const setting = useStore(store, (s) => s.preferences.minimap)
  const viewport = useView(view, (v) => v.viewport)
  const box = marquee ? spanned(marquee.start, marquee.now) : null
  /** Where picture `id` is on screen now, for pictures to fly from and back to. */
  const onScreen = (id: string): Rect | null => {
    const r = rectOf(id)
    if (!r) return null
    const at = toScreen(view.camera, r)
    return { x: at.x, y: at.y, w: r.w * view.camera.z, h: r.h * view.camera.z }
  }
  return (
    <>
      <Mount id="canvas.screen.corner" store={store} tray={markTray}>
        {showMinimap && !empty && !depth && (
          <Minimap store={store} view={view} navigation={navigation} pictures={mapPictures} frames={mapFrames} />
        )}
        {showMinimap && !depth && (
          <ZoomCluster
            store={store}
            view={view}
            navigation={navigation}
            map={empty ? null : mapShown(setting, { pictures: mapPictures, frames: mapFrames }, viewport)}
          />
        )}
      </Mount>
      <Mount id="canvas.screen.bottom" store={store} tray={markTray}>
        {editing && (
          <EditBar
            store={store}
            id={editing.node}
            step={editing.step}
            held={editing.held}
            settings={stepSettings}
            onStep={onStep}
            onHold={onHold}
            back={editing.focused ? '聚焦' : '画布'}
            onExit={exitEdit}
          />
        )}
      </Mount>
      <Mount id="canvas.screen.stage" store={store} tray={markTray}>
        {comparing && <CompareView store={store} items={comparing} viewport={view.viewport} from={onScreen} onClose={closeCompare} />}
        {reviewing.review && (
          <ReviewView
            store={store}
            review={reviewing.review}
            pictures={reviewing.pictures}
            commands={reviewing.commands}
            from={onScreen}
            viewport={view.viewport}
            back={depth ? '聚焦' : '画布'}
            onClosed={reviewing.closed}
          />
        )}
        {box && <div ref={marqueeRef} className="marquee" style={{ left: box.x, top: box.y, width: box.w, height: box.h }} />}
        {/* Steps aside for a new picture, and is as it was once that goes without being made. */}
        {empty && (
          <Activity mode={drafting ? 'hidden' : 'visible'}>
            <div className="start-room">
              <Starters store={store} {...starting} />
            </div>
          </Activity>
        )}
      </Mount>
    </>
  )
}
