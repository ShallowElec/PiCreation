/**
 * What the canvas shows of its wires as elements: the input ports down a card's left side, the popover of an empty
 * port, and the label in the middle of the wire hovered or selected. The wires themselves are drawn by `Wires`.
 */
import { modelBlocker, PROMPT, socketsFor, type Socket } from '@picreation/kernel/shared/image'
import type { MediaKind } from '@picreation/plugin-api'
import { roleHue } from '@picreation/kernel/shared/roles'
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { Models, Pick, Plus, Unlink } from '../icons'
import { useStore, type Store } from '../store'
import { toScreen, type Rect } from './camera'
import { EdgeChip } from './EdgeChip'
import type { DropZones } from './ImageNode'
import type { CardTiers } from './lod'
import type { View } from './view'
import { inputPort, portName, readInputs, type Wires } from './wires'

/** What a port is called, that a reference takes several, and that a text there gives the description. */
function PortTitle({ role }: { role: Socket }) {
  return (
    <>
      {portName[role]}
      {role === 'reference' && <small>可接多张</small>}
      {role === PROMPT && <small>接上后用它作描述</small>}
    </>
  )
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
        // Pressed, the port picks up the end of its last line, to take it to another port or off into empty canvas.
        <span key={role} className={className} style={style} data-edge-end={edges.at(-1)}>
          {portName[role][0]}
          {edges.length > 1 && <sup>{edges.length}</sup>}
          {tag}
        </span>
      )
    return (
      <button key={role} className={className} style={style} data-port-in={role} aria-label={`${portName[role]}：还没有连接`}>
        {portName[role][0]}
        {tag}
      </button>
    )
  })
}

/**
 * What clicking empty port `role` of the card on media `rect` opens, beside it on screen: add a picture to feed it, or
 * pick one on the canvas. A port the card's model cannot take says why (`blocker`) and offers to change the model.
 */
export function PortPopover({
  view,
  rect,
  role,
  blocker,
  add,
  pick,
  changeModel,
}: {
  view: View
  rect: Rect
  role: Socket
  blocker: string | null
  add(): void
  pick(): void
  changeModel(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Out of the world, so it keeps its size at any zoom; it follows the port by one transform each move of the camera.
  useLayoutEffect(() => {
    const place = () => {
      const at = toScreen(view.camera, inputPort(rect, role))
      if (ref.current) ref.current.style.transform = `translate(${at.x}px, ${at.y}px)`
    }
    place()
    return view.subscribe(place)
  }, [view, rect, role])
  return (
    <div ref={ref} className="port-pop">
      <div className="port-pop-card" role="dialog" aria-label={portName[role]} style={{ '--hue': roleHue[role] } as CSSProperties}>
        <div className="port-pop-title">
          <span className="role-dot" />
          <PortTitle role={role} />
        </div>
        {blocker ? (
          <>
            <p className="port-pop-why">{blocker}</p>
            <button className="port-pop-action" onClick={changeModel}>
              <Models />
              换模型
            </button>
          </>
        ) : (
          <>
            <p className="port-pop-empty">
              <Unlink />
              还没有连接
            </p>
            <div className="port-pop-actions">
              <button className="port-pop-action" onClick={add}>
                <Plus />
                {role === PROMPT ? '新建文本' : '添加'}
              </button>
              <button className="port-pop-action" onClick={pick}>
                <Pick />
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
            <EdgeChip store={store} id={id} role={line.role} to={line.to} x={0} y={0} />
          </div>
        )
      )
    })
}
