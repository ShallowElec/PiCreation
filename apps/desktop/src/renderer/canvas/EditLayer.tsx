/**
 * The third layer: one picture, edited on its own. The camera has pushed into the picture until it fills the window
 * above the timeline; the rest of the canvas has faded. Along the bottom, the timeline: the picture as it was made,
 * then each edit step left to right, each card showing its result. The steps are those plugins contribute; their names,
 * colours and settings come from the contributions index. The chosen step's settings open above the timeline, and the
 * overlay tool its one tool-bound field picks works on the picture itself: the area to redraw (MaskTool.tsx), the edges
 * to drag out, the part to keep.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { stepKind, type MediaKind } from '@picreation/plugin-api'
import {
  capabilityVerb,
  thumbUrl,
  type BackendInfo,
  type BackendSummary,
  type Contribution,
  type RunState,
  type TaskPlace,
} from '@picreation/kernel/shared/api'
import {
  currentResult,
  freshness,
  isStale,
  kindOf,
  readImage,
  remakesSame,
  shownResult,
  stillOf,
  type ImageParams,
} from '@picreation/kernel/shared/image'
import { backendsFor, engineForTask, engineProblem, keyReason, platformsFor, SMALL_TOOLS } from '@picreation/kernel/shared/standing'
import {
  chain,
  failedStep,
  staleSteps,
  staleUpTo,
  type Link,
  type Output,
  type Size,
  type Step,
  type StepCheck,
} from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { reason } from '../actions/commands'
import { api } from '../bridge'
import { FocusBack } from '../chrome/Header'
import { Back, BeforeAfter, CancelButton, ChevronDown, Eye, IconButton, Models, Off, RunButton, Stop, Trash } from '../icons'
import { motionOff } from '../motion'
import { useEditSteps } from '../registry'
import { holds, lostJob, ordersAgain, useStore, type RailTool, type State, type Store } from '../store'
import { toast } from '../toast'
import { Switch } from '../ui/inputs'
import { BLOCKED, blockedTip, Chip as Badge, ORDERS_AGAIN, Stat } from '../ui/labels'
import { Meter } from '../ui/meters'
import type { Rect } from './camera'
import { cancelLabel, Stopped, useStopped } from './CardControls'
import { Chip, MenuItem } from './controls'
import { CropFrame, type Crop } from './CropTool'
import { FirstUse, useTaskNeed } from './FirstUse'
import { underWay } from './gesture'
import { MissingStep } from './MissingNode'
import { MaskTint, MaskTool, useMaskTool } from './MaskTool'
import { isPaid, OBJECT_TASK, OBJECT_TASKS, runTaskOn, taskPlatform, useTaskPlatform } from './objectPlace'
import { amounts, awayTip, phaseOf, SwapModel, waitLabel, waitTip } from './RecipeBar'
import { OfferButton } from './RunStatus'
import { StepSettings, type Sides, type StepInputSize } from './StepForm'
import {
  blockerWords,
  checkStepsOnce,
  failingCause,
  insteadUpTo,
  isBusy,
  knownStepChecks,
  LACK_WORDS,
  queuedSteps,
  runningStep,
  staleCosts,
  stepBadge,
  stepChecksKey,
  stepWord,
  sumSteps,
  type StepsOffer,
  type StepsSum,
} from './stepState'
import { TrimBar, type Trim } from './TrimBar'

/** The edit steps plugins contribute, by kind; see `useEditSteps`. */
export type StepKinds = ReadonlyMap<string, Contribution<'editSteps'>>

/** What a step's card shows for a kind no plugin found offers. */
const MISSING = BLOCKED.uninstalled

/** The engine tasks of a kind no plugin found offers. */
const NONE: readonly string[] = []

/** The plugin a stored step's kind (`<plugin>:<step>`) names. */
const pluginOf = (kind: string): string => kind.slice(0, kind.indexOf(':'))

type Backends = Pick<BackendInfo, 'starting' | 'models' | 'backends'>

/**
 * Why engine task `task` cannot run yet: no backend of `backend` can do it by itself (`backendsFor`). The engine here
 * made for it says why (`engineProblem`), else one that offers it but lacks a credential or had its key refused. The
 * words are the kernel's, which a step's blocker shows once it is added. Undefined when one can, when such an engine is
 * there and the page `mayInstall` it or a platform waits to be named, as the tool then offers that itself
 * (FirstUse.tsx), or while it is not known: until every backend has reported, the one that can may be missing.
 */
export function taskBlocker(task: string, backend: Backends, mayInstall: boolean): string | undefined {
  if (backend.starting) return undefined
  const engine = engineForTask(backend, task)
  if (backendsFor(backend, task).length || platformsFor(backend, task).length || (engine && mayInstall)) return undefined
  const verb = capabilityVerb(task)
  const here = engineProblem(backend, task, mayInstall)
  if (here) return `「${here.name}」能${verb}：${here.problem}`
  const offers = (b: BackendSummary) => backend.models.some((m) => m.backend === b.id && m.capabilities.includes(task))
  const locked = backend.backends.find((b) => b.ready && offers(b) && keyReason(b) && (!b.cloud || !engine))
  // No platform reads depth.
  if (!locked) return `没有能${verb}的模型：在「引擎与平台」中安装引擎${task === 'depth' ? '' : '或启用平台'}`
  const key = locked.missing ? `填写「${locked.name}」的${locked.missing}` : `更换「${locked.name}」的密钥`
  return `「${locked.name}」能${verb}：先在「引擎与平台」中${key}`
}

/**
 * The engine tasks of `step`, of kind `kind`, that an engine of this machine does for nothing: none once a model that
 * costs, such as a platform's, was chosen for the step, which stays the one it runs on.
 */
export function needsHere(
  kind: Contribution<'editSteps'> | undefined,
  step: Step,
  backend: Pick<BackendInfo, 'models' | 'backends' | 'runsOn'>,
): readonly string[] {
  if (!kind) return NONE
  const fields = Object.entries(kind.data.settings).flatMap(([key, f]) => (f.type === 'model' ? [step.settings[key]] : []))
  return fields.some((id) => typeof id === 'string' && isPaid(backend, id)) ? NONE : kind.data.needs
}

/**
 * Why each of `steps` cannot run yet, by kind, for those that cannot: the first engine task it needs that cannot
 * (`taskBlocker`).
 */
export function availability(steps: readonly Contribution<'editSteps'>[], backend: Backends, mayInstall: boolean): Map<string, string> {
  const reasons = new Map<string, string>()
  for (const c of steps) {
    const reason = c.data.needs.map((task) => taskBlocker(task, backend, mayInstall)).find((r) => r !== undefined)
    if (reason) reasons.set(stepKind(c.plugin, c.id), reason)
  }
  return reasons
}

/** A picture or a video as one of the timeline's states: its file and its size in pixels. */
export interface Frame {
  asset: string
  width: number
  height: number
  /** Absent for a picture. A video has its length in seconds, its frames per second and its still. */
  kind?: MediaKind | undefined
  duration?: number | undefined
  fps?: number | undefined
  poster?: string | undefined
}

/**
 * Whether picture `p` can be edited on its own: a picture always, a sound never, a video once a plugin turned on offers
 * a step that edits video or once it has steps, so a step whose plugin is off or gone can still be reached and deleted.
 */
export function editable(p: ImageParams, kinds: StepKinds): boolean {
  const base = currentResult(p)
  const media = base ? kindOf(base) : 'image'
  if (media === 'image') return true
  if (media !== 'video') return false
  return p.steps.length > 0 || [...kinds.values()].some((c) => c.enabled && c.data.media.includes('video'))
}

type Tool = 'mask' | 'pad' | 'crop' | 'trim'

/** The one field of a step's kind that binds an overlay tool, by its key; null for a kind with none, or not found. */
function toolOf(kinds: StepKinds, kind: string): { key: string; type: Tool } | null {
  return toolIn(kinds.get(kind))
}

/** The one field of step kind `kind` that binds an overlay tool, by its key; null for a kind with none, or none. */
function toolIn(kind: Contribution<'editSteps'> | undefined): { key: string; type: Tool } | null {
  for (const [key, field] of Object.entries(kind?.data.settings ?? {})) {
    if (field.type === 'mask' || field.type === 'pad' || field.type === 'crop' || field.type === 'trim') return { key, type: field.type }
  }
  return null
}

/** What each tool does, as a step's panel says it waits for the steps before it to run first. */
const TOOL_DOES: Record<Tool, string> = { mask: '在图上选区', crop: '裁剪', pad: '扩图', trim: '修剪' }

/** The overlay tool of step `step` of picture `p`, if it has one. */
export function stepTool(p: ImageParams | null, step: string | null, kinds: StepKinds): Tool | null {
  const s = p?.steps.find((x) => x.id === step)
  return (s && toolOf(kinds, s.kind)?.type) ?? null
}

/** Whether step `step` of picture `p` is one whose tool is the mask, while which the mask tool's keys work. */
export const masking = (p: ImageParams | null, step: string | null, kinds: StepKinds): boolean => stepTool(p, step, kinds) === 'mask'

/** The overlay tool each of the tool rail's edit tools works with. */
export const railTool: Record<RailTool, Tool> = { brush: 'mask', lasso: 'mask', object: 'mask', crop: 'crop', pad: 'pad', trim: 'trim' }

/** The step kinds turned on that edit `media`: what the timeline's ＋ offers. */
const offeredFor = (kinds: StepKinds, media: 'image' | 'video') =>
  [...kinds.values()].filter((c) => c.enabled && c.data.media.includes(media))

/** Whether picture `p` is a video, and so edited by video steps, or a picture. */
export const mediaOf = (p: ImageParams): 'image' | 'video' => {
  const base = currentResult(p)
  return base && 'kind' in base && base.kind === 'video' ? 'video' : 'image'
}

const offers = (c: Contribution<'editSteps'>, tool: Tool) => Object.values(c.data.settings).some((f) => f.type === tool)

/** The step kinds turned on, for what picture `p` is, whose tool is the rail's `tool`: those it can add for it. */
export const kindsFor = (p: ImageParams, tool: RailTool, kinds: StepKinds) =>
  offeredFor(kinds, mediaOf(p)).filter((c) => offers(c, railTool[tool]))

/**
 * The step of picture `p` that the rail's `tool` works on: the chosen step (`chosen`) when its tool is that one, else
 * the last step whose tool it is, else a new step to add: of kind `kind` when given, else of the one kind turned on
 * whose tool it is that a backend of `backend` can run. Several such kinds are offered to choose from, as no one of
 * them is what the tool means; null when none.
 */
export function stepForTool(
  p: ImageParams,
  chosen: string | null,
  tool: RailTool,
  kinds: StepKinds,
  backend: Backends,
  mayInstall: boolean,
  kind?: string,
): { choose: string } | { add: Contribution<'editSteps'> } | { offer: Contribution<'editSteps'>[] } | null {
  const type = railTool[tool]
  if (stepTool(p, chosen, kinds) === type && chosen) return { choose: chosen }
  const own = p.steps.findLast((s) => toolOf(kinds, s.kind)?.type === type)
  if (own) return { choose: own.id }
  const offering = kindsFor(p, tool, kinds)
  if (kind !== undefined) {
    const asked = offering.find((c) => stepKind(c.plugin, c.id) === kind)
    return asked ? { add: asked } : null
  }
  const unable = availability(offering, backend, mayInstall)
  const able = offering.filter((c) => !unable.has(stepKind(c.plugin, c.id)))
  if (able.length > 1) return { offer: offering }
  const first = able[0]
  return first ? { add: first } : null
}

/**
 * Why the rail's `tool` cannot be used on picture `p`: no step it has or could add works with it, or no backend can run
 * any that could be added. Undefined when it can.
 */
export function railBlocker(p: ImageParams, tool: RailTool, kinds: StepKinds, backend: Backends, mayInstall: boolean): string | undefined {
  if (tool === 'object') {
    const segment = taskBlocker('segment', backend, mayInstall)
    if (segment) return segment
  }
  if (p.steps.some((s) => toolOf(kinds, s.kind)?.type === railTool[tool])) return undefined
  const offering = kindsFor(p, tool, kinds)
  if (!offering.length) return '没有已启用的编辑步骤提供这个工具'
  const unable = availability(offering, backend, mayInstall)
  return offering.every((c) => unable.has(stepKind(c.plugin, c.id)))
    ? unable.get(stepKind(offering[0]!.plugin, offering[0]!.id))
    : undefined
}

/** The picture's steps with the frame each reads and the frame each made, in order. */
function frames(p: ImageParams): { base: Frame | undefined; links: (Link & { in: Frame | undefined })[] } {
  const base = currentResult(p)
  const links = chain(base?.asset ?? null, p.steps, p.outputs)
  const known = new Map<string, Frame>()
  if (base) known.set(base.asset, base)
  for (const o of Object.values(p.outputs)) known.set(o.asset, o)
  return { base, links: links.map((l) => ({ ...l, in: l.input ? known.get(l.input) : undefined })) }
}

/**
 * How the edited picture is looked at: the step chosen on its timeline (null: the picture as made), whether its other
 * side is held up to compare, and whether its tool is in hand (the rail's edit tool, `tool` 'edit' in the store).
 */
export interface EditLook {
  step: string | null
  held: boolean
  inHand: boolean
}

/** Whether, looked at as `look`, the chosen step `link` shows the input its tool works on rather than its result. */
const onInput = (link: Link, look: EditLook, kinds: StepKinds): boolean => look.inHand && !!toolOf(kinds, link.step.kind)

/**
 * Whether step `link` of `links` changes the picture's shape, so a mask after it waits for it to run: its tool keeps a
 * part of the picture or adds a border, which may move the picture's pixels while its size stays, as a crop of the same
 * shape, a mirror or a half turn do, and no check tells; or its check (`checks`) has it make a picture of another shape
 * than the one it reads, as an engine step that widens the picture does.
 */
function reshapes(
  links: readonly (Link & { in: Frame | undefined })[],
  link: Link,
  kinds: StepKinds,
  checks: ReadonlyMap<string, StepCheck>,
): boolean {
  const type = toolOf(kinds, link.step.kind)?.type
  if (type === 'crop' || type === 'pad') return true
  const output = checks.get(link.step.id)?.output
  const input = inputSize(links, checks, link.step.id)
  return !!output && !!input && otherShape(output, input)
}

/**
 * Whether pictures of sizes `a` and `b` have other shapes: they differ by more than rounding the larger one's sides to
 * whole pixels can make, about a pixel at its size, so a step that scales a picture keeps its shape.
 */
const otherShape = (a: Size, b: Size): boolean =>
  Math.abs(a.width * b.height - a.height * b.width) > Math.max(a.width + a.height, b.width + b.height) / 2

/**
 * The picture step `link`'s tool works on: the one the step reads, else, for a mask while a step before it has not made
 * that yet, the latest picture made before it of the shape it will read, so the mask is painted at once and not after
 * every step before it has run; the step scales it to the picture it reads when it runs. An output out of date counts
 * only when made from the picture before it, as one made from another may have another shape; and there is none while
 * a step out of date before it changes the shape (`reshapes`, as `checks` tell), which must run first. A border or a
 * crop is measured on the picture it reads, so theirs waits for it.
 */
function toolInput(
  p: ImageParams,
  link: Link & { in: Frame | undefined },
  kinds: StepKinds,
  checks: ReadonlyMap<string, StepCheck>,
): Frame | undefined {
  if (link.in || toolOf(kinds, link.step.kind)?.type !== 'mask') return link.in
  const { base, links } = frames(p)
  const at = links.findIndex((l) => l.step.id === link.step.id)
  let latest = base
  for (const l of links.slice(0, at)) {
    if (!l.step.on) continue
    if (l.fresh) latest = l.output
    else if (reshapes(links, l, kinds, checks)) return undefined
    else if (l.output && l.output.made.input === latest?.asset) latest = l.output
  }
  return latest
}

/**
 * Whether step `link`'s tool works on a picture not made yet: `paints` while its mask is painted on one made before it
 * meanwhile (`toolInput`), else `waits` for the steps before it to run.
 */
const unmadeOf = (p: ImageParams, link: Link & { in: Frame | undefined }, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>) =>
  link.in || toolOf(kinds, link.step.kind) === null ? false : toolInput(p, link, kinds, checks) ? 'paints' : 'waits'

/**
 * What the big picture shows looked at as `look`, its steps checked as `checks`. A step whose tool is in hand shows the
 * input the tool works on (the area to redraw, the edges to extend, the part to keep); otherwise its result once it is
 * current, else its input. Held up to compare, it shows its other side instead.
 */
export function editFrame(p: ImageParams, look: EditLook, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>): Frame | undefined {
  const { base, links } = frames(p)
  if (look.step === null) return base
  const link = links.find((l) => l.step.id === look.step)
  if (!link) return shownResult(p)
  const result = link.fresh && link.output ? link.output : undefined
  return onInput(link, look, kinds) !== look.held ? toolInput(p, link, kinds, checks) : (result ?? link.in)
}

/**
 * What the big picture shows looked at as `look` (`editFrame`, as `checks` tell) and where, the picture's box on the
 * canvas being `rect`, whose width it keeps. `rect` is the box it takes. `box`, set only while the result of a step whose tool is
 * in hand is held up to compare, is where that result is drawn: where its pixels really are, so the input's stay
 * put and only what the step added or cut away changes. The border it added grows the input's box outward; the part it
 * kept turns about its own middle, as the step turns it.
 */
export function editShown(
  p: ImageParams,
  look: EditLook,
  kinds: StepKinds,
  checks: ReadonlyMap<string, StepCheck>,
  rect: Rect,
): { frame: Frame; rect: Rect; box?: Rect } | undefined {
  const frame = editFrame(p, look, kinds, checks)
  if (!frame) return undefined
  const link = look.held ? frames(p).links.find((l) => l.step.id === look.step) : undefined
  const tool = link && onInput(link, look, kinds) ? toolOf(kinds, link.step.kind) : undefined
  const input = link?.in
  if (!link?.fresh || !link.output || !input || (tool?.type !== 'pad' && tool?.type !== 'crop')) {
    return { frame, rect: { ...rect, h: (rect.w * frame.height) / frame.width } }
  }
  // World units per pixel of the input, which fills the box's width.
  const k = rect.w / input.width
  const at = { ...rect, h: input.height * k }
  const [w, h] = [frame.width * k, frame.height * k]
  const value = link.step.settings[tool.key]
  if (tool.type === 'pad') {
    const pad = (value as Sides | null) ?? { left: 0, top: 0 }
    return { frame, rect: at, box: { x: at.x - pad.left * k, y: at.y - pad.top * k, w, h } }
  }
  const kept = (value as Crop | null) ?? { x: 0, y: 0, w: 1, h: 1 }
  const middle = { x: at.x + (kept.x + kept.w / 2) * at.w, y: at.y + (kept.y + kept.h / 2) * at.h }
  return { frame, rect: at, box: { x: middle.x - w / 2, y: middle.y - h / 2, w, h } }
}

/** Whether holding to compare shows anything else on step `link`: only a step with a current result has two sides. */
const comparable = (link: Link & { in: Frame | undefined }): boolean => link.fresh && !!link.output && !!link.in

/** The border step `step` of picture `p` adds around it, in the picture's pixels, when its tool is the edge handles. */
export function padOf(p: ImageParams, step: string | null, kinds: StepKinds): Sides | null {
  const s = p.steps.find((x) => x.id === step)
  const tool = s && toolOf(kinds, s.kind)
  return s && tool?.type === 'pad' ? ((s.settings[tool.key] as Sides | null) ?? null) : null
}

/**
 * A step of kind `c`, on and with its defaults, as it is added to a picture's timeline: a small tool's on the platform
 * the person had it run on last, where they named one (`runTaskOn`).
 */
export function newStep(c: Contribution<'editSteps'>, state: Pick<State, 'backend' | 'preferences'>): Step {
  const settings = { ...c.data.defaults }
  for (const [key, f] of Object.entries(c.data.settings)) {
    const platform = f.type === 'model' && SMALL_TOOLS.has(f.task) ? taskPlatform(state, f.task) : undefined
    if (platform?.chosen) settings[key] = platform.place.model
  }
  return { id: crypto.randomUUID(), on: true, kind: stepKind(c.plugin, c.id), version: c.data.version, settings }
}

/**
 * `steps` with `created` right after step `after`, the one chosen on the timeline, or first when the picture as made is
 * chosen (`after` null), so a step added works on what is in sight; at the end when `after` is not there.
 */
export function insertStep(steps: readonly Step[], after: string | null, created: Step): Step[] {
  const i = after === null ? -1 : steps.findIndex((s) => s.id === after)
  const at = after !== null && i < 0 ? steps.length : i + 1
  return [...steps.slice(0, at), created, ...steps.slice(at)]
}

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
 * The order of the timeline's cards, as indices into it, with card `from` dragged to `x`: it goes after every other card
 * whose middle (`middles`, in the same units as `x`) lies left of it.
 */
export function dropOrder(middles: readonly number[], from: number, x: number): number[] {
  const others = middles.flatMap((_, i) => (i === from ? [] : [i]))
  const at = others.filter((i) => middles[i]! < x).length
  return [...others.slice(0, at), from, ...others.slice(at)]
}

/** How far, in px, a card has to be dragged before it moves; less is a click that chooses it. */
const DRAG_SLOP = 4

const setSteps = (store: Store, id: string, steps: Step[]) => void act.setSteps(store, id, steps)

/** A slider or a brush stroke sends one change after another; the steps are checked once they settle. */
const CHECK_AFTER_MS = 150

/** What `useStepChecks` gives. */
export interface StepChecks {
  checks: ReadonlyMap<string, StepCheck>
  /** Why the check itself failed. */
  problem?: string
  /** The checks are of the steps as they are now: false until the first answer comes, and again while a change is checked. */
  checked: boolean
}

const UNCHECKED: StepChecks = { checks: new Map(), checked: false }
/** Nothing asked: one object, so setting it again draws nothing again. */
const NOT_ASKED: { checks: ReadonlyMap<string, StepCheck>; problem?: string; key: string | null } = { checks: UNCHECKED.checks, key: null }

/**
 * What `checkSteps` says of picture `id`'s steps, by step id, checked again whenever what `stepChecksKey` covers or the
 * plugins change. Nothing is checked while `p` is null, for a caller that needs the checks only at times, such as a
 * failed run's line (`useFailure`), and what was checked before is dropped, so a check made for an earlier failure is
 * never read as one of the next.
 */
export function useStepChecks(store: Store, id: string, p: ImageParams | null, kinds: StepKinds): StepChecks {
  const [state, setState] = useState(NOT_ASKED)
  const key = useStore(store, (s) => p && stepChecksKey(p, s))
  useEffect(() => {
    if (key === null) {
      setState(NOT_ASKED)
      return
    }
    let current = true
    const timer = setTimeout(() => {
      checkStepsOnce(store, id, key).then(
        (list) => current && setState({ checks: new Map(list.map((c) => [c.id, c])), key }),
        (error: unknown) => current && setState({ checks: new Map(), problem: reason(error), key }),
      )
    }, CHECK_AFTER_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [store, id, key, kinds])
  if (key === null || state.key === null) return UNCHECKED
  return { checks: state.checks, ...(state.problem === undefined ? {} : { problem: state.problem }), checked: state.key === key }
}

/**
 * The timeline along the bottom of the window, and over it the chosen step's settings unless `settings` is false, when
 * the inspector holds them (StepInspector).
 */
export function EditBar({
  store,
  id,
  step,
  held,
  settings,
  back,
  onStep,
  onHold,
  onExit,
}: {
  store: Store
  id: string
  step: string | null
  /** The chosen step's other side is held up to compare. */
  held: boolean
  settings: boolean
  /** Where leaving goes, as the way back names it: 聚焦 or 画布. */
  back: string
  onStep(step: string | null): void
  /** Holding to compare starts (true) or ends (false). */
  onHold(held: boolean): void
  onExit(): void
}) {
  const doc = useStore(store, (s) => s.doc)
  const run = useStore(store, (s) => s.runs.get(id))
  const p = readImage(doc.nodes[id])
  return p ? (
    <Timeline
      store={store}
      id={id}
      p={p}
      step={step}
      held={held}
      settings={settings}
      run={run}
      back={back}
      onStep={onStep}
      onHold={onHold}
      onExit={onExit}
    />
  ) : null
}

/**
 * Step `step` of picture `id` in the inspector: the step's settings, what it makes and who runs it, as the timeline
 * shows them over itself on a narrow window.
 */
export function StepInspector({ store, id, step }: { store: Store; id: string; step: string }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = readImage(node)
  return p ? <StepOf store={store} id={id} p={p} step={step} /> : null
}

function StepOf({ store, id, p, step }: { store: Store; id: string; p: ImageParams; step: string }) {
  const kinds = useEditSteps(store)
  const backend = useStore(store, (s) => s.backend)
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const run = useStore(store, (s) => s.runs.get(id))
  const same = useStore(store, (s) => remakesSame(s.doc, id))
  const behind = useStore(store, (s) => isStale(freshness(s.doc, id)))
  const { checks, problem } = useStepChecks(store, id, p, kinds)
  const { links } = frames(p)
  const link = links.find((l) => l.step.id === step)
  const failed = failedStep(links, run)
  if (!link) return null
  return (
    <StepPanel
      store={store}
      id={id}
      kind={kinds.get(link.step.kind)}
      link={link}
      input={inputSize(links, checks, step)}
      runTo={runTo(links, checks, step, run)}
      instead={insteadUpTo(links, checks, step, run)}
      running={runningStep(links, run) === step ? run : undefined}
      queued={queuedSteps(links, run, same).has(step)}
      unmade={unmadeOf(p, link, kinds, checks)}
      before={runBefore(links, checks, step, run)}
      media={mediaOf(p)}
      check={checks.get(step)}
      problem={problem}
      models={backend}
      cannotSelect={taskBlocker('segment', backend, mayInstall)}
      failed={failed?.step === step ? failed.message : undefined}
      behind={behind}
      onChange={(patch) =>
        act.setSteps(
          store,
          id,
          p.steps.map((s) => (s.id === step ? { ...s, ...patch } : s)),
        )
      }
      onRemove={() =>
        setSteps(
          store,
          id,
          p.steps.filter((s) => s.id !== step),
        )
      }
    />
  )
}

/**
 * The kinds of step picture `p` can add, for its own kind of media, a picture's as made; and why each that cannot run
 * yet cannot. Those are listed all the same, dimmed: added, such a step says why and what would let it run.
 */
function addable(p: ImageParams, kinds: StepKinds, backend: Backends, mayInstall: boolean) {
  const offered = offeredFor(kinds, mediaOf(p))
  return { offered, unable: availability(offered, backend, mayInstall) }
}

/** The menu of ＋ 添加步骤: the kinds of step `offered`, each by its colour and name, dimmed with why when `unable` says. */
function AddStepItems({
  offered,
  unable,
  add,
  close,
}: {
  offered: Contribution<'editSteps'>[]
  unable: ReadonlyMap<string, string>
  add(kind: Contribution<'editSteps'>): void
  close(): void
}) {
  return offered.map((c) => {
    const kind = stepKind(c.plugin, c.id)
    const reason = unable.get(kind)
    return (
      <MenuItem
        key={kind}
        picked={false}
        title={reason ?? c.data.description}
        onPick={() => {
          add(c)
          close()
        }}
      >
        <span className={reason ? 'unavailable' : undefined}>
          <span className="role-dot" style={{ '--hue': c.data.hue } as CSSProperties} />
          {c.data.name}
        </span>
      </MenuItem>
    )
  })
}

/**
 * Picture `id`'s edit steps in the inspector, in order, each with what it made, its name and its state, to turn on or
 * off, move, or delete, each one undo step; ＋ 添加步骤 adds one. Choosing a step, or adding one, opens it in the editor
 * with `open`, where its tool works on the picture and its settings are; without `open` the steps are only listed.
 */
export function StepList({ store, id, open }: { store: Store; id: string; open: ((step: string) => void) | undefined }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = readImage(node)
  return p ? <StepRows store={store} id={id} p={p} open={open} /> : null
}

function StepRows({ store, id, p, open }: { store: Store; id: string; p: ImageParams; open: ((step: string) => void) | undefined }) {
  const backend = useStore(store, (s) => s.backend)
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const run = useStore(store, (s) => s.runs.get(id))
  const same = useStore(store, (s) => remakesSame(s.doc, id))
  const behind = useStore(store, (s) => isStale(freshness(s.doc, id)))
  const kinds = useEditSteps(store)
  const { checks } = useStepChecks(store, id, p, kinds)
  const { links } = frames(p)
  const running = runningStep(links, run)
  const queued = queuedSteps(links, run, same)
  const failed = failedStep(links, run)
  const { offered, unable } = addable(p, kinds, backend, mayInstall)
  const change = (steps: Step[] | null) => steps && setSteps(store, id, steps)
  return (
    <>
      {links.length > 0 && (
        <ol className="inspector-steps">
          {links.map((l, i) => {
            const kind = kinds.get(l.step.kind)
            const name = kind?.data.name ?? MISSING
            const still = l.output && stillOf(l.output)
            const badge = stepBadge(
              l,
              checks.get(l.step.id),
              running === l.step.id ? run : undefined,
              failed?.step === l.step.id ? failed.message : undefined,
              queued.has(l.step.id),
              behind,
            )
            return (
              <li key={l.step.id} className={l.step.on ? undefined : 'off'} style={{ '--hue': kind?.data.hue ?? 0 } as CSSProperties}>
                <button className="inspector-step-open" aria-label={`编辑「${name}」`} disabled={!open} onClick={() => open?.(l.step.id)}>
                  {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="step-empty" />}
                  <span className="inspector-step-text">
                    <span className="inspector-step-name">{name}</span>
                    {badge && (
                      <Badge tone={badge.tone} tip={badge.tip}>
                        {badge.text}
                      </Badge>
                    )}
                  </span>
                </button>
                <Switch
                  checked={l.step.on}
                  label={`启用「${name}」`}
                  onChange={(on) => change(p.steps.map((s) => (s.id === l.step.id ? { ...s, on } : s)))}
                />
                <span className="inspector-step-up">
                  <IconButton small label="前移" disabled={i === 0} onClick={() => change(moveStep(p.steps, l.step.id, -1))}>
                    <ChevronDown />
                  </IconButton>
                </span>
                <IconButton small label="后移" disabled={i === links.length - 1} onClick={() => change(moveStep(p.steps, l.step.id, 1))}>
                  <ChevronDown />
                </IconButton>
                <IconButton small label={`删除「${name}」`} onClick={() => change(p.steps.filter((s) => s.id !== l.step.id))}>
                  <Trash />
                </IconButton>
              </li>
            )
          })}
        </ol>
      )}
      <Chip label="＋ 添加步骤" title="添加步骤">
        {(close) => (
          <AddStepItems
            offered={offered}
            unable={unable}
            add={(c) => {
              const created = newStep(c, store.state)
              change([...p.steps, created])
              open?.(created.id)
            }}
            close={close}
          />
        )}
      </Chip>
    </>
  )
}

/**
 * The size of the picture step `step` of `links` reads: its input's, or while the step before it has not made that, the
 * size that step plans (`checks`), so what its panel works out from the size, such as a crop held to a ratio, is of
 * the picture it will read. Null while neither is known.
 */
function inputSize(
  links: readonly (Link & { in: Frame | undefined })[],
  checks: ReadonlyMap<string, StepCheck>,
  step: string,
): StepInputSize | null {
  const at = links.findIndex((l) => l.step.id === step)
  const input = links[at]?.in
  if (input) return input
  const before = links.slice(0, at).filter((l) => l.step.on)
  return checks.get(before.at(-1)?.step.id ?? '')?.output ?? null
}

/**
 * Why the first of steps `links` that cannot run yet (`checks`) cannot, as a run's button says it, its state's word and
 * its tip; undefined when all can.
 */
function blockedBy(links: readonly Link[], checks: ReadonlyMap<string, StepCheck>): { word: string; tip: string } | undefined {
  return links.map((l) => blockerWords(checks.get(l.step.id))).find((b) => b !== undefined)
}

/**
 * What the run button runs of the steps out of date, `stale`: a run goes through them in order and stops at the first
 * that cannot run (`checks`), so those before it. `stop` is that step's kind and why it cannot run; with none before
 * it, the run runs nothing, and `blocked` says why instead.
 */
function runnableSteps(
  stale: readonly Link[],
  checks: ReadonlyMap<string, StepCheck>,
): { count: number; blocked?: string; stop?: { kind: string; tip: string } } {
  const first = stale.findIndex((l) => checks.get(l.step.id)?.blocker)
  if (first < 0) return { count: stale.length }
  const stop = stale[first]!.step
  const tip = blockerWords(checks.get(stop.id))!.tip
  return first > 0 ? { count: first, stop: { kind: stop.kind, tip } } : { count: 0, blocked: tip }
}

/** What running steps costs, as the tip of the button that runs them says it; undefined while it is nothing. */
function costTip({ costs, unpriced }: StepsSum): string | undefined {
  const said = amounts(costs, unpriced)
  return costs.length ? `预计花费 ${said}` : said || undefined
}

/**
 * Whether 运行到这一步 on step `step` is offered, and why it cannot run (`blocked`): it promises that step's result, so a
 * step up to it that cannot run yet blocks it, though a run would get as far as the steps before that one. The step's
 * own reason comes first, as its card says it, naming the step before it that it waits on. Its `tip` is that reason, or
 * else what it costs with the steps before it. Undefined while the step is current or off, or while run `run` is under
 * way.
 */
function runTo(links: Link[], checks: ReadonlyMap<string, StepCheck>, step: string, run: RunState | undefined) {
  const link = links.find((l) => l.step.id === step)
  if (!link || link.fresh || !link.step.on || isBusy(run)) return undefined
  const due = staleUpTo(links, step)
  const blocked = blockerWords(checks.get(step)) ?? blockedBy(due, checks)
  return { tip: blocked?.tip ?? costTip(sumSteps(due.map((l) => checks.get(l.step.id)))), ...(blocked === undefined ? {} : { blocked }) }
}

/**
 * What 运行前面的步骤 on step `step` runs while the picture its tool works on is not made yet: the steps out of date
 * before it, as 运行到这一步 on the last step before it that is on runs them (`runTo`), with why they cannot run yet and
 * what they cost; greyed (`busy`) while run `run` is under way. Undefined when no step before it is on.
 */
function runBefore(links: Link[], checks: ReadonlyMap<string, StepCheck>, step: string, run: RunState | undefined) {
  const at = links.findIndex((l) => l.step.id === step)
  const last = links.slice(0, at).findLast((l) => l.step.on)
  if (!last) return undefined
  const now = runTo(links, checks, last.step.id, run)
  return { step: last.step.id, busy: isBusy(run), blocked: now?.blocked, tip: now?.tip }
}

/**
 * Runs picture `id`'s steps up to step `step`, as 运行到这一步 does, once the page's own changes are in, as the last of
 * them may be what the steps lacked. Steps not checked as they are now, or that could not run then, are checked first,
 * which shows the person nothing: the run carries what they saw before it (`shownSteps`). Answers why the steps still
 * cannot run, if so. Nothing while the step is current or off, or a run is under way.
 */
async function runUpTo(store: Store, id: string, step: string): Promise<{ tip: string } | undefined> {
  if (!holds(store.state, 'run')) return undefined
  const shown = await act.shownSteps(store, id)
  const p = readImage(store.state.doc.nodes[id])
  if (!p) return undefined
  const key = stepChecksKey(p, store.state)
  const to = (checks: ReadonlyMap<string, StepCheck>) => runTo(frames(p).links, checks, step, store.state.runs.get(id))
  const known = knownStepChecks(store.state.contributions.entries, id, key)
  let now = known && to(known)
  if (!known || now?.blocked) now = to(new Map((await checkStepsOnce(store, id, key)).map((c) => [c.id, c])))
  if (now && !now.blocked) await act.runSteps(store, id, step, { shown })
  return now?.blocked
}

/** Runs picture `id`'s steps up to step `step`, as Enter in the edit view asks; when they cannot run, it says why. */
export async function applyStep(store: Store, id: string, step: string): Promise<void> {
  const blocked = await runUpTo(store, id, step)
  if (blocked) toast(blocked.tip)
}

/** The most pixels a step that makes a picture larger than it reads may make and still run by itself (`instant`). */
const INSTANT_PIXELS = 16 * 1024 * 1024

/**
 * Whether step `link` of `links` of a picture of `media` runs by itself as soon as it changes: its check names no engine
 * call or one it waits for, cost or blocker, so it is pixel work here, and it works on a picture, so it takes a moment, as a crop or a turn
 * does, where a video's clip is cut and encoded again; what it makes has no more pixels than what it reads, or at most
 * 16 MP, as a resize to 64 MP takes long enough to wait for its run button; and it is the only step out of date up to
 * it, so no step before it runs or costs with it.
 */
const instant = (links: Link[], link: Link & { in: Size | undefined }, check: StepCheck | undefined, media: 'image' | 'video'): boolean =>
  media === 'image' &&
  !!check &&
  check.blocker === undefined &&
  !check.waits &&
  !check.runs?.length &&
  !check.costs.length &&
  !!check.output &&
  (pixels(check.output) <= INSTANT_PIXELS || (!!link.in && pixels(check.output) <= pixels(link.in))) &&
  link.step.on &&
  !link.fresh &&
  staleUpTo(links, link.step.id).length === 1

const pixels = ({ width, height }: Size): number => width * height

/**
 * Runs the chosen step `link` of picture `id` once it is set anew or the picture it reads changes, while it is `instant`,
 * nothing runs and its tool is not in hand (`held`): what it does shows as it is set, with nothing to press. Not as it
 * is chosen, as a step just added changes nothing yet. With its tool in hand, a crop frame say, it waits for Enter, as
 * an image editor's crop does, or for the tool to be put down: a run puts the tool down, which each let-go of the frame
 * would otherwise do. Once for each of its settings and input, so a run that fails is not tried again until one changes.
 * Never on a page that may not run, which the kernel would refuse it at each change.
 */
function useLiveStep(
  store: Store,
  id: string,
  links: Link[],
  link: (Link & { in: Frame | undefined }) | undefined,
  check: StepCheck | undefined,
  media: 'image' | 'video',
  run: RunState | undefined,
  held: boolean,
) {
  // The chosen step's settings and input as it was chosen or last run: a change of them is what runs it.
  const seen = useRef<{ step: string; key: string } | null>(null)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const live = mayRun && !!link && !held && !isBusy(run) && instant(links, link, check, media)
  const key = link && `${JSON.stringify(link.step.settings)}\n${link.input ?? ''}`
  useEffect(() => {
    if (!link || key === undefined) return
    if (seen.current?.step !== link.step.id) seen.current = { step: link.step.id, key }
    else if (live && seen.current.key !== key) {
      seen.current = { step: link.step.id, key }
      // The kernel, not this page, holds it to spending nothing.
      void act.runSteps(store, id, link.step.id, { free: true })
    }
  }, [store, id, live, key, link])
}

/** The order of a picture's steps, as one string. */
const orderOf = (steps: readonly Step[]): string => JSON.stringify(steps.map((s) => s.id))

/**
 * A card being dragged along the timeline. `ids` is the order of the steps when it started, so the drag ends once the
 * order it dropped is in the document; `middles` are the cards' middles on screen then, which the others slide between.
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

function Timeline({
  store,
  id,
  p,
  step,
  held,
  settings,
  run,
  back,
  onStep,
  onHold,
  onExit,
}: {
  store: Store
  id: string
  p: ImageParams
  step: string | null
  held: boolean
  settings: boolean
  run: RunState | undefined
  back: string
  onStep(step: string | null): void
  onHold(held: boolean): void
  onExit(): void
}) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const kinds = useEditSteps(store)
  const backend = useStore(store, (s) => s.backend)
  const inHand = useStore(store, (s) => s.tool === 'edit')
  const same = useStore(store, (s) => remakesSame(s.doc, id))
  const behind = useStore(store, (s) => isStale(freshness(s.doc, id)))
  const { checks, problem, checked } = useStepChecks(store, id, p, kinds)
  const { base, links } = frames(p)
  const stale = staleSteps(links)
  const busy = isBusy(run)
  const running = runningStep(links, run)
  const queued = queuedSteps(links, run, same)
  const failed = failedStep(links, run)
  const stopped = useStopped(store, id)
  const runnable = runnableSteps(stale, checks)
  const runLabel = `运行 ${runnable.count} 个步骤`
  // A run that stops short of the steps that wait says where, so that what it makes is not taken for all of them.
  const stops = runnable.stop && `「${kinds.get(runnable.stop.kind)?.data.name ?? MISSING}」${runnable.stop.tip}`
  const runTip = [runLabel, stops, costTip(staleCosts(links, checks))].filter(Boolean).join('；')
  // A job one of them lost is waited for alone; those after it run once it is there, at the price the button then says.
  const lost = useStore(store, (s) => lostJob(s, id, 'steps'))
  const again = useStore(store, (s) => ordersAgain(s, run)) && run?.kind === 'steps'
  const chosen = links.find((l) => l.step.id === step)
  const media = mediaOf(p)
  // A video's card shows its poster; a thumbnail is of a picture only.
  const still = base && stillOf(base)
  const { offered, unable } = addable(p, kinds, backend, mayInstall)

  // Only by a check of the step as it is set now: as it was set before, it may have cost nothing where it now does.
  const chosenCheck = checked ? chosen && checks.get(chosen.step.id) : undefined
  useLiveStep(store, id, links, chosen, chosenCheck, media, run, inHand && !!chosen && !!toolOf(kinds, chosen.step.kind))

  const add = (c: Contribution<'editSteps'>) => {
    const created = newStep(c, store.state)
    setSteps(store, id, insertStep(p.steps, step, created))
    onStep(created.id)
  }
  const change = (sid: string, patch: Partial<Step>) =>
    act.setSteps(
      store,
      id,
      p.steps.map((s) => (s.id === sid ? { ...s, ...patch } : s)),
    )
  const move = (sid: string, by: -1 | 1) => {
    const next = moveStep(p.steps, sid, by)
    if (next) setSteps(store, id, next)
  }

  const row = useRef<HTMLDivElement>(null)
  const [dragState, setDrag] = useState<Drag | null>(null)
  // A drop's new order replaces the one the drag started from; from then on the cards stand in their places themselves.
  const drag = dragState && dragState.ids === orderOf(p.steps) ? dragState : null
  /** The steps as last rendered: a drop reorders them as they are then, with any change made while it was dragged. */
  const latest = useRef(p.steps)
  latest.current = p.steps
  /** The press on a card moved it, so the click that ends the press does not choose it. */
  const dragged = useRef(false)
  const startDrag = (from: number) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    const el = e.currentTarget
    const cards = [...(row.current?.querySelectorAll<HTMLElement>('.step-card:not(.base)') ?? [])]
    const middles = cards.map((c) => {
      const box = c.getBoundingClientRect()
      return box.left + box.width / 2
    })
    const ids = orderOf(p.steps)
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
        void act
          .setSteps(
            store,
            id,
            order.map((i) => steps[i]!),
          )
          .finally(settled)
        return
      }
      // Nothing to send: the drag ends once the dragged card is back in its place. The others were there or glide back
      // with it, in the same time; with motion off, or a card that never left, nothing glides.
      const card = el.closest<HTMLElement>('.step-card')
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
  const remove = (sid: string) => {
    setSteps(
      store,
      id,
      p.steps.filter((s) => s.id !== sid),
    )
    if (step === sid) onStep(null)
  }

  return (
    <div className="edit-bar">
      <FocusBack to={back} onClick={onExit} />
      {/* Held up to compare, the picture flicks to the step's other side: which side it is shows over it. */}
      {held && chosen && comparable(chosen) && (
        <span className="edit-held">
          <Badge>{onInput(chosen, { step, held, inHand }, kinds) ? '编辑后' : '编辑前'}</Badge>
        </span>
      )}
      {chosen && settings && (
        <StepPanel
          key={chosen.step.id}
          store={store}
          id={id}
          kind={kinds.get(chosen.step.kind)}
          link={chosen}
          input={inputSize(links, checks, chosen.step.id)}
          runTo={runTo(links, checks, chosen.step.id, run)}
          instead={lost && !busy ? undefined : insteadUpTo(links, checks, chosen.step.id, run)}
          running={running === chosen.step.id ? run : undefined}
          queued={queued.has(chosen.step.id)}
          unmade={unmadeOf(p, chosen, kinds, checks)}
          before={runBefore(links, checks, chosen.step.id, run)}
          media={media}
          check={checks.get(chosen.step.id)}
          problem={problem}
          models={backend}
          cannotSelect={taskBlocker('segment', backend, mayInstall)}
          failed={failed?.step === chosen.step.id ? failed.message : undefined}
          behind={behind}
          onChange={(patch) => change(chosen.step.id, patch)}
          onRemove={() => remove(chosen.step.id)}
        />
      )}
      {step === null && settings && p.recipe && <BasePanel store={store} onExit={onExit} />}
      <div className="timeline" role="list" aria-label="编辑步骤">
        <IconButton label={`回到${back} Esc`} onClick={onExit}>
          <span className="timeline-back">‹</span>
        </IconButton>
        <div ref={row} className={`timeline-steps${drag ? ' dragging' : ''}`}>
          <button className={`step-card base${step === null ? ' on' : ''}`} onClick={() => onStep(null)} role="listitem">
            {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="step-empty" />}
            <span className="step-name">{p.recipe ? '生成' : '导入'}</span>
          </button>
          {links.map((l, i) => (
            <StepCard
              key={l.step.id}
              link={l}
              kind={kinds.get(l.step.kind)}
              check={checks.get(l.step.id)}
              chosen={step === l.step.id}
              running={running === l.step.id ? run : undefined}
              queued={queued.has(l.step.id)}
              failed={failed?.step === l.step.id ? failed.message : undefined}
              behind={behind}
              onChoose={() => {
                if (dragged.current) dragged.current = false
                else onStep(l.step.id)
              }}
              onDragStart={startDrag(i)}
              shift={cardShift(drag, i)}
              lifted={drag?.from === i && !drag.dropped}
              onToggle={() => void change(l.step.id, { on: !l.step.on })}
              onMove={(by) => move(l.step.id, by)}
              onRemove={() => remove(l.step.id)}
              first={i === 0}
              last={i === links.length - 1}
            />
          ))}
        </div>
        <Chip label="＋" title="添加步骤">
          {(close) => <AddStepItems offered={offered} unable={unable} add={add} close={close} />}
        </Chip>
        {/*
         * Beside the steps it compares, always in sight, whatever the step's settings scroll to. After ＋, where the run
         * button was before the run that made what it compares, so neither ＋ nor it moves under the pointer.
         */}
        {chosen && comparable(chosen) && <HoldButton onHold={onHold} />}
        {/* A stop's word in the run button's place, so a second click of the stop does not run the steps again. */}
        {mayRun &&
          stale.length > 0 &&
          (busy ? (
            <CancelButton onClick={() => act.stopRun(store, id)} />
          ) : stopped ? (
            <Stopped said={stopped} />
          ) : lost ? (
            <RunButton
              label={`${waitLabel(lost)}：${waitTip(lost)}`}
              {...(lost.away && { blocked: blockedTip('off', awayTip(lost)) })}
              onClick={() => void api.reconnect(lost.id).catch(act.failed)}
            />
          ) : (
            <RunButton
              label={again ? `${runTip}；${ORDERS_AGAIN}` : runTip}
              {...(runnable.blocked === undefined ? {} : { blocked: runnable.blocked })}
              onClick={() => void act.runSteps(store, id)}
            />
          ))}
      </div>
    </div>
  )
}

/**
 * The panel of the timeline's 生成 card: the picture's own settings are the parameter panel's, which the edit view does
 * not show, so it leads back to them there, the picture still selected.
 */
function BasePanel({ store, onExit }: { store: Store; onExit(): void }) {
  return (
    <div className="step-panel">
      <h3>生成</h3>
      <div className="step-body">
        <button
          className="link"
          onClick={() => {
            store.set({ inspectorFolded: false })
            onExit()
          }}
        >
          在参数面板中编辑
        </button>
      </div>
    </div>
  )
}

function StepCard({
  link,
  kind,
  check,
  chosen,
  running,
  queued,
  failed,
  behind,
  first,
  last,
  shift,
  lifted,
  onChoose,
  onDragStart,
  onToggle,
  onMove,
  onRemove,
}: {
  link: Link
  kind: Contribution<'editSteps'> | undefined
  check: StepCheck | undefined
  chosen: boolean
  running: RunState | undefined
  /** The picture's run comes to this step after the one it is on (`queuedSteps`). */
  queued: boolean
  /** Why the picture's run failed on this step, when it did. */
  failed: string | undefined
  /** The picture is behind its recipe or inputs, which its next run makes it from anew, and its steps after it. */
  behind: boolean
  first: boolean
  last: boolean
  /** How far, in px, the card stands from its place while a card is dragged. */
  shift: number | undefined
  /** It is the card being dragged. */
  lifted: boolean
  onChoose(): void
  onDragStart(e: React.PointerEvent<HTMLElement>): void
  onToggle(): void
  onMove(by: -1 | 1): void
  onRemove(): void
}) {
  const { step, output, fresh } = link
  const still = output && stillOf(output)
  const name = kind?.data.name ?? MISSING
  const state = stepBadge(link, check, running, failed, queued, behind)
  const card = useRef<HTMLDivElement>(null)
  // A timeline longer than the room beside the inspector scrolls: a step chosen, by its key or from the focus view,
  // comes into it, where in a small window it sat past the end with only its edge showing. In braces, as Chromium's
  // scrollIntoView returns a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    if (chosen) card.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [chosen])
  return (
    <div
      ref={card}
      className={`step-card${chosen ? ' on' : ''}${step.on ? '' : ' off'}${lifted ? ' lifted' : ''}${kind ? '' : ' missing'}`}
      role="listitem"
      style={{ '--hue': kind?.data.hue ?? 0, ...(shift === undefined ? {} : { transform: `translateX(${shift}px)` }) } as CSSProperties}
    >
      <span className="step-link" />
      {/* The badge's why is the whole face's tip: the badge alone is too small a mark to find by pointing at it. */}
      <button
        className="step-face"
        onClick={onChoose}
        onPointerDown={onDragStart}
        aria-label={name}
        data-tip={state?.tip}
        aria-description={state?.tip}
      >
        {still ? <img src={thumbUrl(still)} alt="" draggable={false} className={fresh ? '' : 'stale'} /> : <span className="step-empty" />}
        {state && <span className={`step-state${state.tone === 'danger' ? ' bad' : ''}`}>{state.text}</span>}
      </button>
      <span className="step-name">{name}</span>
      {/* Every tool keeps its place, greyed where it cannot act: a step moved to an end would otherwise slide the next
          tool under the pointer, and a second click on 前移 would turn the step off. */}
      <span className="step-tools">
        <IconButton small label="前移" disabled={first} onClick={() => onMove(-1)}>
          <Back />
        </IconButton>
        <IconButton small label={step.on ? '停用此步骤' : '启用此步骤'} onClick={onToggle}>
          {step.on ? <Eye /> : <Off />}
        </IconButton>
        <span className="step-later">
          <IconButton small label="后移" disabled={last} onClick={() => onMove(1)}>
            <Back />
          </IconButton>
        </span>
        <IconButton small label="删除此步骤" onClick={onRemove}>
          <Trash />
        </IconButton>
      </span>
    </div>
  )
}

/** The chosen step's settings, above the timeline, with what it would make, who runs it and what that costs. */
function StepPanel({
  store,
  id,
  kind,
  link,
  input,
  runTo,
  instead,
  running,
  queued,
  unmade,
  before,
  media,
  check,
  problem,
  models,
  cannotSelect,
  failed,
  behind,
  onChange,
  onRemove,
}: {
  store: Store
  id: string
  kind: Contribution<'editSteps'> | undefined
  link: Link
  /** The size of the picture the step reads (`inputSize`). */
  input: StepInputSize | null
  /** Why 运行到这一步 cannot run, when it is offered, and what its tip says (`runTo`). */
  runTo: { tip: string | undefined; blocked?: { word: string; tip: string } } | undefined
  /** What the steps up to it may do at once, for money, instead of waiting for an engine (`insteadUpTo`). */
  instead: StepsOffer | undefined
  /** The picture's run, while it is on this step. */
  running: RunState | undefined
  /** The picture's run comes to this step after the one it is on (`queuedSteps`). */
  queued: boolean
  /** The step's tool works on the picture it reads, which the step before it has not made yet (`unmadeOf`). */
  unmade: ReturnType<typeof unmadeOf>
  /** What 运行前面的步骤 runs while it is `unmade` (`runBefore`). */
  before: ReturnType<typeof runBefore>
  /** What the picture is, and so what each of its steps reads. */
  media: 'image' | 'video'
  check: StepCheck | undefined
  problem: string | undefined
  models: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>
  /** Why no backend can select an object now, when none can. */
  cannotSelect: string | undefined
  /** Why the picture's run failed on this step, while that is still so (`failedStep`). */
  failed: string | undefined
  /** The picture is behind its recipe or inputs (`stepWord`). */
  behind: boolean
  /** Sends the change; resolves once the kernel has answered. */
  onChange(patch: Partial<Step>): Promise<void>
  onRemove(): void
}) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const step = link.step
  const blocker = check?.blocker ?? problem
  /** The change last sent from here, such as the text of a field a press on a run button took the focus from. */
  const sending = useRef<Promise<void>>(Promise.resolve())
  const runTill = (last: string) => void sending.current.then(() => runUpTo(store, id, last)).catch(act.failed)
  // The model field's chooser names the model the step runs on, so the facts do not name it again.
  const chooser = !!kind && Object.values(kind.data.settings).some((f) => f.type === 'model')
  // What the mask tool is doing on the picture, such as looking for an object, comes before the step's own status.
  const { status: selecting, mode } = useMaskTool()
  const masked = !!kind && Object.values(kind.data.settings).some((f) => f.type === 'mask')
  const waitsTo = toolIn(kind)?.type
  const tool = masked ? selecting : null
  // A setting still to fill in is no error until a run stops on it (`failed`); a refusal or a fault (`cause`) is. A
  // model nothing offers is not the step's: the picture's model is changed for one that runs (SwapModel).
  const missing = check?.cause === 'missing'
  // What the step still needs stands at the top of the panel (FirstUse), so its foot does not say it again.
  const needs = needsHere(kind, step, models)
  const own = useTaskNeed(store, needs)
  const offered = own !== undefined && check?.cause !== undefined && check.cause in LACK_WORDS
  // The field that names the model of the small tool the step is, which a platform is named in from there too.
  const [modelKey, modelTask] = Object.entries(kind?.data.settings ?? {}).flatMap(([key, f]) =>
    f.type === 'model' && SMALL_TOOLS.has(f.task) && needs.includes(f.task) ? [[key, f.task] as const] : [],
  )[0] ?? ['', '']
  const platform = useTaskPlatform(store, modelTask)
  // While 选择对象 is in hand and lacks as much as the step does, one card asks for both.
  const object = useTaskNeed(store, OBJECT_TASKS)
  const objectAway = useTaskPlatform(store, OBJECT_TASK)?.chosen
  const objectAsked = masked && mode === 'object' && !objectAway && !!own && !!object && !own.setup === !object.setup
  const asked = useMemo(() => (objectAsked ? [...needs, OBJECT_TASK] : needs), [objectAsked, needs])
  const bad = tool ? tool.bad : failed !== undefined || failingCause(check) || (!check?.blocker && !!problem)
  const due = step.on && !(link.fresh && !behind)
  // Up to date or turned off, the step asks nothing of the person: its word is no warning.
  const settled = !tool?.text && failed === undefined && blocker === undefined && !queued && !due
  // Settings saved by an older version of the step show, and are changed, as its plugin brings them up to date.
  const settings = check?.settings ?? step.settings
  const waits = running?.state === 'running' ? running.waits : due ? check?.waits : undefined
  const set = (patch: Record<string, unknown>) => {
    if (kind) sending.current = onChange({ version: kind.data.version, settings: { ...settings, ...patch } as Step['settings'] })
  }
  const nameIn = (place: TaskPlace) => {
    runTaskOn(store, modelTask, place)
    set({ [modelKey]: place.model })
  }
  const variants = link.output?.variants ?? []
  // Content-addressed: two variants alike share a file, and the first of them counts as the one shown.
  const shownVariant = variants.findIndex((v) => v.asset === link.output?.asset)
  const choose = (i: number) => {
    if (i !== shownVariant) void act.chooseVariant(id, step.id, i)
  }
  // ←/→ go through the variants while the panel itself or the variant strip has the focus. Any other control in the
  // panel, the app's or a plugin's, may take arrows for itself (a caret, a slider, a group of choices) and keeps them.
  const cycle = (e: React.KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
    if (!by || variants.length < 2 || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.target !== e.currentTarget && !(e.target instanceof Element && e.target.closest('.step-variants'))) return
    e.preventDefault()
    e.stopPropagation()
    choose((Math.max(0, shownVariant) + by + variants.length) % variants.length)
  }
  return (
    <div
      className={`step-panel${kind ? '' : ' missing'}`}
      style={{ '--hue': kind?.data.hue ?? 0 } as CSSProperties}
      tabIndex={-1}
      onKeyDown={cycle}
    >
      <h3>{kind?.data.name ?? MISSING}</h3>
      <div className="step-body">
        <FirstUse
          key={asked.join()}
          store={store}
          tasks={asked}
          elsewhere={platform && { ...platform, onUse: () => nameIn(platform.place) }}
        />
        {/* Else the tool works on an earlier picture than the step will read (a mask, which the step scales to it), or
            on none: the steps before it run from here, in place. */}
        {unmade && (
          <p className="step-unmade">
            {unmade === 'waits' && waitsTo && <span className="quiet">先运行前面的步骤，才能{TOOL_DOES[waitsTo]}</span>}
            {/* Greyed as 运行到这一步 is while the steps cannot run, and checked again as it is (`runUpTo`). */}
            {mayRun && before && (
              <button
                className={`chip${before.blocked ? ' unavailable' : ''}`}
                aria-label="运行前面的步骤"
                disabled={before.busy}
                aria-disabled={before.blocked === undefined ? undefined : 'true'}
                {...(before.tip === undefined ? {} : { 'data-tip': before.tip, 'aria-description': before.tip })}
                onClick={() => runTill(before.step)}
              >
                运行前面的步骤
                {before.blocked && (
                  <span className="unavailable-badge" aria-hidden="true">
                    <span className="unavailable-word">{before.blocked.word}</span>
                  </span>
                )}
              </button>
            )}
          </p>
        )}
        {variants.length > 1 && <VariantStrip variants={variants} shown={shownVariant} onChoose={choose} />}
        {kind ? (
          <StepSettings
            store={store}
            step={kind}
            settings={settings}
            input={input && { width: input.width, height: input.height, kind: media, duration: input.duration }}
            check={check}
            models={models}
            cannotSelect={cannotSelect}
            objectAsked={objectAsked}
            onChange={set}
          />
        ) : (
          <MissingStep store={store} plugin={pluginOf(step.kind)} onRemove={onRemove} />
        )}
        {/* There before the check says what goes in it, as a row's room, so the foot does not move as it comes in. */}
        {kind && (
          <div className="step-facts">
            {/* A step refused as it is set makes nothing: the reason names the size the engine was asked to draw, which a
                redraw's passes take from the picture, and a size beside it it would make would read as a second answer. */}
            {check?.output && check.cause !== 'refused' && (
              <Stat label="输出" mono>
                {check.output.width}×{check.output.height}
              </Stat>
            )}
            {check?.runs?.map((r) => (
              <Fragment key={`${r.model}\n${r.backend}`}>
                {!chooser && (
                  <Stat label="模型">
                    <Badge icon={<Models />}>{r.model}</Badge>
                  </Stat>
                )}
                <Stat label="运行于">{r.backend}</Stat>
              </Fragment>
            ))}
            {check && amounts(check.costs, !!check.unpriced) && (
              <Stat label="花费" mono>
                {amounts(check.costs, !!check.unpriced)}
              </Stat>
            )}
            {/* In the same place before the run and while it waits, never where a run button or its stop is: it costs. */}
            {instead && <OfferButton store={store} id={id} offer={instead} until={step.id} />}
          </div>
        )}
        {check?.note && <p className="quiet">{check.note}</p>}
      </div>
      <div className={`step-foot${missing && !running ? ' mending' : ''}`}>
        {running ? (
          <>
            <Meter
              progress
              label={running.state === 'running' ? phaseOf(running) : '排队中'}
              value={running.state === 'running' ? running.progress : 0}
              valueText={running.state === 'running' ? `${Math.round(running.progress * 100)}%` : undefined}
            />
            {/* The panel's title names the step; which of the run's steps it is counts only when there are several. */}
            {running.state === 'running' && running.step && running.step.count > 1 && (
              <Badge tip={`第 ${running.step.index + 1} 步，共 ${running.step.count} 步`}>
                {running.step.index + 1}/{running.step.count}
              </Badge>
            )}
            {mayRun && (
              <IconButton small label={cancelLabel(running)} onClick={() => act.stopRun(store, id)}>
                <Stop />
              </IconButton>
            )}
          </>
        ) : (
          <span className={`bar-status${bad ? ' bad' : settled ? ' settled' : ''}`}>
            {keepEnd(
              tool?.text ??
                failed ??
                (missing ? blockerWords(check)?.tip : offered ? '' : blocker) ??
                (queued ? '排队中' : (waits?.why ?? stepWord(link, behind))),
            )}
          </span>
        )}
        {missing && !running && <SwapModel store={store} ids={[id]} />}
        {/*
         * The timeline's run button runs every step that waits; this one stops after this step, as a cloud step costs.
         * Greyed with aria-disabled and its state's badge, as an unavailable control is drawn (`Unavailable`), as
         * disabled would keep its tip, which says what to set, from the pointer; and as a click on it may itself send
         * what it lacked (runUpTo).
         */}
        {mayRun && runTo && (
          <button
            className={`chip${runTo.blocked ? ' unavailable' : ''}`}
            aria-label="运行到这一步"
            aria-disabled={runTo.blocked === undefined ? undefined : 'true'}
            {...(runTo.tip === undefined ? {} : { 'data-tip': runTo.tip, 'aria-description': runTo.tip })}
            onClick={() => runTill(step.id)}
          >
            运行到这一步
            {runTo.blocked && (
              <span className="unavailable-badge" aria-hidden="true">
                <span className="unavailable-word">{runTo.blocked.word}</span>
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * Text whose last two words stay on one line with the word before them: a reason that wraps, 「显存不足：重绘区域
 * 2400×1728 超过 4 MP」, never leaves 「4 MP」 alone on its last line, as `text-wrap: pretty` alone still did.
 */
const keepEnd = (text: string): string => text.replace(/ (\S+) (\S+)$/, '\u00a0$1\u00a0$2')

/** The variants the step's last run made, to choose the one it shows: click one, or ←/→ while the strip or the panel itself has the focus. */
function VariantStrip({
  variants,
  shown,
  onChoose,
}: {
  variants: NonNullable<Output['variants']>
  shown: number
  onChoose(i: number): void
}) {
  return (
    <div className="step-variants" role="radiogroup" aria-label="变体">
      {variants.map((v, i) => {
        const still = stillOf(v)
        const label = v.seed === undefined ? `变体 ${i + 1}` : `变体 ${i + 1}（种子 ${v.seed}）`
        return (
          <button
            key={i}
            className={i === shown ? 'on' : undefined}
            role="radio"
            aria-checked={i === shown}
            aria-label={label}
            data-tip={`${label} ←/→`}
            onClick={() => onChoose(i)}
          >
            {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="step-empty" />}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Shows the chosen step's other side for as long as it is pressed, as holding the \ key does. The swap is instant: a
 * before and after are compared by flicking between them.
 */
function HoldButton({ onHold }: { onHold(held: boolean): void }) {
  return (
    <button
      className="icon-button hold-compare"
      aria-label="按住对比"
      data-tip={'按住对比编辑前后 \\'}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        onHold(true)
        // On the window, so the release still counts when the button has gone meanwhile, or the pointer left it.
        const release = () => {
          window.removeEventListener('pointerup', release)
          window.removeEventListener('pointercancel', release)
          onHold(false)
        }
        window.addEventListener('pointerup', release)
        window.addEventListener('pointercancel', release)
      }}
    >
      <BeforeAfter />
    </button>
  )
}

/**
 * The chosen step's tool, on the picture itself, in world units over its box `rect`: the one its kind's tool-bound
 * field picks, while it is in hand (`inHand`). `frame` is the picture the tool works on. Put down, a mask still shows,
 * faintly, so the area the step redraws stays in sight.
 */
export function EditTool({
  store,
  id,
  step,
  rect,
  frame,
  inHand,
}: {
  store: Store
  id: string
  step: string | null
  rect: Rect
  frame: Frame | undefined
  inHand: boolean
}) {
  const doc = useStore(store, (s) => s.doc)
  const kinds = useEditSteps(store)
  const platform = useTaskPlatform(store, OBJECT_TASK)
  const need = useTaskNeed(store, OBJECT_TASKS)
  const p = readImage(doc.nodes[id])
  const s = p?.steps.find((x) => x.id === step)
  const tool = s && toolOf(kinds, s.kind)
  if (!p || !s || !frame || !tool) return null
  // The mask is of the picture the step reads, which the picture shown is until the step has a result of its size.
  const input = frames(p).links.find((l) => l.step.id === s.id)?.in
  const value = s.settings[tool.key]
  const set = (v: unknown) =>
    setSteps(
      store,
      id,
      p.steps.map((x) => (x.id === s.id ? { ...x, settings: { ...x.settings, [tool.key]: v } as Step['settings'] } : x)),
    )
  const style = { transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h } as CSSProperties
  if (!inHand) return tool.type === 'mask' && typeof value === 'string' ? <MaskTint style={style} mask={value} /> : null
  switch (tool.type) {
    case 'mask':
      return (
        <MaskTool
          key={s.id}
          style={style}
          width={frame.width}
          height={frame.height}
          source={input?.asset ?? frame.asset}
          waits={!platform?.chosen && need !== undefined}
          platform={platform?.chosen ? platform.place : undefined}
          mask={typeof value === 'string' ? value : null}
          onMask={set}
        />
      )
    case 'pad':
      return <PadHandles style={style} rect={rect} frame={frame} value={value as Sides} onPad={set} />
    case 'crop':
      return <CropFrame style={style} width={frame.width} height={frame.height} value={(value as Crop | null) ?? null} onCrop={set} />
    case 'trim':
      // A video whose length is not known has no range to choose in.
      return frame.duration ? (
        <TrimBar
          key={s.id}
          style={style}
          asset={frame.asset}
          length={frame.duration}
          fps={frame.fps}
          value={(value as Trim | null) ?? null}
          onTrim={set}
        />
      ) : null
  }
}

/** Where the readout of side `side`'s border, `out` world units past the picture, stands: on its handle (CSS moves it beside). */
const padValueAt = (side: keyof Sides, out: number): CSSProperties =>
  ({
    left: { left: -out, top: '50%' },
    right: { left: `calc(100% + ${out}px)`, top: '50%' },
    top: { left: '50%', top: -out },
    bottom: { left: '50%', top: `calc(100% + ${out}px)` },
  })[side]

/** A box on screen, in px, by its edges, as `getBoundingClientRect` gives it. */
interface Edges {
  left: number
  top: number
  right: number
  bottom: number
}

/** How near, in px, a readout comes to the edge of the room it is kept in. */
const READOUT_GAP = 8

/**
 * How far, in px, a readout drawn at `box` moves to stay inside `room`, `READOUT_GAP` in from its edges: one wider or
 * taller than the room keeps its left or top edge in.
 */
export function pullInside(box: Edges, room: Edges): { x: number; y: number } {
  const along = (from: number, to: number, min: number, max: number) => {
    const back = Math.min(0, max - READOUT_GAP - to)
    return Math.max(back, min + READOUT_GAP - from)
  }
  return { x: along(box.left, box.right, room.left, room.right), y: along(box.top, box.bottom, room.top, room.bottom) }
}

/**
 * The room on screen a readout over the edited picture stays in: the window, left of the panel the step's settings are
 * in (the inspector, or the panel over the timeline), and above the timeline.
 */
function readoutRoom(): Edges {
  const panel = document.querySelector('.step-panel')
  const cover = (panel?.closest('.inspector') ?? panel)?.getBoundingClientRect()
  const timeline = document.querySelector('.timeline')?.getBoundingClientRect()
  return { left: 0, top: 0, right: cover?.left ?? innerWidth, bottom: timeline?.top ?? innerHeight }
}

/** The edges to extend: drag a side out; the area added shows as a frame around the picture, its size beside the handle dragged. */
function PadHandles({
  style,
  rect,
  frame,
  value,
  onPad,
}: {
  style: CSSProperties
  rect: Rect
  frame: Frame
  value: Sides
  onPad(pad: Sides): void
}) {
  const [pad, setPad] = useState(value)
  useEffect(() => setPad(value), [value])
  /** The side being dragged, whose border reads out beside its handle meanwhile. */
  const [dragged, setDragged] = useState<keyof Sides | null>(null)
  const readout = useRef<HTMLSpanElement>(null)
  // A side dragged out under the step's settings or past the window would take its readout out of sight with it.
  useLayoutEffect(() => {
    const el = readout.current
    if (!el) return
    el.style.setProperty('--pull-x', '0px')
    el.style.setProperty('--pull-y', '0px')
    const pull = pullInside(el.getBoundingClientRect(), readoutRoom())
    el.style.setProperty('--pull-x', `${pull.x}px`)
    el.style.setProperty('--pull-y', `${pull.y}px`)
  }, [dragged, pad])
  // World units per picture pixel: the handles move in world units, the pad is kept in pixels.
  const k = rect.w / frame.width
  const drag = (side: keyof Sides) => (e: React.PointerEvent) => {
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    setDragged(side)
    const start = { x: e.clientX, y: e.clientY, pad }
    const scale = el.getBoundingClientRect().width / el.offsetWidth || 1
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - start.x) / scale / k
      const dy = (m.clientY - start.y) / scale / k
      const grow = { left: -dx, right: dx, top: -dy, bottom: dy }[side]
      setPad({ ...start.pad, [side]: Math.max(0, Math.round(start.pad[side] + grow)) })
    }
    const stop = () => {
      done()
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      setDragged(null)
    }
    const up = () => {
      stop()
      setPad((now) => {
        onPad(now)
        return now
      })
    }
    const done = underWay(() => {
      stop()
      setPad(start.pad)
    })
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }
  const outer = { left: -pad.left * k, top: -pad.top * k, right: -pad.right * k, bottom: -pad.bottom * k }
  return (
    <div className="edit-tool pad-handles" style={style}>
      {/* The added strips only, so the picture itself stays clear. */}
      <div className="pad-area" style={{ left: outer.left, right: outer.right, top: outer.top, height: pad.top * k }} />
      <div className="pad-area" style={{ left: outer.left, right: outer.right, bottom: outer.bottom, height: pad.bottom * k }} />
      <div className="pad-area" style={{ left: outer.left, top: 0, bottom: 0, width: pad.left * k }} />
      <div className="pad-area" style={{ right: outer.right, top: 0, bottom: 0, width: pad.right * k }} />
      <div className="pad-outline" style={outer} />
      {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
        <span key={side} className={`pad-handle ${side}`} style={{ [side]: outer[side] }} onPointerDown={drag(side)} />
      ))}
      {dragged && (
        <span ref={readout} className={`edit-value ${dragged}`} style={padValueAt(dragged, pad[dragged] * k)}>
          +{pad[dragged]} px
        </span>
      )}
    </div>
  )
}
