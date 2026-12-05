import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { createPortal } from 'react-dom'
import type { Cell } from '@picreation/kernel/shared/sweep'
import type { Draft, ModelPick } from '../../actions'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import { EditTool } from '../EditLayer'
import { FrameBar } from '../FrameNode'
import { barSide, bounds, selectionBarAnchor } from '../geometry'
import { useGuides, type GestureState } from '../hooks/usePointerGestures'
import type { CardTiers } from '../lod'
import { cardBox } from '../NodeCard'
import { DraftBar, NodeBar } from '../RecipeBar'
import { SelectionBar } from '../SelectionBar'
import { useView, type View } from '../view'
import type { FramePiece } from './FramesLayer'
import type { Picture } from './NodesLayer'

/** The bars under what is selected or drafted, the editing tools on the edited picture, and the snap guides. */
export function BarsLayer({
  store,
  view,
  tiers,
  draft,
  ghost,
  changeDraft,
  finishDraft,
  cancelDraft,
  solo,
  rectOf,
  depth,
  still,
  details,
  setDetails,
  variant,
  openDepth,
  drawFrom,
  edit,
  picks,
  setPicks,
  runModels,
  sweep,
  editing,
  byId,
  gestures,
  selected,
  hidden,
  showsStatus,
  soloFrame,
  membersOf,
  group,
  compare,
  tidy,
  review,
  dock,
}: {
  store: Store
  view: View
  /** The tier each node card is drawn at, by which a card's recipe bar keeps clear of its title row and prompt. */
  tiers: CardTiers
  draft: Draft | null
  ghost: Rect | null
  changeDraft(update: (d: Draft) => Draft): void
  finishDraft(start: boolean, others: ModelPick[]): void
  cancelDraft(): void
  /** The one selected picture, if what is selected is one picture. */
  solo: string | null
  rectOf(id: string): Rect | null
  /** A picture is open in depth. */
  depth: boolean
  /** No gesture is under way. */
  still: boolean
  details: { id: string; tab: number | null }
  setDetails(details: { id: string; tab: number | null }): void
  variant(id: string): void
  openDepth(id: string): void
  drawFrom(id: string): void
  /** What opens picture `id` to edit, as a double-click on it does; nothing for one no step can edit. */
  edit(id: string): (() => void) | undefined
  picks: Record<string, ModelPick[]>
  setPicks: Dispatch<SetStateAction<Record<string, ModelPick[]>>>
  runModels(id: string, others: ModelPick[]): void
  sweep(id: string, cells: Cell[], title: string): void
  editing: { node: string; step: string | null; held: boolean } | null
  byId: ReadonlyMap<string, Picture>
  /** The press going on, whose drag shows what the dragged pictures line up with. */
  gestures: GestureState
  selected: ReadonlySet<string>
  hidden: ReadonlyMap<string, string>
  /** The picture shows a status line under it. */
  showsStatus(id: string): boolean
  /** The one selected frame, if what is selected is one frame. */
  soloFrame: FramePiece | undefined
  membersOf(id: string): string[]
  group(): void
  compare(): void
  tidy(): void
  /** Reviews the results of picture `id`. */
  review(id: string): void
  /** On a phone, where the recipe bars go instead of under what they belong to: a strip along the screen's bottom. */
  dock: HTMLElement | null
}) {
  const soloRect = solo && !depth && !draft ? rectOf(solo) : null
  // A picture drawn as a node card in full holds its prompt, controls and run button itself; its whole recipe bar shows
  // under it only once its ⚙ asks, and then the card holds none of them, so the selection keeps one run button.
  const soloTier = useSyncExternalStore(tiers.subscribe, () => (solo ? tiers.of(solo) : undefined))
  const fullBar = useStore(store, (s) => s.fullBar)
  const onCard = soloTier === 'full' && !!(solo && byId.get(solo)?.p.recipe)
  const edited = editing ? byId.get(editing.node) : undefined
  // Several pictures selected: the bar under them acts on all of them.
  const multiple = [...selected].flatMap((id) => {
    const rect = byId.get(id)?.rect
    return rect && !hidden.has(id) ? [{ id, rect, showsStatus: showsStatus(id) }] : []
  })
  const multipleBox = bounds(multiple.map((m) => m.rect))
  const quiet = still && !depth && !draft
  /**
   * A recipe bar by `rect` in the world, clear of the pictures but `own`, or in the dock, where it is the same wherever
   * the camera is.
   */
  const recipe = (rect: Rect, own: string | null, bar: ReactNode) =>
    dock ? (
      createPortal(bar, dock)
    ) : (
      // Keyed by what it holds: a bar for another picture is a new element to measure, as when Ctrl+D selects the variant.
      <RecipeAnchor
        key={own ?? 'draft'}
        view={view}
        rect={rect}
        tiers={tiers}
        follow={own}
        others={[...byId.values()].flatMap((i) => (i.node.id === own || hidden.has(i.node.id) ? [] : [i.rect]))}
      >
        {bar}
      </RecipeAnchor>
    )
  return (
    <>
      {draft &&
        ghost &&
        recipe(ghost, null, <DraftBar store={store} draft={draft} change={changeDraft} create={finishDraft} cancel={cancelDraft} />)}
      {/* Docked, the bar is not where the gesture moves, so it stays put instead of leaving and coming back. */}
      {solo &&
        soloRect &&
        (still || dock) &&
        (!onCard || fullBar) &&
        recipe(
          soloRect,
          solo,
          <NodeBar
            key={solo}
            store={store}
            id={solo}
            tab={details.id === solo ? details.tab : null}
            onTab={(tab) => setDetails({ id: solo, tab })}
            onVariant={() => variant(solo)}
            onOpen={() => openDepth(solo)}
            onDraw={() => drawFrom(solo)}
            onEdit={edit(solo)}
            also={picks[solo] ?? []}
            setAlso={(also) => setPicks((p) => ({ ...p, [solo]: also }))}
            onModels={(others) => runModels(solo, others)}
            onSweep={(cells, title) => sweep(solo, cells, title)}
            onReview={() => review(solo)}
            {...(onCard ? { onFold: () => store.set({ fullBar: false }) } : {})}
          />,
        )}
      {/* Held up to compare, the picture shows without the tool that works on it. */}
      {editing && edited && !editing.held && (
        <EditTool store={store} id={editing.node} step={editing.step} rect={edited.rect} frame={edited.frame} />
      )}
      <Guides gestures={gestures} />
      {quiet && multiple.length >= 2 && multipleBox && (
        <ClearOfStatus view={view} box={multipleBox} members={multiple}>
          <SelectionBar store={store} items={multiple} onGroup={group} onCompare={compare} onTidy={tidy} />
        </ClearOfStatus>
      )}
      {/* The bar counts and runs the pictures inside; a card there is neither. */}
      {quiet && soloFrame && (
        <Anchor x={soloFrame.box.x} y={soloFrame.box.y + soloFrame.box.h}>
          <FrameBar
            store={store}
            id={soloFrame.node.id}
            f={soloFrame.f}
            members={membersOf(soloFrame.node.id).filter((m) => byId.has(m))}
          />
        </Anchor>
      )}
    </>
  )
}

/** Holds a bar at (`x`, `y`) in the world, at the same size on screen at any zoom. */
function Anchor({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div className="bar-anchor" style={{ transform: `translate(${x}px, ${y}px) scale(var(--inv))` }}>
      {children}
    </div>
  )
}

/** The gap, in px on screen, between a picture and its recipe bar, as shell.css spaces them (.recipe-anchor). */
const BAR_GAP = 12

/**
 * Holds a recipe bar centred on picture `rect`, below it, or above it where below it would cover more of the `others`
 * (`barSide`). The bar is measured once laid out and again whenever its size changes, as when a detail tab unfolds; an
 * anchor holds one bar, its first child, for as long as it is mounted.
 */
function RecipeAnchor({
  view,
  rect,
  tiers,
  follow,
  others,
  children,
}: {
  view: View
  rect: Rect
  tiers: CardTiers
  /** The picture the bar is under, which it moves with while the picture glides (usePositionGlide). */
  follow: string | null
  others: Rect[]
  children: ReactNode
}) {
  // The side is chosen at rest: following every frame of a zoom would render the anchor and its bar on each.
  const zoom = useView(view, (v) => v.settledZoom)
  const root = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const bar = root.current?.firstElementChild
    if (!(bar instanceof HTMLElement)) return
    const measure = () =>
      setSize((s) => (s?.w === bar.offsetWidth && s.h === bar.offsetHeight ? s : { w: bar.offsetWidth, h: bar.offsetHeight }))
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(bar)
    return () => watch.disconnect()
  }, [])
  // A picture drawn as a node card (NodeCard): the bar keeps clear of its title row and prompt, as the card has them now.
  const tier = useSyncExternalStore(tiers.subscribe, () => (follow === null ? undefined : tiers.of(follow)))
  const box = tier ? cardBox(rect, tier) : rect
  // The bar keeps its size on screen, so in the world it is as much bigger as the camera is further out.
  const side = size ? barSide(box, { w: size.w / zoom, h: size.h / zoom, gap: BAR_GAP / zoom }, others) : 'below'
  return (
    <div
      ref={root}
      className="bar-anchor recipe-anchor"
      data-side={side}
      data-follow={follow ?? undefined}
      style={
        {
          transform: `translate(${box.x + box.w / 2}px, ${side === 'below' ? box.y + box.h : box.y}px) scale(var(--inv))`,
          '--w': `${rect.w}px`,
        } as CSSProperties
      }
    >
      {children}
    </div>
  )
}

/**
 * Holds the bar under several pictures below their status lines too, so each one's run button stays in reach. A status
 * line keeps its size on screen, so the bar follows the camera's zoom as it changes, not the coarse zoom React has.
 */
function ClearOfStatus({
  view,
  box,
  members,
  children,
}: {
  view: View
  box: Rect
  members: { rect: Rect; showsStatus: boolean }[]
  children: ReactNode
}) {
  const zoom = useView(view, (v) => v.camera.z)
  return (
    <Anchor x={box.x} y={selectionBarAnchor(box, members, zoom)}>
      {children}
    </Anchor>
  )
}

/**
 * The lines that show what a dragged picture lined up with, a hairline at any zoom. Rendered on its own as they change,
 * since the canvas is not rendered while a picture is dragged.
 */
function Guides({ gestures }: { gestures: GestureState }) {
  const guides = useGuides(gestures)
  if (!guides) return null
  return (
    <svg className="guides" width="1" height="1" aria-hidden="true">
      {guides.map((g) =>
        g.axis === 'x' ? (
          <line key={`x${g.at}`} x1={g.at} x2={g.at} y1={g.from} y2={g.to} />
        ) : (
          <line key={`y${g.at}`} y1={g.at} y2={g.at} x1={g.from} x2={g.to} />
        ),
      )}
    </svg>
  )
}
