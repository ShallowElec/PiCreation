import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Draft, ModelPick } from '../../actions'
import type { Store } from '../../store'
import type { Rect } from '../camera'
import { EditTool } from '../EditLayer'
import { barSide } from '../geometry'
import { useGuides, type GestureState } from '../hooks/usePointerGestures'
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
