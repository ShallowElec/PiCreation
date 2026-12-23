import { Activity, type RefObject } from 'react'
import { FirstRun } from '../../firstRun/FirstRun'
import { ZoomCluster } from '../../chrome/ViewMenu'
import { holds, useStore, type Store } from '../../store'
import { toScreen, type Point, type Rect } from '../camera'
import { CompareView, type Compared } from '../CompareView'
import { Layers, Picture } from '../../icons'
import { EditHead, EditZoom } from '../EditHead'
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
import { Starters } from '../Starters'
import { starterRows, type AddRow } from '../addRows'
import type { ReviewState } from '../hooks/useReview'
import { useView, type View } from '../view'

/**
 * What is drawn flat on the window over the world: the minimap in its corner, over the zoom pill, the editing timeline
 * at the bottom, and on the stage comparing or reviewing, the selection box, the first-run constellation and the empty
 * canvas's starters. Each of the three places is a mount of its own.
 */
export function ScreenLayer({
  store,
  view,
  empty,
  depth,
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
  onboarding,
  onboardingDone,
  onFirstPicture,
  starters,
}: {
  store: Store
  view: View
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
  onboarding: boolean | null
  onboardingDone(): void
  onFirstPicture(): void
  /** What the empty canvas's starters add, as the add panel's rows; and the add panel, opened at `at` on screen. */
  starters: { pick(row: AddRow): void; add(at: Point): void; story(at: Point): void }
}) {
  const folded = useStore(store, (s) => s.inspectorFolded)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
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
      <Mount id="canvas.screen.corner" store={store}>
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
      <Mount id="canvas.screen.bottom" store={store}>
        {page && !reviewing.review && (
          <div className={`edit-page${folded ? ' folded' : ''}${focused ? ' depth' : ''}`} key={page.node}>
            <MaskLook view={view} />
            <div className="edit-stage">
              <EditHead store={store} page={page} exit={exitEdit} to={to}>
                <MarkStrip store={store} page={page} />
              </EditHead>
              {toggleDepth && (
                <button className="edit-depth" onClick={toggleDepth}>
                  {focused ? <Picture /> : <Layers />}
                  {focused ? '平面' : '3D 视图'}
                </button>
              )}
              {mayEdit && <EditRail store={store} page={page} kinds={kinds} />}
              <StateRow store={store} id={page.node} chosen={page.at.card} open={page.do.look} flush={() => page.writer.flush()} />
              {!focused && <EditZoom store={store} view={view} fit={fitEdit} />}
            </div>
            <EditPanel store={store} page={page} kinds={kinds} />
          </div>
        )}
      </Mount>
      <Mount id="canvas.screen.stage" store={store}>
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
        {onboarding && (
          <Activity mode={drafting ? 'hidden' : 'visible'}>
            <FirstRun
              store={store}
              onDone={onboardingDone}
              onFirstPicture={onFirstPicture}
              onImport={() => {
                const row = starterRows(store.state).find((candidate) => candidate.action.do === 'import')
                if (row) starters.pick(row)
              }}
            />
          </Activity>
        )}
        {/* Not while it is unknown whether the map shows instead, which would come up in their place a moment later. */}
        {empty && !drafting && onboarding === false && (
          <Starters store={store} pick={starters.pick} add={starters.add} story={starters.story} />
        )}
      </Mount>
    </>
  )
}
