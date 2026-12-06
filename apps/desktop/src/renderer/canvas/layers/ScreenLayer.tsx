import type { ProjectDocument } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import type { RefObject } from 'react'
import { freshness } from '@picreation/kernel/shared/image'
import { FirstRun } from '../../firstRun/FirstRun'
import { ZoomCluster } from '../../chrome/ViewMenu'
import { useStore, type Store } from '../../store'
import { cardCentre, toScreen, worldTransform, type Point, type Rect } from '../camera'
import { CompareView } from '../CompareView'
import { EditBar } from '../EditLayer'
import { spanned } from '../geometry'
import { CardFlight, useDetailLayers, type Flight } from '../Layers'
import { Minimap } from '../Minimap'
import { mapShown, type MapFrame, type MapPicture } from '../minimapModel'
import { Mount } from '../Mount'
import type { Navigation } from '../navigation'
import { ReviewView } from '../ReviewView'
import type { ReviewState } from '../hooks/useReview'
import { useView, type View } from '../view'
import type { Picture } from './NodesLayer'

/**
 * What is drawn flat on the window over the world: the minimap in its corner, over the zoom pill on the 2D canvas
 * (the `canvas2d` preference), the editing timeline at the bottom, and
 * on the stage comparing or reviewing, the selection box, cards out of the open picture's stack, the first-run constellation and
 * the empty canvas's hint. Each of the three places is a mount of its own.
 */
export function ScreenLayer({
  store,
  view,
  doc,
  runs,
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
  open,
  pulled,
  world,
  back,
  onboarding,
  onboardingDone,
  onFirstPicture,
}: {
  store: Store
  view: View
  doc: ProjectDocument
  runs: ReadonlyMap<string, RunState>
  /** The canvas has no pictures. */
  empty: boolean
  /** A picture is open in depth. */
  depth: boolean
  /** A new picture is being written. */
  drafting: boolean
  navigation: Navigation
  /** The corner may hold the minimap, open or folded: not while the library shows, nor on a phone's small screen. */
  showMinimap: boolean
  mapPictures: MapPicture[]
  mapFrames: MapFrame[]
  editing: { node: string; step: string | null } | null
  /** The chosen step's settings show over the timeline, where the inspector does not hold them. */
  stepSettings: boolean
  onStep(step: string | null): void
  onHold(held: boolean): void
  exitEdit(): void
  comparing: string[] | null
  closeCompare(): void
  reviewing: ReviewState
  rectOf(id: string): Rect | null
  /** Where a box being dragged to select started and is now, on screen, as last rendered. */
  marquee: { start: Point; now: Point } | null
  /** The box's element, which the pointer's moves size directly (usePointerGestures). */
  marqueeRef: RefObject<HTMLDivElement | null>
  /** The picture open in depth. */
  open: Picture | undefined
  pulled: readonly Flight[]
  /** The world layer, where the cards out of the stack fly. */
  world: HTMLElement | null
  back(layer: number): void
  onboarding: boolean | null
  onboardingDone(): void
  onFirstPicture(): void
}) {
  const layers = useDetailLayers(store).length
  const canvas2d = useStore(store, (s) => s.preferences.canvas2d)
  const setting = useStore(store, (s) => s.preferences.minimap)
  const viewport = useView(view, (v) => v.viewport)
  /** The world layer's transform as the camera is now, with `rect` the open picture's. */
  const worldNow = (rect: Rect) => {
    const o = view.open
    return worldTransform(view.camera, view.viewport, o ? { rect, depth: o.depth, focus: o.focus, count: layers } : undefined)
  }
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
      <Mount id="canvas.screen.corner" store={store}>
        {showMinimap && !empty && !depth && (
          <Minimap store={store} view={view} navigation={navigation} pictures={mapPictures} frames={mapFrames} />
        )}
        {canvas2d && showMinimap && !depth && (
          <ZoomCluster
            store={store}
            view={view}
            navigation={navigation}
            map={empty ? null : mapShown(setting, { pictures: mapPictures, frames: mapFrames }, viewport)}
          />
        )}
      </Mount>
      <Mount id="canvas.screen.bottom" store={store}>
        {editing && (
          <EditBar
            store={store}
            id={editing.node}
            step={editing.step}
            settings={stepSettings}
            onStep={onStep}
            onHold={onHold}
            onExit={exitEdit}
          />
        )}
      </Mount>
      <Mount id="canvas.screen.stage" store={store}>
        {comparing && <CompareView store={store} ids={comparing} viewport={view.viewport} from={onScreen} onClose={closeCompare} />}
        {reviewing.review && (
          <ReviewView
            store={store}
            review={reviewing.review}
            pictures={reviewing.pictures}
            commands={reviewing.commands}
            from={onScreen}
            viewport={view.viewport}
            onClosed={reviewing.closed}
          />
        )}
        {box && <div ref={marqueeRef} className="marquee" style={{ left: box.x, top: box.y, width: box.w, height: box.h }} />}
        {open &&
          world &&
          pulled.map((flight) => (
            <CardFlight
              key={flight.layer}
              store={store}
              id={open.node.id}
              flight={flight}
              rect={open.rect}
              run={runs.get(open.node.id)}
              freshness={freshness(doc, open.node.id)}
              world={world}
              worldMatrix={() => new DOMMatrix(worldNow(open.rect))}
              centre={() => cardCentre(view.camera, view.viewport, open.rect, flight.layer, view.open?.layer ?? flight.layer, layers)}
              viewport={view.viewport}
              onBack={() => back(flight.layer)}
            />
          ))}
        {onboarding && !drafting && <FirstRun store={store} onDone={onboardingDone} onFirstPicture={onFirstPicture} />}
        {empty && !drafting && !onboarding && (
          <div className="empty">
            <p>双击任意处，新建一张图</p>
            <p className="hint">或者把图片拖进来、粘贴进来</p>
          </div>
        )}
      </Mount>
    </>
  )
}
