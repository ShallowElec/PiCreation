import type { ShownPrice } from '@picreation/kernel/shared/places'
import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { Draft, ModelPick } from '../../actions'
import type { Store } from '../../store'
import { EditTool } from '../EditLayer'
import { draftRect, type Guide } from '../geometry'
import type { NotMade } from '../hooks/useDraft'
import type { EditPage } from '../hooks/useEditPage'
import type { GestureState } from '../hooks/usePointerGestures'
import type { DropZones } from '../ImageNode'
import { DraftCard } from '../NodeCard'
import type { Picture } from './NodesLayer'

const ignore = () => undefined

/** The cards of the new picture being written and of those being made, the editing tools on the edited picture, and the snap guides. */
export function BarsLayer({
  store,
  draft,
  notMade,
  making = [],
  drop,
  takes,
  changeDraft,
  finishDraft,
  cancelDraft,
  leaveDraft,
  draftRun,
  editing,
  byId,
  gestures,
}: {
  store: Store
  draft: Draft | null
  notMade?: NotMade | undefined
  /** The new pictures the kernel is asked for, each a card as it was written until its picture stands in its place. */
  making?: readonly Draft[]
  drop: DropZones | null
  takes: string | null
  changeDraft(update: (d: Draft) => Draft): void
  finishDraft(start: boolean, others: ModelPick[], price?: ShownPrice): void
  cancelDraft(): void
  /** Escape in its description: the draft is left as a press away from it leaves it. */
  leaveDraft(): void
  /** Where the draft's card puts what its 生成 button does, for Ctrl+Enter. */
  draftRun?: RefObject<(() => void) | null>
  editing: EditPage | null
  byId: ReadonlyMap<string, Picture>
  /** The press going on, whose drag shows what the dragged pictures line up with. */
  gestures: GestureState
}) {
  const edited = editing ? byId.get(editing.node) : undefined
  return (
    <>
      {/* By its place, which a draft keeps, one asked for stays the card it was, and so does one written on again. */}
      {[...(draft ? [draft] : []), ...making].map((d) =>
        d === draft ? (
          <DraftCard
            key={`${d.at.x} ${d.at.y}`}
            store={store}
            draft={d}
            rect={draftRect(d)}
            drop={drop}
            takes={takes}
            notMade={notMade}
            change={changeDraft}
            create={finishDraft}
            cancel={cancelDraft}
            leave={leaveDraft}
            runKey={draftRun}
          />
        ) : (
          <DraftCard
            key={`${d.at.x} ${d.at.y}`}
            store={store}
            draft={d}
            rect={draftRect(d)}
            making
            change={ignore}
            create={ignore}
            cancel={ignore}
            leave={ignore}
          />
        ),
      )}
      {/* Held up to compare, or on a result pointed at in the panel, the picture shows without it. */}
      {editing && edited?.frame && !editing.look.held && !editing.look.peek && (
        <EditTool page={editing} rect={edited.rect} frame={edited.frame} />
      )}
      <Guides gestures={gestures} />
    </>
  )
}

/**
 * The lines that show what a dragged picture lined up with, a hairline at any zoom. Drawn into the page as they change,
 * outside React: a drag renders nothing until it is let go.
 */
function Guides({ gestures }: { gestures: GestureState }) {
  const svg = useRef<SVGSVGElement>(null)
  const { subscribe, gestureRef } = gestures
  useLayoutEffect(() => {
    let drawn: Guide[] = []
    const draw = () => {
      const g = gestureRef.current
      const guides = g?.kind === 'move' ? g.guides : []
      // A drag keeps the same guides while they do not change (usePointerGestures), so most moves draw nothing.
      if (guides === drawn || (!guides.length && !drawn.length)) return
      drawn = guides
      const lines = svg.current
      if (!lines) return
      lines.textContent = ''
      for (const guide of guides) lines.appendChild(guideLine(guide))
    }
    draw()
    return subscribe(draw)
  }, [subscribe, gestureRef])
  return <svg ref={svg} className="guides" width="1" height="1" aria-hidden="true" />
}

function guideLine({ axis, at, from, to }: Guide): SVGLineElement {
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
  const [along, across] = axis === 'x' ? ['y', 'x'] : ['x', 'y']
  for (const [name, value] of [
    [`${across}1`, at],
    [`${across}2`, at],
    [`${along}1`, from],
    [`${along}2`, to],
  ] as const)
    line.setAttribute(name, String(value))
  return line
}
