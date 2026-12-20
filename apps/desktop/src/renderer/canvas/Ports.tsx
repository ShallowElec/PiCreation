/**
 * What the canvas shows of its wires as elements: the input ports down a card's left side, the popover of an empty
 * port, and the label in the middle of the wire hovered or selected. The wires themselves are drawn by `Wires`.
 */
import { modelBlocker, PROMPT, socketsFor, type Socket } from '@picreation/kernel/shared/image'
import type { MediaKind } from '@picreation/plugin-api'
import { roleHue } from '@picreation/kernel/shared/roles'
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { Crosshair, Link, Models, Plus, Unlink } from '../icons'
import { useStore, type Store } from '../store'
import { inside } from './AddPanel'
import { toScreen, type Point, type Rect } from './camera'
import { EdgeChip } from './EdgeChip'
import type { DropZones } from './ImageNode'
import type { CardTiers } from './lod'
import type { View } from './view'
import { inputPort, portName, readInputs, type Wires } from './wires'

/** What a port is called, that a reference takes several, and that a snippet there joins the picture's prompt. */
function PortTitle({ role }: { role: Socket }) {
  return (
    <>
      {portName[role]}
      {role === 'reference' && <small>可接多张</small>}
      {role === PROMPT && <small>加进提示词</small>}
    </>
  )
}

/**
 * Where the name tag of `port` slides out as it shows: left of it, unless another card is drawn there, as a card feeding
 * it from close by is; then right, over the port's own card, rather than over a card it does not belong to.
 */
function placeTag(port: HTMLElement) {
  port.classList.remove('right')
  const tag = port.querySelector('.port2d-tag')?.getBoundingClientRect()
  if (!tag?.width) return
  const own = port.closest('.card2d')
  const y = tag.top + tag.height / 2
  const covered = [tag.left + 1, tag.left + tag.width / 2].some((x) =>
    document.elementsFromPoint(x, y).some((el) => {
      const card = el.closest('.card2d')
      return card !== null && card !== own
    }),
  )
  port.classList.toggle('right', covered)
}

/**
 * The input ports of a card making `output` with `model`, down the left side of its media, `h` world px tall. `wired`
 * has the lines into it (`inputsByNode`); `takes`, while a wire is drawn, the ports it may land on, which light up; `drop`
 * is the port a wire or file being dropped on the card snaps to. A port the model cannot take shows hollow, with why.
 */
export function InputPorts({
  store,
  model,
  output,
  h,
  wired,
  takes,
  drop,
}: {
  store: Store
  model: string
  output: MediaKind
  h: number
  wired: string
  takes: string | null
  drop: DropZones | null
}) {
  const ports = socketsFor(output)
  // One string, which a change to the backend that leaves the model's answers alone leaves equal, so the card is not drawn again.
  // Every model takes a description.
  const refused = useStore(store, (s) =>
    ports.map((r) => (r === PROMPT ? '' : (modelBlocker(s.backend, model, [r]) ?? ''))).join('\n'),
  ).split('\n')
  const inputs = readInputs(wired)
  const lit = takes?.split(' ') ?? []
  // A tag shows on hover, which placeTag follows as the pointer comes on, and while a wire or file snaps to its port,
  // which comes with no pointer over it, as the canvas holds the pointer through the drag; its new class list drops the
  // side a hover chose, too. So the port snapped to is placed each time the ports are drawn.
  const target = useRef<HTMLElement | null>(null)
  const aim = useCallback((port: HTMLElement | null) => {
    target.current = port
  }, [])
  useLayoutEffect(() => {
    if (target.current) placeTag(target.current)
  })
  return ports.map((role, i) => {
    const edges = inputs.get(role) ?? []
    const why = (drop?.zone === role && drop.blockers[role]) || refused[i]
    const centre = inputPort({ x: 0, y: 0, w: 0, h }, role)
    const className =
      `port2d${edges.length ? ' connected' : refused[i] ? ' refused' : ''}` +
      `${lit.includes(role) || (drop && !drop.blockers[role]) ? ' lit' : ''}${drop?.zone === role ? ' target' : ''}`
    const style = { left: centre.x - 12, top: centre.y - 12, '--hue': roleHue[role] } as CSSProperties
    const tag = (
      <span className="port2d-tag">
        <PortTitle role={role} />
        {why && <small className="why">{why}</small>}
      </span>
    )
    if (edges.length)
      return (
        // Pressed, the port picks up the end of its last line, to take it to another port or off into empty canvas. A
        // 参考 port takes more than one, so a click on it opens its popover, as an empty port's does.
        <span
          key={role}
          ref={drop?.zone === role ? aim : undefined}
          className={className}
          style={style}
          data-edge-end={edges.at(-1)}
          data-port-in={role === 'reference' ? role : undefined}
          onPointerEnter={(e) => placeTag(e.currentTarget)}
        >
          {portName[role][0]}
          {edges.length > 1 && <sup>{edges.length}</sup>}
          {tag}
        </span>
      )
    return (
      <button
        key={role}
        className={className}
        style={style}
        data-port-in={role}
        ref={drop?.zone === role ? aim : undefined}
        aria-label={`${portName[role]}：未连接`}
        onPointerEnter={(e) => placeTag(e.currentTarget)}
      >
        {portName[role][0]}
        {tag}
      </button>
    )
  })
}

/** Screen px between a port's centre and the near edge of its popover. */
const POP_GAP = 22

/**
 * Where the popover of the port at screen point `port` goes, as its top-left: left of the port, clear of the card, when
 * there is room there right of `from` (the edge of the tool rail, or of the canvas); else right of it, over the card;
 * moved in as far as it needs to stay inside `room`, the canvas on screen, as a context menu is.
 */
export function besidePort(port: Point, size: { w: number; h: number }, room: { w: number; h: number }, from: number): Point {
  const left = port.x - POP_GAP - size.w
  return inside({ x: left >= from ? left : port.x + POP_GAP, y: port.y - size.h / 2 }, size, room)
}

/**
 * What clicking port `role` of the card on media `rect` opens, beside it on screen: how many lines it has (`connected`),
 * and to add a picture to feed it, or pick one on the canvas, unless nothing there can feed it (`pickWhy`). A port the
 * card's model cannot take says why (`blocker`) and offers to change the model. A new picture's card, not made yet,
 * has nothing to add into and its own model chip in view: it gets neither `add` nor `changeModel`.
 */
export function PortPopover({
  view,
  rect,
  role,
  connected,
  blocker,
  pickWhy,
  add,
  pick,
  changeModel,
}: {
  view: View
  rect: Rect
  role: Socket
  connected: number
  blocker: string | null
  pickWhy: string | null
  add?: (() => void) | undefined
  pick(): void
  changeModel?: (() => void) | undefined
}) {
  const ref = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  // Out of the world, so it keeps its size at any zoom; it follows the port by one transform each move of the camera.
  // Its size and the rail's edge are read once: neither changes while it is open, and reading them on every move of
  // the camera would lay the page out each frame of a pan.
  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return
    const size = { w: card.offsetWidth, h: card.offsetHeight }
    // The canvas the popover is placed on, and the rail drawn over its left side.
    const canvas = ref.current?.offsetParent
    const rail = canvas?.ownerDocument.querySelector('.rail')?.getBoundingClientRect()
    const from = rail && canvas ? rail.right - canvas.getBoundingClientRect().left + 8 : 8
    const place = () => {
      const at = besidePort(toScreen(view.camera, inputPort(rect, role)), size, view.viewport, from)
      if (ref.current) ref.current.style.transform = `translate(${at.x}px, ${at.y}px)`
    }
    place()
    return view.subscribe(place)
  }, [view, rect, role])
  return (
    <div ref={ref} className="port-pop">
      <div
        ref={cardRef}
        className="port-pop-card"
        role="dialog"
        aria-label={portName[role]}
        style={{ '--hue': roleHue[role] } as CSSProperties}
      >
        <div className="port-pop-title">
          <span className="role-dot" />
          <PortTitle role={role} />
        </div>
        {blocker ? (
          <>
            <p className="port-pop-why">{blocker}</p>
            {changeModel && (
              <button className="port-pop-action" onClick={changeModel}>
                <Models />
                换模型
              </button>
            )}
          </>
        ) : (
          <>
            {connected ? (
              <p className="port-pop-empty">
                <Link />
                已连接
                <span className="port-pop-count">{connected}</span>
              </p>
            ) : (
              <p className="port-pop-empty">
                <Unlink />
                未连接
              </p>
            )}
            <div className="port-pop-actions">
              {add && (
                <button className="port-pop-action" onClick={add}>
                  <Plus />
                  {role === PROMPT ? '新建提示词片段' : '添加'}
                </button>
              )}
              {/* Greyed rather than gone, so it says why there is nothing to pick; aria-disabled keeps its tip in reach. */}
              <button
                className="port-pop-action"
                aria-disabled={pickWhy ? 'true' : undefined}
                data-tip={pickWhy ?? undefined}
                onClick={pickWhy ? undefined : pick}
              >
                <Crosshair />
                从画布选
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * What the canvas is doing while a port picks what feeds it, along its top: a crosshair alone says nothing, and a finger
 * has neither the pointer's crosshair nor Escape to end it.
 */
export function PickBanner({ role, cancel }: { role: Socket; cancel(): void }) {
  return (
    <div className="pick-banner" role="status" style={{ '--hue': roleHue[role] } as CSSProperties}>
      <Crosshair />
      <span>
        点选{role === PROMPT ? '一个提示词片段' : '一张图'}连到「{portName[role]}」
      </span>
      <button className="pick-banner-cancel" onClick={cancel}>
        取消
      </button>
    </div>
  )
}

/**
 * The labels in the middle of the wire selected and the wire hovered, over the canvas: each changes its wire's role or
 * strength or takes it away. `Wires` keeps them at the middles; pressing one selects its wire, so
 * it stays while its menu is open.
 */
export function WireLabels({ store, wires, tiers, select }: { store: Store; wires: Wires; tiers: CardTiers; select(id: string): void }) {
  const subscribe = useCallback(
    (listener: () => void) => {
      const off = [wires.subscribe(listener), tiers.subscribe(listener)]
      return () => off.forEach((stop) => stop())
    },
    [wires, tiers],
  )
  const shown = useSyncExternalStore(subscribe, () => wires.labelled())
  return shown
    .split(' ')
    .filter(Boolean)
    .map((id) => {
      const line = wires.line(id)
      return (
        line && (
          <div key={id} className="wire-label" ref={(el) => wires.label(id, el)} onPointerDown={() => select(id)}>
            <EdgeChip store={store} id={id} x={0} y={0} />
          </div>
        )
      )
    })
}
