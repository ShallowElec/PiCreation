import { Activity, type RefObject } from 'react'
import { ZoomCluster } from '../../chrome/ViewMenu'
import { Part, SidePart } from '../../chrome/Part'
import { holds, useStore, type Store } from '../../store'
import { toScreen, type Point, type Rect } from '../camera'
import { CompareView, type Compared } from '../CompareView'
import { EditHead, EditZoom, HeldName } from '../EditHead'
import type { StepKinds } from '../EditLayer'
import { EditPanel } from '../EditPanel'
import { EditRail } from '../EditRail'
import type { EditPage } from '../hooks/useEditPage'
import { MaskLook } from '../MaskTool'
import { MarkStrip } from '../MarkStrip'
import { StateRow } from '../StateRow'
import '../editPage.css'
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
 * What is drawn flat on the window over the world: the minimap in its corner, over the zoom pill, the page of the
 * picture open, and on the stage comparing or reviewing, the selection box and what an empty canvas starts with. Each of
 * the three places is a mount of its own.
 */
export function ScreenLayer({
  store,
  view,
  markTray,
  empty,
  drafting,
  navigation,
  showMinimap,
  mapPictures,
  mapFrames,
  page,
  kinds,
  focused,
  to,
  toggleDepth,
  fitEdit,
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
  /** A new picture is being written, or made. */
  drafting: boolean
  navigation: Navigation
  /** The corner may hold the minimap, open or folded: not on a phone's small screen. */
  showMinimap: boolean
  mapPictures: MapPicture[]
  mapFrames: MapFrame[]
  page: EditPage | null
  kinds: StepKinds
  to: string
  focused: boolean
  toggleDepth: (() => void) | undefined
  fitEdit(): void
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
  const folded = useStore(store, (s) => s.inspectorFolded)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const setting = useStore(store, (s) => s.preferences.minimap)
  const viewport = useView(view, (v) => v.viewport)
  const back = page ? '编辑' : '画布'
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
        {showMinimap && !empty && <Minimap store={store} view={view} navigation={navigation} pictures={mapPictures} frames={mapFrames} />}
        {showMinimap && (
          <ZoomCluster
            store={store}
            view={view}
            navigation={navigation}
            map={empty ? null : mapShown(setting, { pictures: mapPictures, frames: mapFrames }, viewport)}
          />
        )}
      </Mount>
      <Mount id="canvas.screen.bottom" store={store} tray={markTray}>
        {page && !reviewing.review && (
          <div className={`edit-page${folded ? ' folded' : ''}`} key={page.node}>
            <Part id="page picture" leave={{ to, go: exitEdit }}>
              <MaskLook view={view} />
              <div className="edit-stage">
                <EditHead store={store} page={page} exit={exitEdit} to={to} depth={toggleDepth && { on: focused, toggle: toggleDepth }}>
                  {mayEdit && <MarkStrip store={store} page={page} />}
                </EditHead>
                {mayEdit && <EditRail store={store} page={page} kinds={kinds} />}
                <StateRow store={store} id={page.node} chosen={page.at.card} open={page.do.look} update={page.do.update} />
                {!focused && <EditZoom store={store} view={view} fit={fitEdit} />}
                {page.held !== null && <HeldName view={view} at={() => onScreen(page.node)} name={page.held} />}
              </div>
              <SidePart id="panel picture" label="编辑面板" at={page.link?.step.id}>
                <EditPanel store={store} page={page} kinds={kinds} />
              </SidePart>
            </Part>
          </div>
        )}
      </Mount>
      <Mount id="canvas.screen.stage" store={store} tray={markTray}>
        {comparing && (
          <Part id="page compare" leave={{ to: back, go: closeCompare }}>
            <CompareView store={store} items={comparing} viewport={view.viewport} from={onScreen} onClose={closeCompare} />
          </Part>
        )}
        {reviewing.review && (
          <Part id="page review" leave={{ to: back, go: reviewing.closed }}>
            <ReviewView
              store={store}
              review={reviewing.review}
              pictures={reviewing.pictures}
              commands={reviewing.commands}
              from={onScreen}
              viewport={view.viewport}
              back={back}
              onClosed={reviewing.closed}
            />
          </Part>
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
