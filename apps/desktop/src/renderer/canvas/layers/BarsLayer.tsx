import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Draft, ModelPick } from '../../actions'
import type { Store } from '../../store'
import type { Rect } from '../camera'
import { EditTool } from '../EditLayer'
import { barSide, type Guide } from '../geometry'
import type { GestureState } from '../hooks/usePointerGestures'
import { DraftBar } from '../RecipeBar'
import { useView, type View } from '../view'
import type { Picture } from './NodesLayer'

/** The bar of the new picture being written, the editing tools on the edited picture, and the snap guides. */
export function BarsLayer({
  store,
  view,
  draft,
  ghost,
  changeDraft,
  finishDraft,
  cancelDraft,
  dock,
  editing,
  byId,
  hidden,
  gestures,
}: {
  store: Store
  view: View
  draft: Draft | null
  ghost: Rect | null
  changeDraft(update: (d: Draft) => Draft): void
  finishDraft(start: boolean, others: ModelPick[]): void
  cancelDraft(): void
  /** On a phone, where the new picture's bar goes instead of under it: a strip along the screen's bottom. */
  dock: HTMLElement | null
  editing: { node: string; step: string | null; held: boolean } | null
  byId: ReadonlyMap<string, Picture>
  hidden: ReadonlyMap<string, string>
  /** The press going on, whose drag shows what the dragged pictures line up with. */
  gestures: GestureState
}) {
  const edited = editing ? byId.get(editing.node) : undefined
  const bar = draft && <DraftBar store={store} draft={draft} change={changeDraft} create={finishDraft} cancel={cancelDraft} />
  return (
    <>
      {bar &&
        ghost &&
        (dock ? (
          createPortal(bar, dock)
        ) : (
          <RecipeAnchor view={view} rect={ghost} others={[...byId.values()].flatMap((i) => (hidden.has(i.node.id) ? [] : [i.rect]))}>
            {bar}
          </RecipeAnchor>
        ))}
      {/* Held up to compare, the picture shows without the tool that works on it. */}
      {editing && edited && !editing.held && (
        <EditTool store={store} id={editing.node} step={editing.step} rect={edited.rect} frame={edited.frame} />
      )}
      <Guides gestures={gestures} />
    </>
  )
}

/** The gap, in px on screen, between the new picture and its bar, as shell.css spaces them (.recipe-anchor). */
const BAR_GAP = 12

/**
 * Holds the new picture's bar centred on its place `rect`, below it, or above it where below it would cover more of the
 * `others` (`barSide`). The bar is measured once laid out and again whenever its size changes; an anchor holds one bar,
 * its first child, for as long as it is mounted.
 */
function RecipeAnchor({ view, rect, others, children }: { view: View; rect: Rect; others: Rect[]; children: ReactNode }) {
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
  // The bar keeps its size on screen, so in the world it is as much bigger as the camera is further out.
  const side = size ? barSide(rect, { w: size.w / zoom, h: size.h / zoom, gap: BAR_GAP / zoom }, others) : 'below'
  return (
    <div
      ref={root}
      className="bar-anchor recipe-anchor"
      data-side={side}
      style={
        {
          transform: `translate(${rect.x + rect.w / 2}px, ${side === 'below' ? rect.y + rect.h : rect.y}px) scale(var(--inv))`,
          '--w': `${rect.w}px`,
        } as CSSProperties
      }
    >
      {children}
    </div>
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
