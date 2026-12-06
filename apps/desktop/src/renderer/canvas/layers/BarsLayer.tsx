import { useLayoutEffect, useRef } from 'react'
import type { Draft, ModelPick } from '../../actions'
import type { Store } from '../../store'
import type { Rect } from '../camera'
import { EditTool } from '../EditLayer'
import type { Guide } from '../geometry'
import type { GestureState } from '../hooks/usePointerGestures'
import { DraftCard } from '../NodeCard'
import type { Picture } from './NodesLayer'

/**
 * Over the pictures: the card of the new picture being written, the editing tools on the edited picture, and the snap
 * guides.
 */
export function BarsLayer({
  store,
  draft,
  ghost,
  changeDraft,
  finishDraft,
  cancelDraft,
  editing,
  byId,
  gestures,
}: {
  store: Store
  draft: Draft | null
  ghost: Rect | null
  changeDraft(update: (d: Draft) => Draft): void
  finishDraft(start: boolean, others: ModelPick[]): void
  cancelDraft(): void
  editing: { node: string; step: string | null; held: boolean } | null
  byId: ReadonlyMap<string, Picture>
  /** The press going on, whose drag shows what the dragged pictures line up with. */
  gestures: GestureState
}) {
  const edited = editing ? byId.get(editing.node) : undefined
  return (
    <>
      {draft && ghost && (
        <DraftCard store={store} draft={draft} rect={ghost} change={changeDraft} create={finishDraft} cancel={cancelDraft} />
      )}
      {/* Held up to compare, the picture shows without the tool that works on it. */}
      {editing && edited && !editing.held && (
        <EditTool store={store} id={editing.node} step={editing.step} rect={edited.rect} frame={edited.frame} />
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
