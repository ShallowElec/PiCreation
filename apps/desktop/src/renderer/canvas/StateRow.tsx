/**
 * The states of a picture in a row: 原图, the picture as made, then each edit step with what it made of the one before. On
 * the picture's page a press looks at a state; in the panel of a picture selected on the canvas it opens the page there,
 * and how far a run is, the picture's card says.
 * Under a card stands what was done: the words asked of that step, else its tool's name.
 * A card's ⋯ turns its step off, moves or removes it, and a drag moves it too, each one undo step. 全部更新 stands at the
 * end only while something is out of date, and keeps its place through a run.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { previewUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import { currentResult, readImage, remakesSame, type ImageParams } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { failedStep, staleSteps, stepsOf, type Size, type Step } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { Again, Back, Eye, More, Off, Trash } from '../icons'
import { motionOff } from '../motion'
import { useEditSteps } from '../registry'
import { holds, lostStep, ordersAgain, useStore, type Store } from '../store'
import { ORDERS_AGAIN, stateTip } from '../ui/labels'
import { useStopped } from './CardControls'
import { IconMenu, MenuAction } from './controls'
import { cropRatio, turnOf, turns, type Crop } from './CropTool'
import { changedSince, recipeFieldOf } from './differences'
import { frames, inputSize, useStepChecks, type FrameLink, type StepChecks, type StepKinds } from './EditLayer'
import type { StepDef } from './editPage'
import { stepIcon } from './EditRail'
import type { EditPage } from './hooks/useEditPage'
import { aboutSeconds, priceText, priceTip, useStepsPrice, WaitAgain } from './RecipeBar'
import { padRatio, type Sides } from './StepForm'
import { blockerWords, isBusy, queuedSteps, runningStep, stepBadge, stepName } from './stepState'

/** How far, in px, a card has to be dragged before it moves; less is a press that chooses it. */
const DRAG_SLOP = 4

/**
 * How long, in ms, something is out of date before 全部更新 comes. The step a press of the page's button makes is for as
 * long as its run takes to begin, and the button would come and go with it.
 */
const SETTLED_MS = 300

/** Step `id` of `steps` one place earlier (-1) or later (1); null when it is already first or last, or not there. */
export function moveStep(steps: readonly Step[], id: string, by: -1 | 1): Step[] | null {
  const i = steps.findIndex((s) => s.id === id)
  const j = i + by
  if (i < 0 || j < 0 || j >= steps.length) return null
  const next = [...steps]
  ;[next[i], next[j]] = [next[j]!, next[i]!]
  return next
}

/**
 * The order of the row's cards, as indices into it, with card `from` dragged to `x`: it goes after every other card
 * whose middle (`middles`, in the same units as `x`) lies left of it.
 */
export function dropOrder(middles: readonly number[], from: number, x: number): number[] {
  const others = middles.flatMap((_, i) => (i === from ? [] : [i]))
  const at = others.filter((i) => middles[i]! < x).length
  return [...others.slice(0, at), from, ...others.slice(at)]
}

/** The order of a picture's steps, as one string. */
const orderOf = (steps: readonly Step[]): string => JSON.stringify(steps.map((s) => s.id))

/**
 * A card being dragged along the row. `ids` is the order of the steps when it started, so the drag ends once the order
 * it dropped is in the document; `middles` are the cards' middles on screen then, which the others slide between.
 */
export interface Drag {
  ids: string
  from: number
  dx: number
  order: number[]
  middles: number[]
  /** Let go: the cards glide into their places, the new order on its way or the old one kept. */
  dropped: boolean
}

/**
 * Where card `i` stands, in px from its place, during `drag`: the dragged one under the pointer, the others in their
 * new places.
 */
export function cardShift(drag: Drag | null, i: number): number | undefined {
  if (!drag) return undefined
  const to = drag.middles[drag.order.indexOf(i)] ?? 0
  const from = drag.middles[i] ?? 0
  return i === drag.from && !drag.dropped ? drag.dx : to - from
}

/**
 * Drag `last` as it settles once let go (`drop`) or cancelled: the order to send, null when nothing changed, and the
 * cards gliding to their places, the new ones or, with nothing to send, their own.
 */
export function letGo(last: Drag, drop: boolean): { drag: Drag; order: number[] | null } {
  const moved = drop && last.order.some((i, k) => i !== k)
  return moved
    ? { drag: { ...last, dropped: true }, order: last.order }
    : { drag: { ...last, order: last.order.map((_, k) => k), dropped: true }, order: null }
}

/** Dragging the cards of the steps `steps` of picture `id` in the row `row`: what is dragged, and the press that starts it. */
function useStepDrag(store: Store, id: string, steps: readonly Step[], row: React.RefObject<HTMLElement | null>) {
  const [dragState, setDrag] = useState<Drag | null>(null)
  // A drop's new order replaces the one the drag started from; from then on the cards stand in their places themselves.
  const drag = dragState && dragState.ids === orderOf(steps) ? dragState : null
  /** The steps as last rendered: a drop reorders them as they are then, with any change made while it was dragged. */
  const latest = useRef(steps)
  latest.current = steps
  /** The press on a card moved it, so the click that ends the press does not choose it. */
  const dragged = useRef(false)
  const start = (from: number) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    const el = e.currentTarget
    const cards = [...(row.current?.querySelectorAll<HTMLElement>('.state-card[data-step]') ?? [])]
    const middles = cards.map((c) => {
      const box = c.getBoundingClientRect()
      return box.left + box.width / 2
    })
    const ids = orderOf(steps)
    const x0 = e.clientX
    let now: Drag | null = null
    dragged.current = false
    el.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) => {
      const dx = m.clientX - x0
      if (!now && Math.abs(dx) < DRAG_SLOP) return
      now = { ids, from, dx, order: dropOrder(middles, from, (middles[from] ?? 0) + dx), middles, dropped: false }
      dragged.current = true
      setDrag(now)
    }
    const end = (drop: boolean) => () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      const last = now
      const steps = latest.current
      if (!last) return
      // Reordered by someone else meanwhile: the cards already stand in that order, which the one dropped would undo.
      if (orderOf(steps) !== ids) {
        setDrag(null)
        return
      }
      const { drag: settling, order } = letGo(last, drop)
      setDrag(settling)
      const settled = () => setDrag((d) => (d === settling ? null : d))
      if (order) {
        // One command for the whole move, so one undo puts the cards back. If it fails, the cards go back to their places.
        act.setSteps(
          store,
          id,
          order.map((i) => steps[i]!),
        )
        settled()
        return
      }
      // Nothing to send: the drag ends once the dragged card is back in its place. The others were there or glide back
      // with it, in the same time; with motion off, or a card that never left, nothing glides.
      const card = el.closest<HTMLElement>('.state-card')
      if (!card || last.dx === 0 || motionOff()) {
        settled()
        return
      }
      const arrived = (t: TransitionEvent) => {
        if (t.target !== card || t.propertyName !== 'transform') return
        card.removeEventListener('transitionend', arrived)
        card.removeEventListener('transitioncancel', arrived)
        settled()
      }
      card.addEventListener('transitionend', arrived)
      card.addEventListener('transitioncancel', arrived)
    }
    const up = end(true)
    const cancel = end(false)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel)
  }
  /** Whether the click now ending a press ends a drag instead; asked once. */
  const moved = () => {
    const was = dragged.current
    dragged.current = false
    return was
  }
  return { drag, start, moved }
}

/**
 * What the card of step `step`, of kind `c`, says of it: its words (`says`), after its tool's name `name` where it is
 * told whole; without any that name alone, with the ratio it cut or widened a picture of `size` to, or the amount picked,
 * such as 放大 2×. Its other settings are how it was done, not what.
 */
function called(name: string, { data }: StepDef, { settings }: Step, size: Size | null): { name: string; says?: string } {
  const fields = Object.entries(data.settings).map(([key, field]) => ({ field, value: settings[key] }))
  for (const { field, value } of fields)
    if (field.type === 'text' && typeof value === 'string' && value.trim()) return { name, says: value.trim() }
  const amounts = fields.map(({ field, value }) => {
    if (field.type === 'crop') return size && cropRatio(value as Crop | null, size, turnOf(data.settings, settings))
    if (field.type === 'pad') return size && value ? padRatio(value as Sides, size) : null
    // The degrees of a turn are no size.
    return field.type === 'choice' && typeof value === 'number' && !turns(data.settings)
      ? field.options.find((o) => o.value === value)?.title
      : null
  })
  return { name: [name, amounts.find(Boolean)].filter(Boolean).join(' ') }
}

/** The draft follows the last enabled step before it. Its number counts the cards, including disabled ones. */
export function stepContext(page: EditPage, links: FrameLink[], kinds: StepKinds): string {
  const at = links.findIndex((l) => l.step.id === page.link?.step.id)
  if (page.own) return `第 ${at + 1} 步`
  let i = at - 1
  while (i >= 0 && !links[i]!.step.on) i--
  if (i < 0) return '基于原图'
  const { step } = links[i]!
  const c = kinds.get(step.kind)
  const name = c ? called(c.data.name, c, step, inputSize(links, page.checks.checks, step.id)).name : stepName(kinds, step.kind)
  return `基于 ${String(i + 1).padStart(2, '0')} · ${name}`
}

export function StateRow({
  store,
  id,
  ...props
}: {
  store: Store
  id: string
  /** On the canvas a press opens the picture. On its page it selects a step and leaves the tool in hand. */
  open?: ((step: string | null) => void) | undefined
  page?: EditPage
}) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = readImage(node)
  return p ? <States store={store} id={id} p={p} {...props} /> : null
}

function States({ store, id, p, page, open = page?.do.look }: Parameters<typeof StateRow>[0] & { p: ImageParams }) {
  const chosen = page?.at.card
  const draft = page && !page.own && page.c?.data.name
  const run = useStore(store, (s) => s.runs.get(id))
  const same = useStore(store, (s) => remakesSame(s.doc, id))
  // That the recipe or an input changed is said of 原图 alone, which 重新生成 makes again: its steps stand as they did.
  const changed = useStore(store, (s) => changedSince(s.doc, id, recipeFieldOf(s.backend.models, s.contributions.entries)))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const kinds = useEditSteps(store)
  const { checks } = useStepChecks(store, id, p, kinds)
  const steps = stepsOf(p)
  const { links } = frames(p)
  const preview = run?.state === 'running' && run.preview ? previewUrl(id, run.preview) : undefined
  const [running, queued, failed] = [runningStep(run), queuedSteps(links, run, same), failedStep(links, run)]
  const row = useRef<HTMLDivElement>(null)
  const { drag, start, moved } = useStepDrag(store, id, steps, row)
  const change = (next: Step[] | null) => next && act.setSteps(store, id, next)
  const base = currentResult(p)
  const making = run?.state === 'running' && run.kind === 'generate' && !run.step
  const unmade = run?.state === 'failed' && run.kind === 'generate' && !run.interrupted
  return (
    <div className="states">
      <div ref={row} className={`states-cards${drag ? ' dragging' : ''}`} role="list" aria-label="编辑步骤">
        <StateCard
          name="原图"
          still={base && stillOf(base)}
          preview={making ? preview : undefined}
          chosen={chosen === null}
          badge={
            making
              ? { text: page ? `${Math.round(run.progress * 100)}%` : '生成中' }
              : unmade
                ? { text: '失败', tone: 'danger', tip: stateTip('失败', run.message) }
                : changed
                  ? { text: '已改动', tip: stateTip('已改动', changed) }
                  : null
          }
          onOpen={open && (() => open(null))}
        />
        {links.map((l, i) => {
          const { step } = l
          const c = kinds.get(step.kind)
          const making = running === step.id
          const badge = stepBadge(
            l,
            checks.get(step.id),
            making ? run : undefined,
            failed?.step === step.id ? failed : undefined,
            queued.has(step.id),
          )
          return (
            <StateCard
              key={step.id}
              step={step}
              icon={c && stepIcon(c)}
              {...(c ? called(c.data.name, c, step, inputSize(links, checks, step.id)) : { name: stepName(kinds, step.kind) })}
              still={stillFor(l)}
              preview={making ? preview : undefined}
              waits={!l.used}
              chosen={chosen === step.id}
              badge={badge && making && !page ? { ...badge, text: '生成中' } : badge}
              shift={cardShift(drag, i)}
              lifted={drag?.from === i && !drag.dropped}
              onOpen={open && (() => moved() || open(step.id))}
              {...(mayEdit && {
                onDragStart: start(i),
                menu: (close: () => void) => {
                  const pick = (next: Step[] | null) => () => {
                    close()
                    change(next)
                  }
                  const [earlier, later] = [moveStep(steps, step.id, -1), moveStep(steps, step.id, 1)]
                  return (
                    <>
                      <MenuAction
                        icon={step.on ? <Off /> : <Eye />}
                        label={step.on ? '停用' : '启用'}
                        onPick={pick(steps.map((s) => (s.id === step.id ? { ...s, on: !s.on } : s)))}
                      />
                      {earlier && <MenuAction icon={<Back />} label="前移" onPick={pick(earlier)} />}
                      {later && <MenuAction icon={<Later />} label="后移" onPick={pick(later)} />}
                      <MenuAction icon={<Trash />} label="移除" onPick={pick(steps.filter((s) => s.id !== step.id))} />
                    </>
                  )
                },
              })}
            />
          )
        })}
      </div>
      {draft && (
        <div className="state-draft">
          <span>{draft}</span>
          <small>草稿</small>
        </div>
      )}
      <UpdateAll store={store} id={id} links={links} checks={checks} run={run} update={page?.do.update} />
    </div>
  )
}

/** 后移 is 前移's chevron turned over. */
const Later = () => (
  <span className="state-later">
    <Back />
  </span>
)

/** What a step's card shows: the result in use, else the last it made of another picture, else the picture it waits to change. */
function stillFor({ used, output, in: input }: FrameLink): string | undefined {
  const made = used ?? output ?? input
  return made && stillOf(made)
}

function StateCard({
  step,
  icon,
  name,
  says,
  still,
  preview,
  waits,
  chosen,
  badge,
  shift,
  lifted,
  onOpen,
  onDragStart,
  menu,
}: {
  /** The step it stands for; none for the picture as made. */
  step?: Step
  /** Its tool's icon, before what the card says. */
  icon?: React.ReactNode
  name: string
  /** Its words, which the card says instead of its name. */
  says?: string
  still: string | undefined
  /** While it is being made, how it looks so far. */
  preview: string | undefined
  /** It has made nothing of the picture it reads yet. */
  waits?: boolean
  chosen: boolean
  badge: { text: string; tone?: string; tip?: string } | null
  /** How far, in px, the card stands from its place while a card is dragged. */
  shift?: number | undefined
  /** It is the card being dragged. */
  lifted?: boolean
  onOpen: (() => void) | undefined
  onDragStart?: (e: React.PointerEvent<HTMLElement>) => void
  menu?: (close: () => void) => React.ReactNode
}) {
  const off = step?.on === false
  // The card cuts long words short: whoever points at it or has it read out gets them whole, with the tool's name.
  const whole = says ? `${name}：${says}` : name
  const card = useRef<HTMLDivElement>(null)
  // The row alone scrolls: `scrollIntoView` to the middle would move whatever around it can. A row that gets another width
  // has another middle.
  useEffect(() => {
    const [at, row] = [card.current, card.current?.parentElement]
    if (!chosen || !at || !row) return
    // It tells the width it finds, too.
    const sized = new ResizeObserver(() => row.scrollTo({ left: at.offsetLeft - (row.clientWidth - at.offsetWidth) / 2 }))
    sized.observe(row)
    return () => sized.disconnect()
  }, [chosen])
  return (
    <div
      ref={card}
      className={`state-card${chosen ? ' on' : ''}${off ? ' off' : ''}${waits ? ' waits' : ''}${lifted ? ' lifted' : ''}`}
      data-step={step?.id}
      role="listitem"
      style={shift === undefined ? undefined : ({ transform: `translateX(${shift}px)` } as CSSProperties)}
    >
      <button
        className="state-open"
        disabled={!onOpen}
        aria-label={[badge?.text, whole].filter(Boolean).join(' ')}
        aria-current={chosen || undefined}
        data-tip={[says && whole, badge?.tip].filter(Boolean).join('\n') || undefined}
        aria-description={badge?.tip}
        onClick={onOpen}
        onPointerDown={onDragStart}
      >
        <span className="state-face">
          {(preview ?? still) && <img src={preview ?? thumbUrl(still!)} alt="" draggable={false} />}
          {off ? (
            <span className="state-off" role="img" aria-label="已停用">
              <Off />
            </span>
          ) : (
            badge && (
              <span className={`state-tag${badge.tone === 'danger' ? ' bad' : ''}`}>
                {badge.text === '待更新' && <Again />}
                {badge.text}
              </span>
            )
          )}
        </span>
        <span className="state-name">
          {icon}
          <span>{says ?? name}</span>
        </span>
      </button>
      {menu && (
        <IconMenu label="更多" icon={<More />}>
          {menu}
        </IconMenu>
      )}
    </div>
  )
}

/**
 * 全部更新: runs every step out of date, up to the first that cannot run, with what that takes and costs; while one of them
 * has a job at its platform that was lost, it waits for that instead, as another would be paid for again. While the
 * picture runs, and for a moment after its run was stopped, so that a second press of the stop starts nothing, it stands
 * where it stood before, off and as it read, so the cards beside it do not move.
 */
function UpdateAll({
  store,
  id,
  links,
  checks,
  run,
  update = (shown) => act.runSteps(store, id, undefined, { shown }),
}: {
  store: Store
  id: string
  links: FrameLink[]
  checks: StepChecks['checks']
  run: RunState | undefined
  update: EditPage['do']['update'] | undefined
}) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const stopped = useStopped(store, id)
  const kinds = useEditSteps(store)
  const stale = staleSteps(links)
  const lost = useStore(store, (s) => lostStep(s, id, stale))
  const stop = stale.findIndex((l) => checks.get(l.step.id)?.blocker)
  const price = useStepsPrice(
    store,
    (stop > 0 ? stale.slice(0, stop) : stale).map((l) => checks.get(l.step.id)),
  )
  const again = useStore(store, (s) => ordersAgain(s, run)) && run?.kind === 'steps'
  const held = isBusy(run) || stopped !== null
  const due = mayRun && stale.length > 0
  const [stands, setStands] = useState(due)
  useEffect(() => {
    if (held) return
    const timer = setTimeout(() => setStands(due), SETTLED_MS)
    return () => clearTimeout(timer)
  }, [due, held])
  const now = {
    time: price?.seconds !== undefined && aboutSeconds(price.seconds),
    price: price && priceText(price),
    tip: [price && priceTip(price), again && ORDERS_AGAIN].filter(Boolean).join('\n'),
  }
  const read = useRef(now)
  if (!held) read.current = now
  if (!stands || !(due || held)) return null
  if (lost && !held) return <WaitAgain lost={lost} look="states-update" />
  const said = read.current
  const blocked = held || stop < 0 ? undefined : blockerWords(checks.get(stale[stop]!.step.id))?.tip
  // A run that stops short of the steps that wait says where, so that what it makes is not taken for all of them.
  const tip = [blocked && `「${stepName(kinds, stale[stop]!.step.kind)}」${blocked}`, said.tip].filter(Boolean).join('\n') || undefined
  const off = held || stop === 0
  return (
    <button
      className="states-update"
      aria-disabled={off || undefined}
      data-tip={tip}
      aria-description={tip}
      // At the price the person pressed: one that comes while their changes are stored was never shown to them.
      onClick={() => !off && void update(price?.places)}
    >
      <Again />
      全部更新
      {said.time && <small className="spare">{said.time}</small>}
      {said.price && <small className={said.price === '免费' ? 'spare' : undefined}>{said.price}</small>}
    </button>
  )
}
