/**
 * What the canvas shows of its wires as elements: the input ports down a card's left side, the popover of an empty
 * port, and the label in the middle of the wire hovered or selected. The wires themselves are drawn by `Wires`.
 */
import {
  inputIssue,
  inputSlot,
  modelBlocker,
  modelInputs,
  PROMPT,
  socketsFor,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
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
import { inputPort, portName, portNote, readInputs, type Wires } from './wires'

/** What a picture does with what comes in at `role`, avoiding redraw phrasing when `init` is an instruction-edit 原图. */
function roleNote(role: Socket, name?: string): string {
  if (role === 'init' && name === '原图') return '按指令编辑这张图'
  return portNote[role]
}

/** What a port is called, what the picture does with what comes in there, and its cap when the model declares one. */
function PortTitle({ role, name, max }: { role: Socket; name?: string | undefined; max?: number | undefined }) {
  return (
    <>
      {name ?? portName[role]}
      <small>{roleNote(role, name)}</small>
      {max !== undefined && max > 1 && <small>最多 {max} 张</small>}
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
 * The real connected anchors down a card's left side and, while a wire or file is dragged, the named drop zones the
 * card's model actually takes. At rest no empty circles hang off the card: optional and required entries live in the
 * card's own input row (CardInputs). Connected anchors that conflict with the current model stay visible as warnings.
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
  const backend = useStore(store, (s) => s.backend)
  const inputs = readInputs(wired)
  const knownModel = backend.models.some((m) => m.id === model)
  const spec = modelInputs(backend, model, output)
  const lit = takes ? takes.split(' ').filter(Boolean) : []
  const ordered: Socket[] = [...socketsFor(output), ...[...inputs.keys()].filter((role) => !socketsFor(output).includes(role))]
  const allRoles: Socket[] = [...inputs.entries()].flatMap(([role, edges]) => edges.map(() => role))
  const totalImages = allRoles.filter((role) => role !== PROMPT).length
  const slotCounts = new Map<Role, number>()
  for (const [role, edges] of inputs) {
    if (role === PROMPT) continue
    const slot = inputSlot(backend, model, spec, role)
    if (slot) slotCounts.set(slot.role, (slotCounts.get(slot.role) ?? 0) + edges.length)
  }
  const overallIssue = knownModel ? inputIssue(backend, model, output, allRoles) : null
  const target = useRef<HTMLElement | null>(null)
  const aim = useCallback((port: HTMLElement | null) => {
    target.current = port
  }, [])
  useLayoutEffect(() => {
    if (target.current) placeTag(target.current)
  })

  const connected = ordered.flatMap((role) => {
    const edges = inputs.get(role) ?? []
    if (!edges.length) return []
    const entry = role === PROMPT ? undefined : inputSlot(backend, model, spec, role)
    const name = entry?.name ?? portName[role]
    const slotCount = entry ? (slotCounts.get(entry.role) ?? edges.length) : edges.length
    const invalid =
      knownModel &&
      (role === PROMPT
        ? !spec.prompt
        : !entry || (entry.max !== undefined && slotCount > entry.max) || (spec.maxImages !== undefined && totalImages > spec.maxImages))
    const why =
      (drop?.zone === role && drop.blockers[role]) ||
      (invalid
        ? role === PROMPT
          ? '当前工作流不接收提示词'
          : !entry
            ? (modelBlocker(backend, model, [role]) ?? `当前模型不支持${portName[role]}`)
            : entry.max !== undefined && slotCount > entry.max
              ? `最多添加 ${entry.max} 张${entry.name}`
              : (overallIssue ?? `最多添加 ${spec.maxImages} 张图片`)
        : '')
    const canAddMore =
      knownModel &&
      role !== PROMPT &&
      !invalid &&
      entry !== undefined &&
      (entry.max === undefined ? entry.role === 'reference' : slotCount < entry.max) &&
      (spec.maxImages === undefined || totalImages < spec.maxImages)
    const centre = inputPort({ x: 0, y: 0, w: 0, h }, role)
    const className =
      `port2d connected${invalid ? ' invalid' : ''}` +
      `${lit.includes(role) || (drop && !drop.blockers[role]) ? ' lit' : ''}${drop?.zone === role && !drop.choose ? ' target' : ''}`
    const style = { left: centre.x - 12, top: centre.y - 12, '--hue': roleHue[role] } as CSSProperties
    return [
      <span
        key={role}
        ref={drop?.zone === role ? aim : undefined}
        className={className}
        style={style}
        data-edge-end={edges.at(-1)}
        data-port-in={canAddMore ? entry.role : undefined}
        aria-label={invalid ? `${name}：${why}` : `${name}：已连接 ${edges.length}`}
        onPointerEnter={(e) => placeTag(e.currentTarget)}
      >
        {name[0]}
        {edges.length > 1 && <sup>{edges.length}</sup>}
        <span className="port2d-tag">
          <PortTitle role={role} name={name} max={entry?.max} />
          {why && <small className="why">{why}</small>}
        </span>
      </span>,
    ]
  })

  if (takes === null && drop === null) return connected

  const draggingPrompt = (takes !== null && lit.length > 0 && lit.every((r) => r === PROMPT)) || (drop?.zone === PROMPT && lit.length === 0)
  const zones: { role: Socket; name: string; hint: string; blocked: string | null }[] = []
  let refusedReason: string | null = null

  if (draggingPrompt) {
    if (spec.prompt && (takes === null || lit.includes(PROMPT))) {
      const hasPrompt = (inputs.get(PROMPT)?.length ?? 0) > 0
      zones.push({
        role: PROMPT,
        name: hasPrompt ? '替换提示词片段' : '加入提示词',
        hint: '',
        blocked: drop?.blockers[PROMPT] ?? null,
      })
    } else if (drop !== null) {
      refusedReason = drop.blockers[PROMPT] ?? '当前工作流不接收提示词'
    }
  } else {
    const candidates = spec.images.filter((img) => (takes !== null ? lit.includes(img.role) : !drop?.blockers[img.role]))
    for (const img of candidates) {
      const count = slotCounts.get(img.role) ?? 0
      const replaces = img.max === 1 && count >= 1
      const hint = replaces ? '将替换现有连接' : img.max !== undefined ? `${count}/${img.max}` : count > 0 ? `已有 ${count} 张` : ''
      zones.push({
        role: img.role,
        name: replaces ? `替换${img.name}` : `作为${img.name}`,
        hint,
        blocked: drop?.blockers[img.role] ?? null,
      })
    }
    if (!zones.length && drop !== null) {
      refusedReason = drop.blockers[drop.zone] ?? '当前模型不支持图片输入'
    }
  }

  const renderZone = (z: { role: Socket; name: string; hint: string; blocked: string | null }) => (
    <div
      key={z.role}
      className={`drop-zone${drop?.zone === z.role && !drop.choose ? ' target' : ''}${z.blocked ? ' refused' : ''}`}
      style={{ '--hue': roleHue[z.role] } as CSSProperties}
      data-port-in={z.role}
    >
      <span className="role-dot" />
      <span className="drop-zone-name">{z.name}</span>
      {z.hint && <small>{z.hint}</small>}
      {z.blocked && <small className="why">{z.blocked}</small>}
    </div>
  )

  return (
    <>
      {connected}
      {drop !== null ? (
        <div className={`card2d-drop-zones${zones.length > 1 ? ' multi' : ''}`} style={{ height: h }}>
          {zones.length === 1 ? (
            renderZone(zones[0]!)
          ) : zones.length > 1 ? (
            <>
              <div className="drop-zone-row">{renderZone(zones[0]!)}</div>
              <div className="drop-zone-ask">松手选择用途</div>
              <div className="drop-zone-row">{zones.slice(1).map(renderZone)}</div>
            </>
          ) : (
            refusedReason && (
              <div className="drop-zone-refused" role="status">
                {refusedReason}
              </div>
            )
          )}
        </div>
      ) : (
        zones.length > 0 && (
          <div className="card2d-drop-pills" style={{ top: h / 2 }}>
            {zones.map((z) => (
              <span key={z.role} className="drop-pill lit" style={{ '--hue': roleHue[z.role] } as CSSProperties} data-port-in={z.role}>
                <span className="role-dot" />
                <span>{z.name}</span>
              </span>
            ))}
          </div>
        )
      )}
    </>
  )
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
  name,
  max,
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
  name?: string | undefined
  max?: number | undefined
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
        aria-label={name ?? portName[role]}
        style={{ '--hue': roleHue[role] } as CSSProperties}
      >
        <div className="port-pop-title">
          <span className="role-dot" />
          <PortTitle role={role} name={name} max={max} />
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
export function PickBanner({ role, name, cancel }: { role: Socket; name?: string | undefined; cancel(): void }) {
  return (
    <div className="pick-banner" role="status" style={{ '--hue': roleHue[role] } as CSSProperties}>
      <Crosshair />
      <span>
        点选{role === PROMPT ? '一个提示词片段' : '一张图'}连到「{name ?? portName[role]}」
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
