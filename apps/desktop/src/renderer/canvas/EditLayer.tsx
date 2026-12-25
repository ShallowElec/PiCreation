/**
 * What the page of one edited picture shows on the canvas itself: the picture as it is looked at, at the state chosen or
 * with a tool in hand, and on it the overlay that tool's one tool-bound field picks: the area to redraw (MaskTool.tsx),
 * the edges to drag out, the part to keep. The steps are those plugins contribute. editPage.ts has the page's rules.
 */
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react'
import { stepKind, type MediaKind } from '@picreation/plugin-api'
import { capabilityVerb, type BackendInfo, type BackendSummary, type Contribution } from '@picreation/kernel/shared/api'
import { currentResult, kindOf, shownResult, stepChain, type ImageParams } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { backendsFor, engineForTask, engineProblem, goesByItself, keyReason, platformsFor } from '@picreation/kernel/shared/standing'
import { resultsOf, type Link, type Size, type Step, type StepCheck, type Tool as HeldTool } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { api } from '../bridge'
import { holds, useStore, type Store } from '../store'
import { stateBox, type Rect } from './camera'
import { CropFrame, shareAt, turnCrop, turnOf, turnSize, unturnCrop, type Crop, type Turned } from './CropTool'
import { useTaskNeed } from './FirstUse'
import { underWay } from './gesture'
import type { EditPage } from './hooks/useEditPage'
import { MaskTint, MaskTool, useIsDrawing, useMaskTool } from './MaskTool'
import { isPaid, OBJECT_TASK, OBJECT_TASKS, runTaskOn, useTaskPlatform } from './objectPlace'
import type { Sides, StepInputSize } from './StepForm'
import { checkStepsOnce, stepChecksKey, stepName } from './stepState'
import { TrimBar, type Trim } from './TrimBar'

/** The edit steps plugins contribute, by kind; see `useEditSteps`. */
export type StepKinds = ReadonlyMap<string, Contribution<'editSteps'>>

type Backends = Pick<BackendInfo, 'starting' | 'models' | 'backends'>

/**
 * Why engine task `task` cannot run yet: no backend of `backend` can do it by itself (`backendsFor`). The engine here
 * made for it says why (`engineProblem`), else one that offers it but lacks a credential or had its key refused. The
 * words are the kernel's, which a step's blocker shows once it is added. Undefined when one can, or will once its engine
 * is up, which the step's check says, when such an engine is there and the page `mayInstall` it or a platform waits to
 * be named, as the tool then offers that itself (FirstUse.tsx), or while it is not known: until every backend has
 * reported, the one that can may be missing.
 */
export function taskBlocker(task: string, backend: Backends, mayInstall: boolean): string | undefined {
  if (backend.starting) return undefined
  const engine = engineForTask(backend, task)
  if (backendsFor(backend, task).length || platformsFor(backend, task).length || (engine && mayInstall)) return undefined
  const offering = backend.backends.filter((b) => backend.models.some((m) => m.backend === b.id && m.capabilities.includes(task)))
  // One that does it only when chosen can be chosen in the step.
  if (offering.some((b) => b.ready && backend.models.some((m) => m.backend === b.id && !goesByItself(m, task)))) return undefined
  if (offering.some((b) => b.busy !== undefined && !b.missing)) return undefined
  const verb = capabilityVerb(task)
  const here = engineProblem(backend, task, mayInstall)
  if (here) return `「${here.name}」能${verb}：${here.problem}`
  const locked = offering.find((b: BackendSummary) => (b.ready || b.busy !== undefined) && keyReason(b) && (!b.cloud || !engine))
  // No platform reads depth.
  if (!locked) return `没有能${verb}的模型：在「引擎与平台」中安装引擎${task === 'depth' ? '' : '或启用平台'}`
  const key = locked.missing ? `填写「${locked.name}」的${locked.missing}` : `更换「${locked.name}」的密钥`
  return `「${locked.name}」能${verb}：先在「引擎与平台」中${key}`
}

/** One array, so a step that needs nothing here is the same from one render to the next. */
const NO_TASKS: readonly string[] = []

/**
 * The engine tasks of a step of kind `kind`, set to `settings`, that an engine of this machine does for nothing: none
 * once a model that no such task goes to by itself was chosen for the step, as one that costs, which stays the one it
 * runs on.
 */
function needsHere(
  kind: Contribution<'editSteps'> | undefined,
  settings: Step['settings'],
  backend: Pick<BackendInfo, 'models' | 'backends' | 'runsOn'>,
): readonly string[] {
  if (!kind?.enabled) return NO_TASKS
  const fields = Object.entries(kind.data.settings).flatMap(([key, f]) => (f.type === 'model' ? [settings[key]] : []))
  const { needs } = kind.data
  const other = (id: string) => backend.models.some((m) => m.id === id && needs.some((task) => !goesByItself(m, task)))
  return fields.some((id) => typeof id === 'string' && (isPaid(backend, id) || other(id))) ? NO_TASKS : needs
}

/**
 * What the tool of `page`, its step set to `settings`, needs on this machine, as the line in its panel asks for it
 * (`tasks`, and what of its own keeps it, `need`). While 选择对象 is in hand and lacks as much, that line asks for both
 * (`both`), and the strip over the picture shows none of its own.
 */
export function useToolNeeds(store: Store, page: EditPage, settings: Step['settings']) {
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const { mode } = useMaskTool()
  const own = needsHere(page.c, settings, backend)
  const need = useTaskNeed(store, own)
  const object = useTaskNeed(store, OBJECT_TASKS)
  const away = useTaskPlatform(store, OBJECT_TASK)?.chosen
  const marks = page.at.marks === 'ways' && mode === 'object' && !away
  const both = mayEdit && marks && !!need && !!object && !need.setup === !object.setup
  const tasks = useMemo(() => (both ? [...own, OBJECT_TASK] : own), [both, own])
  return { tasks, need, both }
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

/** A picture or a video as one of its states: its file and its size in pixels. */
export interface Frame {
  asset: string
  width: number
  height: number
  /** Absent for a picture. A video has its length in seconds, its frames per second and its still. */
  kind?: MediaKind | undefined
  duration?: number | undefined
  fps?: number | undefined
  poster?: string | undefined
  /** How it is shown turned, and has its size, while the tool in hand turns it; its file is as it was. */
  turn?: Turned
  /** The selected area of the edit step that is running, when it has one. */
  mask?: string
}

/** Whether `p` opens in a page of its own: a picture and a video do, a sound has nothing to look at. */
export function editable(p: ImageParams): boolean {
  const base = currentResult(p)
  return !base || kindOf(base) !== 'audio'
}

type Tool = 'mask' | 'pad' | 'crop' | 'trim'

/** The one field of a step's kind that binds an overlay tool, by its key; null for a kind with none, or not found. */
function toolOf(kinds: StepKinds, kind: string): { key: string; type: Tool } | null {
  return toolIn(kinds.get(kind))
}

/** The one field of step kind `kind` that binds an overlay tool, by its key; null for a kind with none, or none. */
export function toolIn(kind: Contribution<'editSteps'> | undefined): { key: string; type: Tool } | null {
  for (const [key, field] of Object.entries(kind?.data.settings ?? {})) {
    if (field.type === 'mask' || field.type === 'pad' || field.type === 'crop' || field.type === 'trim') return { key, type: field.type }
  }
  return null
}

/** The step kinds turned on that a new step editing `media` may be of. */
export const offeredFor = (kinds: StepKinds, media: 'image' | 'video') =>
  [...kinds.values()].filter((c) => c.enabled && !c.data.retired && c.data.media.includes(media))

/** Whether picture `p` is a video, and so edited by video steps, or a picture. */
export const mediaOf = (p: ImageParams): 'image' | 'video' => {
  const base = currentResult(p)
  return base && 'kind' in base && base.kind === 'video' ? 'video' : 'image'
}

/** A step of a picture with the frame it reads. */
export type FrameLink = Link & { in: Frame | undefined }

/** The picture's steps with the frame each reads, in order. */
export function frames(p: ImageParams): { base: Frame | undefined; links: FrameLink[] } {
  const base = currentResult(p)
  const links = stepChain(p)
  const known = new Map<string, Frame>()
  if (base) known.set(base.asset, base)
  for (const o of Object.values(p.outputs)) for (const r of resultsOf(o)) known.set(r.asset, r)
  return { base, links: links.map((l) => ({ ...l, in: l.input ? known.get(l.input) : undefined })) }
}

/**
 * How the edited picture is looked at: at which step (null: the picture as made), whether its other side is held up to
 * compare, whether the step's tool is in hand, and the result of it pointed at in the panel, which shows meanwhile.
 */
export interface EditLook {
  step: string | null
  held: boolean
  inHand: boolean
  peek?: Frame
}

/** Whether, looked at as `look`, the step `link` shows the input its tool works on rather than its result. */
const onInput = (link: Link, look: EditLook, kinds: StepKinds): boolean => look.inHand && !!toolOf(kinds, link.step.kind)

/**
 * The size of the picture step `step` of `links` will read: the size the step before it plans (`checks`) while that one
 * is out of date, so what its panel works out from the size, such as a crop held to a ratio, is of the picture it will
 * read; else its input's. Null while neither is known.
 */
export function inputSize(
  links: readonly FrameLink[],
  checks: ReadonlyMap<string, StepCheck>,
  step: string,
): Omit<StepInputSize, 'kind'> | null {
  const at = links.findIndex((l) => l.step.id === step)
  const before = links.slice(0, at).findLast((l) => l.step.on)
  return (before && !before.fresh && checks.get(before.step.id)?.output) || (links[at]?.in ?? null)
}

/**
 * Whether step `link` of `links` changes the picture's shape, so a mask after it waits for it to run: its tool keeps a
 * part of the picture or adds a border, which may move the picture's pixels while its size stays, as a crop of the same
 * shape, a mirror or a half turn do, and no check tells; or its check (`checks`) has it make a picture of another shape
 * than the one it reads, as an engine step that widens the picture does.
 */
function reshapes(links: readonly FrameLink[], link: Link, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>): boolean {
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
export const otherShape = (a: Size, b: Size): boolean =>
  Math.abs(a.width * b.height - a.height * b.width) > Math.max(a.width + a.height, b.width + b.height) / 2

/**
 * The picture step `link`'s tool works on: the one the step reads. While a step before it is out of date that is not
 * the picture it will read: a mask is painted on it all the same, as the step scales it to the picture it reads when it
 * runs, but for a step that changes the shape (`reshapes`, as `checks` tell), which must run first. A border or a crop
 * is measured on the picture it reads, so theirs waits for it.
 */
function toolInput(p: ImageParams, link: FrameLink, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>): Frame | undefined {
  const { links } = frames(p)
  const stale = staleBefore(links, link)
  const waits = toolOf(kinds, link.step.kind)?.type === 'mask' ? stale.some((l) => reshapes(links, l, kinds, checks)) : stale.length > 0
  return waits ? undefined : link.in
}

/** The steps of `links` before step `link` that are out of date. */
export const staleBefore = <L extends Link>(links: readonly L[], link: Link): L[] =>
  links
    .slice(
      0,
      links.findIndex((l) => l.step.id === link.step.id),
    )
    .filter((l) => l.step.on && !l.fresh)

/** What each tool does, as the panel says it waits for the steps before it to run first. */
const TOOL_DOES: Record<Tool, string> = { mask: '在图上选区', crop: '裁剪', pad: '扩图', trim: '修剪' }

/** What the panel says of step `link` of picture `p` while its tool waits for the steps before it (`toolInput`). */
export function toolWaits(p: ImageParams, link: FrameLink, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>): string | undefined {
  const tool = toolOf(kinds, link.step.kind)
  return tool && link.in && !toolInput(p, link, kinds, checks) ? `先运行前面的步骤，才能${TOOL_DOES[tool.type]}` : undefined
}

/**
 * What the big picture shows looked at as `look`, its steps checked as `checks`. A step whose tool is in hand shows the
 * input the tool works on (the area to redraw, the edges to extend, the part to keep), turned as the step turns it, and
 * held up to compare its result; any other shows its result in use, else its input, and held up its input.
 */
export function editFrame(p: ImageParams, look: EditLook, kinds: StepKinds, checks: ReadonlyMap<string, StepCheck>): Frame | undefined {
  if (look.peek) return look.peek
  const { base, links } = frames(p)
  if (look.step === null) return base
  const link = links.find((l) => l.step.id === look.step)
  if (!link) return shownResult(p)
  const result = link.used ?? link.in
  if (!onInput(link, look, kinds)) return look.held ? link.in : result
  if (look.held) return result
  const input = toolInput(p, link, kinds, checks)
  const turn = turnIn(kinds, link)
  return input && (turn.rotate || turn.flip) ? { ...turnSize(input, turn), turn } : input
}

/**
 * What the state is called that the big picture shows while it is held up to compare (`editFrame`); null while it is not.
 * The one before is 上一步, with its name where that is not the name of the one it is held against.
 */
export function heldName(p: ImageParams, look: EditLook, kinds: StepKinds): string | null {
  if (!look.held || look.peek) return null
  const { links } = frames(p)
  const at = links.findIndex((l) => l.step.id === look.step)
  const link = links[at]
  if (!link) return null
  const after = stepName(kinds, link.step.kind)
  if (onInput(link, look, kinds)) return after
  const before = links.slice(0, at).findLast((l) => l.step.on)
  const name = before ? stepName(kinds, before.step.kind) : '原图'
  return name === after ? '上一步' : `上一步：${name}`
}

/** How step `link` turns the picture it crops. */
const turnIn = (kinds: StepKinds, { step }: Link): Turned => turnOf(kinds.get(step.kind)?.data.settings ?? {}, step.settings)

/**
 * What the big picture shows looked at as `look` (`editFrame`, as `checks` tell) and where, the picture's box on the
 * canvas being `rect`. `rect` is the box it takes in that state's shape (`stateBox`). `box`, set only while the result of
 * a step whose tool is in hand is held up to compare, is where that result is drawn: where its pixels really are, so the
 * input's stay put and only what the step added or cut away changes.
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
  if (!link?.fresh || !input || (tool?.type !== 'pad' && tool?.type !== 'crop')) {
    return { frame, rect: stateBox(rect, frame.height / frame.width) }
  }
  const value = link.step.settings[tool.key]
  const turn = turnIn(kinds, link)
  const { width, height } = turnSize(input, turn)
  const at = stateBox(rect, height / width)
  // World units per pixel of the input, which fills the box.
  const k = at.w / width
  const [w, h] = [frame.width * k, frame.height * k]
  if (tool.type === 'pad') {
    const pad = (value as Sides | null) ?? { left: 0, top: 0 }
    return { frame, rect: at, box: { x: at.x - pad.left * k, y: at.y - pad.top * k, w, h } }
  }
  const kept = turnCrop(value as Crop | null, turn) ?? { x: 0, y: 0, w: 1, h: 1 }
  // A plugin may turn its output around the centre of the crop without rotating its input preview.
  const x = at.x + (kept.x + kept.w / 2) * at.w - w / 2
  const y = at.y + (kept.y + kept.h / 2) * at.h - h / 2
  return { frame, rect: at, box: { x, y, w, h } }
}

/** The border step `step` of picture `p` adds around it, in the picture's pixels, when its tool is the edge handles. */
export function padOf(p: ImageParams, step: string | null, kinds: StepKinds): Sides | null {
  const s = p.steps.find((x) => x.id === step)
  const tool = s && toolOf(kinds, s.kind)
  return s && tool?.type === 'pad' ? ((s.settings[tool.key] as Sides | null) ?? null) : null
}

/** `steps` with `created` right after step `after`, or first for null; at the end when `after` is not there. */
export function insertStep(steps: readonly Step[], after: string | null, created: Step): Step[] {
  const i = after === null ? -1 : steps.findIndex((s) => s.id === after)
  const at = after !== null && i < 0 ? steps.length : i + 1
  return [...steps.slice(0, at), created, ...steps.slice(at)]
}

/** A slider or a brush stroke sends one change after another; the steps are checked once they settle. */
const CHECK_AFTER_MS = 150

/** What `useStepChecks` gives. */
export interface StepChecks {
  checks: ReadonlyMap<string, StepCheck>
  /** Why the check itself failed. */
  problem?: Worded
  /** Asks again what a check that failed, or a plugin that could not answer it, was asked. */
  retry(): void
  /** The checks are of the steps as they are now: false until the first answer comes, and again while a change is checked. */
  checked: boolean
}

const NONE: ReadonlyMap<string, StepCheck> = new Map()
/** Nothing asked: one object, so setting it again draws nothing again. */
const NOT_ASKED: { checks: ReadonlyMap<string, StepCheck>; problem?: Worded; key: string | null } = { checks: NONE, key: null }

/**
 * What `checkSteps` says of picture `id`'s steps, by step id, checked again whenever what `stepChecksKey` covers or the
 * plugins change. With `tool`, what a tool in hand would add, `p` has it as a step and it is checked as one. Nothing is
 * checked while `p` is null, for a caller that needs the checks only at times, such as a failed run's line
 * (`useFailure`), and what was checked before is dropped, so a check made for an earlier failure is never read as one of
 * the next.
 */
export function useStepChecks(store: Store, id: string, p: ImageParams | null, kinds: StepKinds, tool?: HeldTool): StepChecks {
  const [state, setState] = useState(NOT_ASKED)
  const [asked, ask] = useReducer((n: number) => n + 1, 0)
  const key = useStore(store, (s) => p && stepChecksKey(p, s))
  useEffect(() => {
    if (key === null) {
      setState(NOT_ASKED)
      return
    }
    let current = true
    const timer = setTimeout(() => {
      const answer = tool ? api.checkSteps(id, { tool }) : checkStepsOnce(store, id, key)
      answer.then(
        (list) => current && setState({ checks: new Map(list.map((c) => [c.id, c])), key }),
        (error: unknown) => current && setState({ checks: new Map(), problem: act.wordsOf(error), key }),
      )
    }, CHECK_AFTER_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [store, id, key, kinds, tool, asked])
  if (key === null || state.key === null) return { checks: NONE, checked: false, retry: ask }
  return {
    checks: state.checks,
    ...(state.problem === undefined ? {} : { problem: state.problem }),
    checked: state.key === key,
    retry: ask,
  }
}

/**
 * The tool in hand on `page`, on the picture itself, in world units over its box `rect`: the one its step's tool-bound
 * field picks. `frame` is the picture it works on. While it cannot be used, as while the picture runs, a mask shows still;
 * what is being drawn as a run starts, another person's say, is drawn to its end.
 */
export function EditTool({ store, page, rect, frame }: { store: Store; page: EditPage; rect: Rect; frame: Frame }) {
  const platform = useTaskPlatform(store, OBJECT_TASK)
  const need = useTaskNeed(store, OBJECT_TASKS)
  const isDrawing = useIsDrawing()
  const { link, c } = page
  const tool = toolIn(c)
  const value = tool && link?.step.settings[tool.key]
  const { rotate = 0, flip = false } = frame.turn ?? {}
  // The same object until it changes, as a crop dragged meanwhile would start over from another.
  const crop = useMemo(
    () => (tool?.type === 'crop' ? turnCrop((value as Crop | null) ?? null, { rotate, flip }) : null),
    [tool?.type, value, rotate, flip],
  )
  if (!page.hand || !link || !tool) return null
  const { id } = link.step
  const set = (v: unknown) => page.set.now({ [tool.key]: v } as Step['settings'])
  const style = { transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h } as CSSProperties
  if (page.at.pointer === 'arrow' && !isDrawing)
    return tool.type === 'mask' && typeof value === 'string' ? <MaskTint style={style} mask={value} /> : null
  switch (tool.type) {
    case 'mask':
      return (
        <MaskTool
          // Another size clears a canvas: the tool there next goes on from what this one still stores.
          key={`${id} ${frame.width}×${frame.height}`}
          style={style}
          width={frame.width}
          height={frame.height}
          source={link.in?.asset ?? frame.asset}
          waits={!platform?.chosen && need !== undefined}
          platform={platform?.chosen ? platform.place : undefined}
          onPlatform={(at) => runTaskOn(store, OBJECT_TASK, at)}
          adds={page.once}
          mask={typeof value === 'string' ? value : null}
          file={page.file}
          onMask={(mask, seen, on) => page.set.now({ [tool.key]: mask }, { [tool.key]: seen }, on)}
          onStoring={page.set.once}
        />
      )
    case 'pad':
      return <PadHandles style={style} rect={rect} frame={frame} value={value as Sides} onPad={set} />
    case 'crop':
      return (
        <CropFrame
          style={style}
          width={frame.width}
          height={frame.height}
          value={crop}
          onCrop={(c) => set(unturnCrop(c, { rotate, flip }))}
        />
      )
    case 'trim':
      // A video whose length is not known has no range to choose in.
      return frame.duration ? (
        <TrimBar
          key={id}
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

/** The room on screen a readout over the edited picture stays in: its page, left of the panel and above the row of states. */
function readoutRoom(): Edges {
  const page = document.querySelector('.edit-page')?.getBoundingClientRect()
  const panel = document.querySelector('.edit-page .side-panel')?.getBoundingClientRect()
  const row = document.querySelector('.edit-page .states')?.getBoundingClientRect()
  return { left: page?.left ?? 0, top: 0, right: panel?.left ?? innerWidth, bottom: row?.top ?? innerHeight }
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
  const picture = useRef<HTMLDivElement>(null)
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
    const on = picture.current
    if (!on) return
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    setDragged(side)
    const start = { ...shareAt(on, e), pad }
    const move = (m: PointerEvent) => {
      const to = shareAt(on, m)
      const dx = (to.x - start.x) * frame.width
      const dy = (to.y - start.y) * frame.height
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
    <div ref={picture} className="edit-tool pad-handles" style={style}>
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
