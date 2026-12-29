/**
 * The rules of the page on which one picture is edited, apart from how it is drawn: the tools its rail has and how many
 * fit, what it opens on, what a tool taken in hand starts with, and what is lit, offered and shown meanwhile.
 *
 * A tool in hand is no step of the picture until its button is pressed. The page shows the picture as if it were one
 * (`withTool`), so all that works on a picture's steps works on it too.
 */
import { equal } from '@picreation/core'
import type { BackendInfo, Contribution, RunState } from '@picreation/kernel/shared/api'
import type { PicturePick } from '@picreation/kernel/shared/delivery'
import { currentResult, hintsAt, placeOf, stepChain, takesNoMask, type ImageParams } from '@picreation/kernel/shared/image'
import { failedStep, stepsOf, worksAtOnce, type Step, type StepCheck, type StepResult } from '@picreation/kernel/shared/steps'
import { STEP_GROUPS, stepKind, type StepField } from '@picreation/plugin-api'
import { randomId } from '../bridge'
import type { Rect, Viewport } from './camera'
import { frames, insertStep, mediaOf, offeredFor, otherShape, toolIn, type StepKinds } from './EditLayer'

export type StepDef = Contribution<'editSteps'>
type Settings = Step['settings']

/** A tool in hand: its step's kind, the id its step has or will have, and the settings it was taken with. */
export interface Hand {
  kind: string
  id: string
  start: Settings
  /** The version of its kind `start` is of, when not the present one: of a draft left before its plugin was updated. */
  version?: number
  /** The draft it was taken in place of, by its step. */
  over?: string
  /** It was taken to change a step the picture has, by that step's 修改, not to make the next. */
  fix?: true
  /** Its button was pressed: the end of the run puts it away, and the step it made is looked at, unless the press was undone. */
  ran?: true
}

/** What one holds or looks at on the page. */
export interface Place {
  /** The state looked at, by its step, or the one the tool in hand works on; null for the picture as made. */
  step: string | null
  hand: Hand | null
  /** The ways to mark a part are open, with a tool that works without one too. */
  marking: boolean
}

/** Where the page begins below the window's top: right under the header (header.css). */
export const PAGE_TOP = 48

/** How much of a narrow window's height the open panel (`panel`), a sheet there, takes from what is over it (sidePanel.css). */
export const sheetHeight = ({ w, h }: Viewport, panel: boolean): number => (panel && w < 900 ? (h - PAGE_TOP) * 0.45 : 0)

/**
 * The room the picture has between the tools, the way to mark, the panel and the row of states. 设定与素材, open at the
 * left (`library`), moves the page over by its width, but lies over the page of a window too narrow for that (editPage.css).
 */
export function editArea({ w, h }: Viewport, panel: boolean, library = false): Rect {
  const sheet = sheetHeight({ w, h }, panel)
  const left = library && w >= 900 ? 300 : 0
  return {
    x: left + 98,
    y: PAGE_TOP + 60,
    w: Math.max(1, w - left - 120 - (panel && !sheet ? 356 : 0)),
    h: Math.max(1, h - PAGE_TOP - 60 - 118 - sheet),
  }
}

/** The kind a step of contribution `c` has. */
export const kindName = (c: StepDef): string => stepKind(c.plugin, c.id)

export interface Rail {
  /** The groups that have a tool, in the rail's order, and each one's tools in theirs. */
  groups: StepDef[][]
  /** The tools that name no group, for 更多. */
  rest: StepDef[]
}

/** The tools a picture or a video (`media`) can be edited with. */
export function railOf(kinds: StepKinds, media: 'image' | 'video'): Rail {
  const offered = offeredFor(kinds, media)
  const place = (c: StepDef) => c.data.order ?? Number.MAX_VALUE
  return {
    groups: STEP_GROUPS.map((g) => offered.filter((c) => c.data.group === g).sort((a, b) => place(a) - place(b))).filter((g) => g.length),
    rest: offered.filter((c) => !c.data.group),
  }
}

/** Every tool picture `p` can be edited with, as the rail has them. */
export function toolsOf(p: ImageParams, kinds: StepKinds): StepDef[] {
  const { groups, rest } = railOf(kinds, mediaOf(p))
  return [...groups.flat(), ...rest]
}

/** The heights, in px, of a cell of the rail with its gap, less in a low window, and of the rule between two groups (editPage.css). */
const CELL = 50
const LOW_CELL = 45
const RULE = 7

/**
 * What of `rail` stands over a page `height` px high, the last tools giving way first, and what its 更多 lists. The rail
 * keeps clear of the row of states below it, and of its own undo and redo.
 */
export function fitRail({ groups, rest }: Rail, height: number): { groups: StepDef[][]; more: StepDef[] } {
  const cell = height < 860 ? LOW_CELL : CELL
  const room = height - PAGE_TOP - 60 - 82 - 12 - 41
  const all = groups.flat()
  if (!rest.length && all.length * cell + (groups.length - 1) * RULE <= room) return { groups, more: [] }
  let left = room - cell
  const shown = groups.map((group) => {
    const fits = group.filter(() => (left -= cell) >= 0)
    left -= RULE
    return fits
  })
  return { groups: shown.filter((g) => g.length), more: [...all.slice(shown.flat().length), ...rest] }
}

/** Whether a change to a step of `c` runs by itself (`worksAtOnce`). */
export const atOnce = ({ data }: StepDef): boolean => worksAtOnce(data)

/** Whether a mark on the picture is all a step of `c` waits for, as with 擦除: its other fields only choose a model. */
export function marksAlone(c: StepDef): boolean {
  const tool = toolIn(c)
  const fields = Object.entries(c.data.settings)
  return tool?.type === 'mask' && fields.every(([key, f]) => (key === tool.key ? 'required' in f : f.type === 'model'))
}

/** `check` of the tool in hand as one that can run where only a setting is lacking: what it takes is told before that is set. */
export function weighed(check: StepCheck | undefined): StepCheck | undefined {
  if (!check?.runs || check.cause !== undefined) return check
  const { blocker: _, ...rest } = check
  return rest
}

interface StepSelection {
  settings: Record<string, unknown>
  models: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>
  own?: string
  check: StepCheck | undefined
}

/**
 * The step's seed field, undefined for a step without one, null where the model ignores even a saved seed. A redraw
 * defaults to the picture's model; for other tasks only the check can say which model 自动 picked.
 */
export function seedField(fields: [string, StepField][], { settings, models, own, check }: StepSelection): string | null | undefined {
  const seed = fields.find(([, f]) => f.type === 'seed')?.[0]
  const choice = fields.find(([, f]) => f.type === 'model')
  if (seed === undefined && !choice) return undefined
  const task = choice?.[1].type === 'model' ? choice[1].task : 'image-to-image'
  const picked = choice && settings[choice[0]]
  const shown = picked ? undefined : check?.shown?.[task]
  const id = picked || shown?.model || ((task === 'inpaint' || task === 'image-to-image') && own)
  return typeof id === 'string' && modelIn(models, id, shown?.backend)?.takes?.includes('seed') === false ? null : seed
}

/**
 * Why an up-to-date step would only make its result `used` again; undefined when chance may make another. A step with
 * no seed to set, as 擦除, may still go to a model that draws by one, which its result then names.
 */
export function sameResult({ data }: StepDef, used: StepResult | undefined, selection: StepSelection): string | undefined {
  const seed = seedField(Object.entries(data.settings), selection)
  if (seed === undefined) return used?.made.seed === undefined ? '设置没变，结果会一样' : undefined
  return seed !== null && typeof selection.settings[seed] === 'number' ? '种子已固定，结果会一样' : undefined
}

/** Whether a step of `data` set to `settings` redraws, in a picture of model `own`, on a model that takes no mask. */
export const unmasked = (
  data: Pick<StepDef['data'], 'settings'>,
  settings: Record<string, unknown>,
  own: string | undefined,
  info: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>,
): boolean => takesNoMask(data.settings, settings, own, (id) => modelIn(info, id))

/** Model `id` as it is where it runs. */
function modelIn(info: StepSelection['models'], id: string, at = placeOf(info, id)) {
  return info.models.find((m) => m.id === id && (at === undefined || m.backend === at))
}

/**
 * Whether the mask of an edit from words is a hint alone to the model it goes to: the one chosen, or else the one its
 * `check` says. Undefined for another step, and while no such model is known.
 */
export function hinted(
  data: Pick<StepDef['data'], 'settings'>,
  settings: Record<string, unknown>,
  check: StepCheck | undefined,
  info: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>,
): boolean | undefined {
  const field = Object.entries(data.settings).find(([, f]) => f.type === 'model' && f.task === 'instruct-edit')?.[0]
  if (field === undefined) return undefined
  const id = settings[field] || check?.shown?.['instruct-edit']?.model
  const model = typeof id === 'string' ? modelIn(info, id) : undefined
  return model && hintsAt(model)
}

/** What a person set a tool to before running it (`Step.draft`), and the step it comes after. */
export interface Draft {
  step: Step
  after: string | null
}

/** The draft of person `who` in picture `p`. */
export function draftOf(p: ImageParams, who: string): Draft | null {
  const at = p.steps.findIndex((s) => s.draft === who)
  const step = p.steps[at]
  return step ? { step, after: p.steps.slice(0, at).findLast((s) => s.draft === undefined)?.id ?? null } : null
}

/** Whether picture `p` has a step `id`, which a tool in hand is once it ran. */
export const hasStep = (p: ImageParams, id: string): boolean => stepsOf(p).some((s) => s.id === id)

/** Picture `p` as the page of person `who` shows it: the tool in hand as the step it would become, and no drafts. */
export function withTool(p: ImageParams, { step, hand }: Pick<Place, 'step' | 'hand'>, kinds: StepKinds, who: string): ImageParams {
  const steps = stepsOf(p)
  const c = hand && kinds.get(hand.kind)
  if (!hand || !c || hasStep(p, hand.id)) return { ...p, steps }
  const draft = draftOf(p, who)?.step
  const { version = c.data.version, settings } = draft?.id === hand.id ? draft : { version: hand.version, settings: hand.start }
  return { ...p, steps: insertStep(steps, step, { id: hand.id, on: true, kind: hand.kind, version, settings }) }
}

/** What the tool in hand was last set to in the picture, by its draft, and how many steps the picture had. */
export interface Seen {
  draft: Step
  steps: number
  /** That draft went without an undo: a tool of the person's in another window took its place. */
  lost: boolean
}

/**
 * What was `seen` of tool `hand` of person `who`, brought up to picture `p`. A person has one draft, so what they set of
 * a tool in another window takes the place of this one's. A draft was undone when nothing took its place, neither another
 * nor a step that one became, or one this page has seen before (`known`), as a draft or a step, which only an undo brings
 * back. The tool is as it was taken then: what was undone, sent again as its field closes, would take the place of the
 * other window's draft.
 */
export function seenOf(seen: Seen | null, p: ImageParams, who: string, hand: Hand | null, known: ReadonlySet<string>): Seen | null {
  if (!hand || hasStep(p, hand.id)) return seen
  const draft = draftOf(p, who)?.step
  const steps = stepsOf(p).length
  if (draft?.id === hand.id) return seen?.draft === draft && seen.steps === steps && !seen.lost ? seen : { draft, steps, lost: false }
  if (seen?.draft.id !== hand.id || seen.lost) return seen
  if (draft ? !known.has(draft.id) : steps > seen.steps) return { ...seen, lost: true }
  return seen.draft.settings === hand.start ? seen : { ...seen, draft: { ...seen.draft, settings: hand.start } }
}

/**
 * The draft of person `who` that an undo or a redo brought back to picture `p` while another tool, `hand`, is in hand
 * with nothing set: one of a tool this page held, or of a step it has seen (`ours`), so none of another window's. It is
 * the one to hold then: what is set of `hand` would go over it unseen. The draft `hand` was taken in place of is not, as
 * that stands until `hand` is set, and again once that is undone.
 */
export function broughtBack(p: ImageParams, who: string, hand: Hand | null, ours: ReadonlySet<string>): Draft | undefined {
  const draft = draftOf(p, who)
  if (!draft || !hand || hand.fix || hasStep(p, hand.id)) return undefined
  const { id } = draft.step
  return id !== hand.id && id !== hand.over && ours.has(id) ? draft : undefined
}

/** The fields that say what is done to one picture, and where in it; the others are how the tool is set. */
const OF_ONE_PICTURE: ReadonlySet<string> = new Set(['text', 'mask', 'pad', 'crop', 'trim'])

/** What of `settings` of a step of `c` the next one starts with: neither its words nor its part of the picture. */
export const kept = ({ data }: StepDef, settings: Settings): Settings =>
  Object.fromEntries(
    Object.entries(data.defaults).map(([key, own]) => [
      key,
      OF_ONE_PICTURE.has(data.settings[key]?.type ?? '') ? own : (settings[key] ?? own),
    ]),
  )

/** What 还原设置 sets of a step of `c`: each field not as it starts, but the words and the mask, which are the person's own work. */
export const resets = ({ data }: StepDef, settings: Settings): Settings =>
  Object.fromEntries(
    Object.entries(data.defaults).filter(([key, own]) => {
      const type = data.settings[key]?.type
      return type !== 'text' && type !== 'mask' && !equal(settings[key], own)
    }),
  )

/** The mask `settings` of a step of `c` hold; null for none, and for a kind that takes none. */
export function maskIn(c: StepDef | undefined, settings: Settings): string | null {
  const tool = toolIn(c)
  const mask = tool?.type === 'mask' ? settings[tool.key] : null
  return typeof mask === 'string' ? mask : null
}

/** `settings` of a step of `c` with `mask` as its mask, when it takes one. */
function withMask(c: StepDef, settings: Settings, mask: string | null): Settings {
  const tool = toolIn(c)
  return tool?.type === 'mask' ? { ...settings, [tool.key]: mask } : settings
}

/**
 * Whether a part marked on state `a` of picture `p` is the same part of its state `b`. No step that moves the picture
 * in its frame stands between the two, as a crop does even when it keeps the shape; one whose kind is not found may.
 */
function carries(p: ImageParams, kinds: StepKinds, a: string | null, b: string | null): boolean {
  if (a === b) return true
  const { base, links } = frames(p)
  const [from, to] = [a, b].map((id) => links.findIndex((l) => l.step.id === id)).sort((x, y) => x - y) as [number, number]
  const moves = links.slice(from + 1, to + 1).some(({ step }) => {
    const c = kinds.get(step.kind)
    const tool = toolIn(c)?.type
    return step.on && (!c || c.data.group === 'frame' || c.data.group === 'camera' || tool === 'crop' || tool === 'pad')
  })
  const frameAt = (at: number) => {
    const link = links[at]
    return link ? (link.step.on && link.used) || link.in : base
  }
  const [one, other] = [frameAt(from), frameAt(to)]
  return !moves && !!one && !!other && !otherShape(one, other)
}

/** What a tool was set to when it was last put away, and the state it was held on. */
export interface Left {
  settings: Settings
  after: string | null
}

/** What a tool is set to before it has run, and the state it is held on or was left on. */
export interface Tried extends Left {
  kind: string
  version: number
}

/** What the tool person `who` has in hand in picture `p` is set to: by its draft, else as it was taken. */
export function setOf(p: ImageParams, who: string, hand: Hand): Settings {
  const draft = draftOf(p, who)?.step
  return draft?.id === hand.id ? draft.settings : hand.start
}

/**
 * Tool `c` as person `who` takes it in hand on state `step` of picture `p`. What it was set to there is still there. Else
 * it takes along what it was set to on another state; or, new, what it had last on this visit (`had`, by kind), or in
 * the picture, without the words and the part of the picture of that time. The mask of the tool that was in hand
 * (`tried`), or the one another left, goes with it to where it marks the same part; else its own of this visit is back
 * there, but not past a tool in hand that takes a mask and has none, whose mask was cleared.
 * One that works at once starts plain each time: another 调整 as the last was set would apply that twice.
 */
export function handOf(
  p: ImageParams,
  kinds: StepKinds,
  who: string,
  c: StepDef,
  step: string | null,
  had: ReadonlyMap<string, Left> = new Map(),
  tried?: Tried,
): Hand {
  const kind = kindName(c)
  const draft = draftOf(p, who)
  // Its settings are read from the draft (`setOf`), and are the defaults again once that is undone.
  if (draft?.step.kind === kind && draft.after === step) return { kind, id: draft.step.id, start: c.data.defaults }
  const left = tried ?? (draft ? { ...draft.step, after: draft.after } : undefined)
  const last = stepsOf(p).findLast((s) => s.kind === kind && s.version === c.data.version)
  const before = had.get(kind)
  const own =
    left?.kind === kind && left.version === c.data.version ? left.settings : (before?.settings ?? (last && kept(c, last.settings)))
  const other = left && kinds.get(left.kind)
  const says = tried ? toolIn(other)?.type === 'mask' : !!left && maskIn(other, left.settings) !== null
  const marked = [says && { c: other, ...left! }, before && { c, ...before }]
    .filter((m) => !!m)
    .find((m) => carries(p, kinds, m.after, step))
  const mask = marked ? maskIn(marked.c, marked.settings) : null
  const start = withMask(c, (!atOnce(c) && own) || c.data.defaults, mask)
  return { kind, id: randomId(), start, ...(draft && { over: draft.step.id }) }
}

/**
 * `place` as it is on picture `p` now: a step may have gone since, by an undo or another person's hand. A tool then works
 * on the last left of `trail`, the steps up to that one, as the steps after it have never seen what it made.
 */
export function standing<P extends Place>(p: ImageParams, place: P, trail: readonly string[]): P {
  const hand = place.hand?.fix && !hasStep(p, place.hand.id) ? null : place.hand
  const before = () => (hand ? (trail.findLast((id) => hasStep(p, id)) ?? null) : inUse(p))
  const step = place.step !== null && !hasStep(p, place.step) ? before() : place.step
  return step === place.step && hand === place.hand ? place : { ...place, step, hand }
}

/** The state of picture `p` that is in use: its last step on that has a result, else the picture as made (null). */
export const inUse = (p: ImageParams): string | null => stepChain(p).findLast((l) => l.step.on && l.used)?.step.id ?? null

/**
 * State `step` of picture `p`, which is `node`, to export as its page shows it: what that step made or, while it has made
 * nothing, what it reads; null is the picture as made. Empty while there is no picture yet.
 */
export function pickOf(node: string, p: ImageParams, step: string | null): PicturePick[] {
  const links = stepChain(p)
  const at = links.findIndex((l) => l.step.id === step)
  const link = links[at]?.used ? links[at] : links.slice(0, Math.max(at, 0)).findLast((l) => l.step.on && l.used)
  if (link?.used) {
    const { asset, made } = link.used
    return [{ node, state: { step: link.step.id, asset, ...(made.at !== undefined && { at: made.at }) } }]
  }
  const made = currentResult(p)
  return made ? [{ node, state: { step: null, asset: made.asset, ...(made.made?.at !== undefined && { at: made.made.at }) } }] : []
}

/** What opening a picture's page can ask for: a state to look at (null: the picture as made), and a tool by its kind. */
export interface Asked {
  state?: string | null
  tool?: string
}

/**
 * What the page of picture `p` opens on for person `who`: what was asked for; else the tool left with something set; else
 * the step the picture's last run (`run`) failed on; else the picture as used, with instruction editing if available.
 * A machine with no model should not start with a crop frame over the picture.
 */
export function opensOn(
  p: ImageParams,
  kinds: StepKinds,
  who: string,
  run: RunState | undefined,
  unable: ReadonlyMap<string, string>,
  asked: Asked = {},
): { step: string | null; tool?: string } {
  if (asked.state !== undefined || asked.tool !== undefined) {
    return { step: asked.state === undefined ? inUse(p) : asked.state, ...(asked.tool === undefined ? {} : { tool: asked.tool }) }
  }
  const draft = draftOf(p, who)
  const left = draft && kinds.get(draft.step.kind)
  if (draft && left?.enabled && !equal(draft.step.settings, left.data.defaults)) return { step: draft.after, tool: draft.step.kind }
  const failed = failedStep(stepChain(p), run)
  if (failed) return { step: failed.step }
  const first = toolsOf(p, kinds).find((c) => c.data.needs.includes('instruct-edit') && !unable.has(kindName(c)))
  return { step: inUse(p), ...(first ? { tool: kindName(first) } : {}) }
}

export interface Page {
  /** The rail's cell that is lit, by its kind. */
  cell: string | null
  /** How a part is marked: not at all, with 选区 that opens the ways, or with the ways. */
  marks: 'none' | 'button' | 'ways'
  /** What the pointer is on the picture. */
  pointer: 'arrow' | 'tool'
  /** The row's card that is outlined, by its step; null for the picture as made. */
  card: string | null
  /** What the panel is about: the picture as made, what a tool will do, or a step the picture has. */
  panel: 'original' | 'tool' | 'state'
}

/**
 * What the page of picture `p` lights, offers and shows for what one holds or looks at. While the picture runs (`busy`)
 * nothing is marked on it, but for a tool that works at once, whose runs come and go under the pointer.
 */
export function pageOf(p: ImageParams, { step, hand, marking }: Place, kinds: StepKinds, busy: boolean): Page {
  if (!hand) return { cell: null, marks: 'none', pointer: 'arrow', card: step, panel: step === null ? 'original' : 'state' }
  const c = kinds.get(hand.kind)
  const tool = toolIn(c)
  const field = tool && c?.data.settings[tool.key]
  const marks = tool?.type !== 'mask' ? 'none' : marking || (field && 'required' in field) ? 'ways' : 'button'
  return {
    cell: hand.kind,
    marks,
    pointer: tool && marks !== 'button' && (!busy || atOnce(c!)) ? 'tool' : 'arrow',
    card: hasStep(p, hand.id) ? hand.id : step,
    panel: hand.fix ? 'state' : 'tool',
  }
}
