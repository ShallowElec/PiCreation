import type { Dispatch, ReactNode, SetStateAction } from 'react'
import type { Draft, ModelPick } from '../../actions'
import type { Store } from '../../store'
import type { Rect } from '../camera'
import { EditTool } from '../EditLayer'
import { FrameBar } from '../FrameNode'
import { bounds, type Guide } from '../geometry'
import { DraftBar, NodeBar } from '../RecipeBar'
import { SelectionBar } from '../SelectionBar'
import type { FramePiece } from './FramesLayer'
import type { Picture } from './NodesLayer'

/** The bars under what is selected or drafted, the editing tools on the edited picture, and the snap guides. */
export function BarsLayer({
  store,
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
  picks,
  setPicks,
  runModels,
  editing,
  byId,
  guides,
  selected,
  hidden,
  soloFrame,
  membersOf,
  group,
  compare,
}: {
  store: Store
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
  picks: Record<string, ModelPick[]>
  setPicks: Dispatch<SetStateAction<Record<string, ModelPick[]>>>
  runModels(id: string, others: ModelPick[]): void
  editing: { node: string; step: string | null } | null
  byId: ReadonlyMap<string, Picture>
  /** What a dragged picture lines up with, while one is dragged. */
  guides: Guide[] | null
  selected: ReadonlySet<string>
  hidden: ReadonlyMap<string, string>
  /** The one selected frame, if what is selected is one frame. */
  soloFrame: FramePiece | undefined
  membersOf(id: string): string[]
  group(): void
  compare(): void
}) {
  const soloRect = solo && !depth && !draft ? rectOf(solo) : null
  const edited = editing ? byId.get(editing.node) : undefined
  // Several pictures selected: the bar under them acts on all of them.
  const multiple = [...selected].flatMap((id) => {
    const rect = byId.get(id)?.rect
    return rect && !hidden.has(id) ? [{ id, rect }] : []
  })
  const multipleBox = bounds(multiple.map((m) => m.rect))
  const quiet = still && !depth && !draft
  return (
    <>
      {draft && ghost && (
        <Anchor x={ghost.x} y={ghost.y + ghost.h} w={ghost.w}>
          <DraftBar store={store} draft={draft} change={changeDraft} create={finishDraft} cancel={cancelDraft} />
        </Anchor>
      )}
      {solo && soloRect && still && (
        <Anchor x={soloRect.x} y={soloRect.y + soloRect.h} w={soloRect.w}>
          <NodeBar
            key={solo}
            store={store}
            id={solo}
            tab={details.id === solo ? details.tab : null}
            onTab={(tab) => setDetails({ id: solo, tab })}
            onVariant={() => variant(solo)}
            onOpen={() => openDepth(solo)}
            onDraw={() => drawFrom(solo)}
            also={picks[solo] ?? []}
            setAlso={(also) => setPicks((p) => ({ ...p, [solo]: also }))}
            onModels={(others) => runModels(solo, others)}
          />
        </Anchor>
      )}
      {editing && edited && <EditTool store={store} id={editing.node} step={editing.step} rect={edited.rect} frame={edited.frame} />}
      {guides && <Guides guides={guides} />}
      {quiet && multiple.length >= 2 && multipleBox && (
        <Anchor x={multipleBox.x} y={multipleBox.y + multipleBox.h} w={0}>
          <SelectionBar store={store} items={multiple} onGroup={group} onCompare={compare} />
        </Anchor>
      )}
      {quiet && soloFrame && (
        <Anchor x={soloFrame.box.x} y={soloFrame.box.y + soloFrame.box.h} w={0}>
          <FrameBar store={store} id={soloFrame.node.id} f={soloFrame.f} members={membersOf(soloFrame.node.id)} />
        </Anchor>
      )}
    </>
  )
}

/** Holds a bar at (`x`, `y`) in the world, at the same size on screen at any zoom, under something `w` wide. */
function Anchor({ x, y, w, children }: { x: number; y: number; w: number; children: ReactNode }) {
  return (
    <div
      className="bar-anchor"
      style={{ transform: `translate(${x}px, ${y}px) scale(var(--inv))`, '--w': `${w}px` } as React.CSSProperties}
    >
      {children}
    </div>
  )
}

/** The lines that show what a dragged picture lined up with, a hairline at any zoom. */
function Guides({ guides }: { guides: Guide[] }) {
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
