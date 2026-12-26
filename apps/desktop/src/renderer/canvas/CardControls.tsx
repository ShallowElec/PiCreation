/**
 * What a node card holds besides its picture: the prompt as a field and the control row of what most
 * runs need, shown while the pointer is on the card or it is the one picture selected; the results strip and the run
 * button, only for the one selected; and a failed run's reason with what fixes it, always. Each part reads the backend
 * and the project itself, and only while it is mounted, so the cards nobody is working on read neither.
 */
import type { ProjectDocument } from '@picreation/core'
import type { Cost, MediaKind } from '@picreation/plugin-api'
import {
  leftOf,
  thumbUrl,
  type BackendInfo,
  type BackendModel,
  type EnvInfo,
  type OpenRequest,
  type PluginInfo,
  type RunState,
} from '@picreation/kernel/shared/api'
import {
  fitBlocker,
  fitChange,
  inputEdges,
  inputIssue,
  inputSlot,
  modelBlocker,
  modelInputs,
  money,
  placeOf,
  placesOf,
  PROMPT,
  promptOf,
  promptSource,
  readImage,
  runnableModels,
  runSockets,
  shownResult,
  takes,
  unfitWords,
  wordsTaken,
  type CastMember,
  type Freshness,
  type ImageParams,
  type Provenance,
  type Recipe,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import { currentValues, fieldsProblem, listedModel } from '@picreation/kernel/shared/modelFields'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import { readiness } from '@picreation/kernel/shared/readiness'
import { roleHue } from '@picreation/kernel/shared/roles'
import { withSettings, type Described } from '@picreation/kernel/shared/shotWords'
import { stepsOf, stepsToRun } from '@picreation/kernel/shared/steps'
import { composePrompt, readText, replacesOwn, type TextMode } from '@picreation/kernel/shared/text'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import * as act from '../actions'
import type { ModelPick, RecipeEdit } from '../actions'
import { api } from '../bridge'
import { kindName } from '../film/shotSettings'
import {
  Again,
  Alert,
  ChevronDown,
  Close,
  Copy,
  Generate,
  Globe,
  Heart,
  Machine,
  Minus,
  Models,
  Monitor,
  Picture,
  Play,
  Plus,
  Settings,
  Stop,
  Text as TextGlyph,
  Undo,
  Unlink,
} from '../icons'
import { mayContinue } from '../chrome/queue'
import { machineCard } from '../chrome/settings/MachineBilling'
import { bestTier, lacksTier, modelTitle, tierName, toTier } from '../labels'
import { jump, placeAt } from '../places/places'
import { useKeyOf } from '../registry'
import { awaitStart, StartMenu } from '../firstRun/start'
import { lostJob, ordersAgain, quietSample, useProjectSpent, useStore, type State, type Store } from '../store'
import { toast } from '../toast'
import { BLOCKED, blockedTip, ORDERS_AGAIN, Stat, Unavailable } from '../ui/labels'
import { Meter } from '../ui/meters'
import { Chip, RunMenu, Text } from './controls'
import { JoinItems } from './EdgeChip'
import { pressCost, useAgainCosts, useCheck, useEstimate, useFailure, useStepsCost, type useNewCost } from './hooks/useCheck'
import { saidOf, useDrawn } from './prices'
import type { NodeActions } from './ImageNode'
import {
  engineAt,
  engineBlocker,
  ModelMenu,
  PlaceChooser,
  placeName,
  recipeRows,
  runBlocker,
  taskRows,
  type PlaceBlocker,
} from './ModelPicker'
import {
  againWords,
  awayTip,
  amounts,
  heldCost,
  DurationItems,
  Estimate,
  othersOf,
  ReadinessChip,
  mayCharge,
  runLabel,
  runsFree,
  shapeOf,
  SizeItems,
  SwapModel,
  TierItems,
  useServerRate,
  usualSeconds,
  WaitAgain,
  waiting,
  isDone,
  waitLabel,
  waitTip,
  type Estimated,
  type RunCost,
} from './RecipeBar'
import { useResultPeek } from './ResultPeek'
import { RunStatus } from './RunStatus'
import { remadeLinks } from './stepState'
import { joinName, portName, templateJoin } from './wires'

/**
 * What a card does that the canvas knows how: run a picture as its run button does, review its results, select it
 * alone, open it in the editor, and ask for the words a picture with none is made from, as a draft does.
 */
export interface CardActions extends NodeActions {
  review(id: string): void
  select(id: string): void
  /** Opens picture `id` in the editor, at its edit step `step` when given. */
  edit(id: string, step?: string): void
  askPrompt(id: string): void
}

/** The gap between two parts of the row, and in a tight row (canvas2d.css), and the card's padding on both sides of it. */
const GAP = 6
const TIGHT = 4
const PAD = 24
/** Whether parts of `widths` fit in one row of a card `w` wide, `gap` apart. */
const fits = (widths: (number | false)[], w: number, gap = GAP) => {
  const shown = widths.filter((n) => n !== false)
  return shown.reduce((a, b) => a + b, 0) + gap * (shown.length - 1) + PAD <= w
}
/**
 * What a run button shows, for the room it takes: its word, or 选择位置 in its place (`blockedText`); the estimate after
 * it, which a tight row without room for it hides; and a badge beside it, such as 缺 N 项, 无法生成 or the state that
 * keeps the run from going.
 */
export interface RunText {
  word: string
  estimate: string | null
  badge?: string
}

/**
 * About how wide `text` sets at `size` px: a Chinese character a square, a space under a third, a figure or letter 0.6
 * of it (the button sets figures of one width). Rather over than under, so that what is said to fit does.
 */
const textWidth = (text: string, size: number): number =>
  [...text].reduce((w, c) => w + size * (c === ' ' ? 0.3 : /[\u2e80-\uffef]/.test(c) ? 1 : 0.6), 0)

/**
 * The world px of the parts of the control row that take the same room whatever they say: the 数量 stepper; ⚙, a
 * made picture's button or a new picture's menu chip while it shows its icon alone; and the least 模型 and 运行于
 * shrink to, cutting their names (canvas2d.css). Every other part is measured by its words.
 */
const PART = { count: 68, more: 26, menu: 32, shared: 72 }

/** The world px a chip of the row takes: its padding, `text` at 12 px, and ⌄ with the gap before it (canvas2d.css). */
const chipWidth = (text: string): number => 18 + textWidth(text, 12) + 19
/** The world px of an icon in a chip with the gap after it, which a chip that says words beside its icon adds. */
const ICON = 19

/** The run button's least width, its icon, and its padding and gaps in a row and in a tight one (canvas2d.css). */
const GO = { least: 96, icon: 15, pad: 22, gap: 6, tightPad: 16, tightGap: 4 }

/** The world px run button `t` takes: with its estimate, unless not `priced`, and closer, as a `tight` row sets it. */
function runWidth(t: RunText, tight = false, priced = true): number {
  const gap = tight ? GO.tightGap : GO.gap
  const estimate = priced && t.estimate ? gap + textWidth(t.estimate, 12) : 0
  const badge = t.badge ? gap + 16 + textWidth(t.badge, 12) : 0
  return Math.max(GO.least, (tight ? GO.tightPad : GO.pad) + GO.icon + gap + textWidth(t.word, 13) + estimate + badge)
}

/**
 * What a row too narrow for all its parts gives up, in turn, so that the run button's word is never cut: first its gaps
 * close (tight); then the button's estimate goes, which its tip and the inspector's foot still say; then ⚙, whose panel
 * the I key still opens; then 比例 or 时长, then the word 不支持 of a 质量 the model has none of, whose colour and tip
 * still say it, then 质量, which the inspector holds. From ⚙ on (BARE), a row of two also moves the run button's 缺 N 项
 * to the first row.
 */
const GIVING = [
  { tight: false, priced: true, gear: true, shape: true, off: true, tier: true },
  { tight: true, priced: true, gear: true, shape: true, off: true, tier: true },
  { tight: true, priced: false, gear: true, shape: true, off: true, tier: true },
  { tight: true, priced: false, gear: false, shape: true, off: true, tier: true },
  { tight: true, priced: false, gear: false, shape: false, off: true, tier: true },
  { tight: true, priced: false, gear: false, shape: false, off: false, tier: true },
  { tight: true, priced: false, gear: false, shape: false, off: false, tier: false },
]
const BARE = 3

/**
 * Which of 比例 (or a video's 时长) and 质量 a row left out, for a ⚙ menu that is the only other way to them; neither when
 * the model takes no such setting, as a workflow that keeps its own size.
 */
export interface LeftOut {
  shape: boolean
  tier: boolean
}

/** The most results the strip shows, the newest; 全部 reviews them all. */
const STRIP = 8
/**
 * The world px of the strip on a card: a result's thumbnail with the gap after it, the strip's inset from the media's
 * edges and its padding on both sides, and 全部 with a count of up to three digits.
 */
const THUMB = 46
const STRIP_PAD = 24
const ALL = 60
/** How many results the strip of a card `w` wide shows with 全部 still inside it. */
const stripRoom = (w: number): number => Math.max(1, Math.min(STRIP, Math.floor((w - STRIP_PAD - ALL) / THUMB)))
/**
 * The world px of what the foot of a card's media carries (`.card2d-over`): its inset from the media's top and bottom,
 * or from above a video's length and scrubber, and the gap between the strip and a failure's band; the strip's
 * thumbnails and its padding; and the band's one-line reason over a row of chips, its padding and the gap between the
 * two. Its CSS takes them from here (`OVER_STYLE`), so the room `stripFits` weighs is the room they take.
 */
const OVER = { inset: 8, video: 40, gap: 6, thumb: 30, thumbPad: 4, bandPad: 8, bandLine: 18, bandGap: 8, chip: 24 }
/** `OVER` as the custom properties `.card2d-over` and what it holds read: `--over-inset`, `--over-thumb-pad` and so on. */
export const OVER_STYLE = Object.fromEntries(
  Object.entries(OVER).map(([name, px]) => [`--over-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, `${px}px`]),
) as CSSProperties
const STRIP_HEIGHT = OVER.thumb + 2 * OVER.thumbPad
const BAND_HEIGHT = 2 * OVER.bandPad + OVER.bandLine + OVER.bandGap + OVER.chip
/**
 * Whether the strip fits on media `h` tall above a failed run's band, if `failed`, which must show whole: on short
 * media, such as a panorama's or a video's, the strip gives way and the count says how many results there are. With
 * the band, the two may cover no more than half the media, so the picture still shows: on a landscape card they
 * covered nearly all of it.
 */
export const stripFits = (h: number, video: boolean, failed: boolean): boolean =>
  h - OVER.inset - (video ? OVER.video : OVER.inset) >= STRIP_HEIGHT + (failed ? OVER.gap + BAND_HEIGHT : 0) &&
  (!failed || STRIP_HEIGHT + OVER.gap + BAND_HEIGHT <= h / 2)
/** How many pictures or clips one run may make. */
const MOST = 4

/** Formats declared costs, with 价格未知 beside them for what they leave out; explicit zero prices alone read as 免费. */
function costText(costs: readonly Cost[], unknown: boolean): string {
  const priced = costs.filter((c) => c.amount !== 0)
  return amounts(priced, unknown) || '免费'
}

/** The estimate on the run button: what a run costs where it is priced, 价格未知 for what is unpriced and not free, else time. */
function estimateText(e: Estimated | null, unknownCost = false): string | null {
  if (e?.costs.length || unknownCost) return costText(e?.costs ?? [], unknownCost)
  return e?.seconds === undefined ? null : `约 ${Math.max(1, Math.round(e.seconds))} 秒`
}

/**
 * The estimate as the run button's tip says it after its word, time and cost both where known, with the `rate` of the
 * server's GPU for a member: a tight row hides the estimate on the button, and the tip is where the card still tells it.
 */
function estimateTip(e: Estimated | null, unknownCost: boolean, rate: Cost | null): string {
  const parts = [
    ...(e?.seconds === undefined ? [] : [`约 ${Math.max(1, Math.round(e.seconds))} 秒`]),
    ...(e?.costs.length || unknownCost ? [costText(e?.costs ?? [], unknownCost)] : []),
    ...(e && rate ? [`${money(rate)}/显卡小时`] : []),
  ]
  return parts.length ? `，预计${parts.join('，')}` : ''
}

/** Opens picture `id`'s 运行于 chooser in the inspector: the panel unfolds if folded, and its 模型设置 section with it. */
export function choosePlace(store: Store, id: string): void {
  store.set({
    inspectorFolded: false,
    foldedSections: store.state.foldedSections.filter((n) => n !== '模型设置'),
    choosingPlace: id,
  })
}

/** Opens the model chooser of picture `id` in the inspector, unfolding the panel and its 模型设置 section. */
export function chooseModel(store: Store, id: string): void {
  store.set({
    inspectorFolded: false,
    foldedSections: store.state.foldedSections.filter((n) => n !== '模型设置'),
    choosingModel: id,
  })
}

/** What of the store tells whether a recipe can run here. */
type Reads = Pick<State, 'backend' | 'models' | 'plugins' | 'envs' | 'principal'>

/**
 * How many files and plugins `recipe` lacks to run here (`readiness`), its current result made as `made` says, each in
 * its 缺 N 项 menu; 0 when it lacks none, and while a plugin starts, as a run then waits for it.
 */
function lacking(state: Reads, recipe: Recipe, made: Provenance | undefined): number {
  const ready = readiness(recipe, state.backend, state.models.models, state.plugins.plugins, made)
  return ready && 'needs' in ready ? ready.needs.length : 0
}

/** How many files and plugins picture `id`'s recipe lacks to run here (`lacking`); 0 for an imported picture. */
function lacksOf(state: State, id: string): number {
  const p = readImage(state.doc.nodes[id])
  return p?.recipe ? lacking(state, p.recipe, p.results[p.current]?.made?.provenance) : 0
}

/** Whether picture `id`'s model is a workflow its server's owner declined, whose way out its run button's menu holds. */
function declinedOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
  const model = readImage(state.doc.nodes[id])?.recipe?.model
  return model !== undefined && runBlocker(state.backend, model)?.fix === 'swap'
}

/** Whether picture `id` is at a 质量 its model has none of (`lacksTier`), whose way out its run button's menu holds. */
function offTierOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
  const recipe = readImage(state.doc.nodes[id])?.recipe
  return !!recipe && unsupported(state.backend, recipe)?.fix === 'tier'
}

/**
 * What a run button whose word is `word` shows while `stop` keeps its run from going: a state, as 未安装 or 需密钥, is
 * a badge beside the word, which stays the verb the button is pressed for; 选择位置, which says what the press does,
 * takes the word's place.
 */
const blockedText = (word: string, stop: PlaceBlocker): RunText =>
  stop.fix === 'choose' ? { word: stop.label, estimate: null } : { word, estimate: null, badge: stop.label }

/**
 * Whether `stop`, an engine to install or a key to give, comes while nothing at all can run: the run button's menu then
 * holds the ways to start (StartMenu) where the person asked, rather than sending them to 引擎与平台. Not for a workflow
 * whose engine is not there (`PlaceBlocker.engine`): no other engine runs it, so its fix is that engine's card.
 */
export const startsFrom = (info: BackendInfo, stop: PlaceBlocker | null): boolean =>
  !!stop &&
  !stop.engine &&
  stop.machine === undefined &&
  (stop.fix === 'engine' || stop.fix === 'key') &&
  !info.starting &&
  runnableModels(info).length === 0

/** Whether picture `id` waits for a way to start, as nothing at all can run (`startsFrom`). */
function startsOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
  const model = readImage(state.doc.nodes[id])?.recipe?.model
  return model !== undefined && startsFrom(state.backend, runBlocker(state.backend, model))
}

/**
 * Why the model `recipe` runs on cannot make it as it stands (`fitBlocker`), or take its values for the model's own
 * fields (`fieldsProblem`), as a run button says it: 不支持, which another 质量 fixes where the model has none of its own,
 * else another model or value; null when it can, and while the backends are starting, as the kernel then waits to tell.
 */
export function unsupported(info: BackendInfo, recipe: Recipe): PlaceBlocker | null {
  const listed = listedModel(info, recipe.model)
  const why = info.starting
    ? null
    : (fitBlocker(info, recipe) ?? fieldsProblem(listed?.model, listed && currentValues(recipe)?.[listed.plugin]))
  if (why === null) return null
  const model = info.models.find((m) => m.id === recipe.model)
  const fix = lacksTier(model, recipe.tier) ? 'tier' : 'model'
  return { reason: blockedTip('unsupported', why), label: BLOCKED.unsupported, fix }
}

/**
 * Where `recipe` runs keeps it from running here: no place chosen or the chosen one cannot run it (`runBlocker`), or
 * it is a workflow whose engine is not there to run it (`engineBlocker`); null when neither.
 */
export const placeStop = (state: Pick<State, 'backend' | 'plugins' | 'envs' | 'principal'>, recipe: Recipe): PlaceBlocker | null =>
  runBlocker(state.backend, recipe.model, state.envs) ?? engineBlocker(state, recipe)

/**
 * What keeps `recipe`, whose current result `made` made, from running here: where it runs (`placeStop`), the files and
 * plugins it lacks, or that its model cannot make it as it stands (`unsupported`), in the kernel's order; null when
 * nothing does.
 */
export function recipeStop(state: Reads, recipe: Recipe, made?: Provenance): PlaceBlocker | 'lacking' | null {
  return placeStop(state, recipe) || (lacking(state, recipe, made) ? 'lacking' : null) || unsupported(state.backend, recipe)
}

/**
 * Whether picture `id` has no words to be made from: it runs with words (`wordsTaken`), and its prompt joined with those
 * of the text that feeds it is blank. The kernel refuses such a run (`runBlocker` of the document), so it is stopped
 * before it is queued to fail.
 */
function wordless(store: Store, id: string): boolean {
  const { doc, backend } = store.state
  const recipe = readImage(doc.nodes[id])?.recipe
  if (!recipe || !wordsTaken(doc, id, recipe, backend)) return false
  const source = promptSource(doc, id)
  const own = promptOf(doc, id).text
  return !(source ? composePrompt(own, source.text.text, source.mode) : own).trim()
}

/** Input conflict or missing required input for `recipe` on a known model; null when the model is absent or inputs fit. */
export function cardInputIssue(backend: BackendInfo, recipe: Pick<Recipe, 'model' | 'output'>, roles: readonly Socket[]): string | null {
  if (!backend.models.some((m) => m.id === recipe.model)) return null
  return inputIssue(backend, recipe.model, recipe.output, roles)
}

/** Short single-label text for an input blocker on a run button, keeping the full reason in its tip and toast. */
function inputShortLabel(issue: string): string {
  const missing = /^请添加(.+)$/.exec(issue) ?? /^需要 \d+ 张(.+)$/.exec(issue)
  return missing?.[1] ? `缺${missing[1]}` : '检查输入'
}

/** What keeps a picture from running here: where it runs, what it lacks, invalid/missing inputs, or no words. */
type Stop = PlaceBlocker | 'lacking' | 'prompt' | { input: string }

/** What keeps a run from having `lost`, a job its platform still has: the platform's plugin, which alone can ask for it, is off. */
const awayStop = (lost: OpenRequest): PlaceBlocker | null =>
  lost.away ? { reason: blockedTip('off', awayTip(lost)), label: BLOCKED.off, fix: 'engine' } : null

/**
 * What keeps picture `id` from running here (`recipeStop`), then input conflicts or missing required inputs, then
 * whether it has no words (`wordless`), which its run button does not show as a stop, so a click on it asks for them;
 * null when nothing does or it has no recipe, or while running it only waits for a job that was lost (`lostJob`).
 */
export function stopOf(store: Store, id: string): Stop | null {
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return null
  const lost = lostJob(store.state, id)
  if (lost) return awayStop(lost)
  const recipe = recipeStop(store.state, p.recipe, p.results[p.current]?.made?.provenance)
  if (recipe) return recipe
  const input = cardInputIssue(store.state.backend, p.recipe, runSockets(store.state.doc, id, p.recipe, store.state.backend))
  if (input) return { input }
  return wordless(store, id) ? 'prompt' : null
}

/**
 * How a stop is fixed where it shows: the 运行于 chooser opened, the model chooser opened, the run button's menu opened,
 * its 缺 N 项 or the way out of a declined workflow or a 质量 the model has none of, the words asked for.
 */
interface Fix {
  choose(): void
  model(): void
  lacking(): void
  prompt(): void
}

/**
 * Goes to what fixes `stop`: where it runs to the 运行于 chooser, which `choose` opens, or the settings of the platform
 * or engine; a recipe its model cannot make to the model chooser (`model`); what it lacks to its 缺 N 项 menu, which
 * `lacking` opens; an input conflict to a toast naming it; no words to where they are written (`prompt`).
 */
function openFix(store: Store, stop: Stop, fix: Fix): void {
  if (stop === 'lacking') fix.lacking()
  else if (stop === 'prompt') fix.prompt()
  else if ('input' in stop) toast(stop.input)
  else openPlaceFix(store, stop, fix)
}

/**
 * Goes to what fixes `stop`: the 运行于 chooser, which `choose` opens, the model chooser, which `model` opens, the run
 * button's menu, which `lacking` opens, with the way out of a workflow its server's owner declined (DeclinedMenu) or of
 * a 质量 the model has none of (TierMenu) or, while nothing at all can run, the ways to start (StartMenu), or the
 * settings of the platform or engine, or the card of the remote machine a workflow's engine is on; nowhere for a
 * workflow that waits for its owner, as only the owner's approval fixes it, or whose engine only the owner sees to.
 * Nothing here changes the recipe: that is only ever a way the person picks.
 */
function openPlaceFix(store: Store, stop: PlaceBlocker, open: Pick<Fix, 'choose' | 'model' | 'lacking'>): void {
  if (stop.fix === 'wait') return
  if (stop.fix === 'choose') open.choose()
  else if (stop.fix === 'model') open.model()
  else if (stop.fix === 'swap' || stop.fix === 'tier' || startsFrom(store.state.backend, stop)) open.lacking()
  else jump(store, engineWay(store.state.plugins.plugins, stop).at)
}

/** The place that can fix an engine on this machine (`engineAt`) or one on a remote machine, and what a link there says. */
export function engineWay(plugins: readonly PluginInfo[], stop: Pick<PlaceBlocker, 'machine' | 'plugin'> | null | undefined) {
  return stop?.machine === undefined ? engineAt(plugins, stop?.plugin) : { label: '去引擎与平台', at: machineCard(stop.machine) }
}

/**
 * What every way a card runs its picture does, its run button, Enter in its prompt and 重试 alike: it runs, or, while
 * something keeps the picture from running, goes to what fixes that (`openFix`) and never starts a run. A picture with
 * no words is asked for them (`askPrompt`) as a new picture is, so nothing is queued to fail. A card of the sample
 * board run tells from then on what the board lacks (`quietSample`).
 */
export function runOrFix(
  store: Store,
  id: string,
  actions: Pick<CardActions, 'run' | 'askPrompt'>,
  fix: { choose(): void; lacking(): void },
): void {
  if (store.state.quietSample) store.set({ quietSample: false })
  const stop = stopOf(store, id)
  const lost = lostJob(store.state, id)
  if (stop) openFix(store, stop, { ...fix, model: () => chooseModel(store, id), prompt: () => actions.askPrompt(id) })
  // Its own job and nothing beside it: the models picked to compare are ordered from once the button says so again.
  else if (lost) void api.reconnect(lost.id).catch(act.failed)
  else actions.run(id)
}

/**
 * Of pictures `ids`, those a run starts and those something keeps from running here, in order; an imported picture,
 * with nothing to make, is in neither, nor is one already queued or under way, whose own run button offers no run.
 */
function runnableOf(store: Store, ids: readonly string[]): { runnable: string[]; blocked: string[] } {
  const made = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe && !busy(store.state.runs.get(id)))
  const blocked = made.filter((id) => stopOf(store, id))
  return { runnable: made.filter((id) => !blocked.includes(id)), blocked }
}

/**
 * Runs those of pictures `ids` that can run, and only those: the kernel would refuse the others anyway, each as a
 * failed run. With none that can, it goes to the first one's fix as its own run button does, selecting it (`select`)
 * where that is its 运行于 chooser, which only the inspector of one picture holds, or its words (`prompt`).
 */
export function runAll(
  store: Store,
  ids: readonly string[],
  fix: { select(id: string): void; lacking(id: string): void; prompt(id: string): void },
): void {
  if (store.state.quietSample) store.set({ quietSample: false })
  const { runnable, blocked } = runnableOf(store, ids)
  if (runnable.length) {
    // One with a lost job waits for that, as its own button does: run, it would order another once the job has come.
    const lost = runnable.flatMap((id) => lostJob(store.state, id) ?? [])
    for (const { id } of lost) void api.reconnect(id).catch(act.failed)
    void act.run(
      store,
      runnable.filter((id) => !lost.some((r) => r.node === id)),
    )
    return
  }
  const first = blocked[0]
  const stop = first === undefined ? null : stopOf(store, first)
  if (first === undefined || !stop) return
  openFix(store, stop, {
    choose: () => {
      fix.select(first)
      choosePlace(store, first)
    },
    model: () => {
      fix.select(first)
      chooseModel(store, first)
    },
    lacking: () => fix.lacking(first),
    prompt: () => {
      fix.select(first)
      fix.prompt(first)
    },
  })
}

/**
 * Opens the 缺 N 项 menu of picture `id`'s run button, as the run key asks where a click on it would: on whichever of its
 * run buttons shows (`useNeeding`). The inspector unfolds, as for 运行于, since its foot holds the button while the card
 * is drawn smaller, and the one of several pictures selected.
 */
export function askNeeds(store: Store, id: string): void {
  store.set({ inspectorFolded: false, needsAsked: id })
}

/**
 * Whether the menu of the run button of pictures `ids` (one, or several selected) is open, its 缺 N 项, the way out of
 * a declined workflow (DeclinedMenu) or of a 质量 the model has none of (TierMenu), or the ways to start (StartMenu), and
 * how to open or close it. `holds` says this is the run button the selection shows, which alone opens as the run key
 * asks (`askNeeds`); every one hears the ask, so none is left over for a button shown later. The menu closes once
 * nothing keeps them from running that it mends, so undoing what met the last need does not open it again by itself.
 */
export function useNeeding(store: Store, ids: readonly string[], holds: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false)
  const asked = useStore(store, (s) => s.needsAsked !== null && ids.includes(s.needsAsked))
  const lacks = useStore(
    store,
    (s) => open && ids.some((id) => lacksOf(s, id) > 0 || declinedOf(s, id) || offTierOf(s, id) || startsOf(s, id)),
  )
  useEffect(() => {
    if (!asked) return
    store.set({ needsAsked: null })
    if (holds) setOpen(true)
  }, [asked, holds, store])
  useEffect(() => {
    if (open && !lacks) setOpen(false)
  }, [open, lacks])
  return [lacks, setOpen]
}

/** The name of picture `id`'s model as the 模型库 shows it, for a message that sends the person there. */
export const modelNameOf = (state: State, id: string): string | undefined => {
  const recipe = readImage(state.doc.nodes[id])?.recipe
  return recipe ? modelTitle(state.backend, state.models.models, recipe) : undefined
}

/**
 * The prompt of the one picture selected, to edit: Enter makes it, Shift+Enter breaks the line, Esc leaves the field.
 * With `asked`, the inspector's, it takes the keys as a run with no prompt asks (`writePrompt`). With `line`, the card's,
 * it expands in place. A card that follows its shot shows the shot's words (`promptOf`), which a change makes its own;
 * left blank, or by 恢复为分镜文字, it follows them again.
 */
export function PromptField({
  store,
  id,
  recipe,
  run,
  asked,
  line,
}: {
  store: Store
  id: string
  recipe: Recipe
  run?: () => void
  asked?: boolean
  line?: boolean
}) {
  const asking = useStore(store, (s) => !!asked && s.writePrompt === id)
  useEffect(() => {
    if (asking) store.set({ writePrompt: null })
  }, [asking, store])
  const text = useStore(store, (s) => promptOf(s.doc, id, recipe).text)
  const shot = useStore(store, (s) => promptOf(s.doc, id, { ...recipe, prompt: '' }).text)
  /** What the field showed as the person began to write, and the picture's own prompt then: none while it follows its shot. */
  const began = useRef<{ text: string; prompt: string }>(undefined)
  const editing = useRef<State['promptDraft']>(null)
  useEffect(
    () => () => {
      if (editing.current && editing.current === store.state.promptDraft) store.set({ promptDraft: null })
    },
    [store, id, text],
  )
  const change = (written: string, was: string) => {
    if (began.current?.text !== was) began.current = { text: was, prompt: recipe.prompt }
    if (!promptSource(store.state.doc, id)) return
    const next = written.trim() ? written : shot
    editing.current = next === text ? null : { id, text: next }
    store.set({ promptDraft: editing.current })
  }
  const commit = (prompt: string) => {
    act.setRecipe(store, id, { prompt }, { prompt: began.current?.prompt ?? recipe.prompt })
    began.current = undefined
    if (editing.current && editing.current === store.state.promptDraft) store.set({ promptDraft: null })
  }
  // A textarea scrolls its own padding, so a field that shows a set number of lines takes its padding from this wrapper
  // instead, which leaves no part of the next line showing under the last.
  return (
    <div className={`prompt-field${line ? ' one-line' : ''}`}>
      <Text
        className="card2d-field"
        value={text}
        focus={asking}
        placeholder="描述你想要的画面，回车生成"
        onCommit={commit}
        onDraft={change}
        onSubmit={() => run?.()}
        onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
      />
      {shot && text !== shot && (
        <button
          type="button"
          className="prompt-restore"
          aria-label="恢复为分镜文字"
          data-tip={line ? '恢复为分镜文字' : undefined}
          onClick={() => act.setRecipe(store, id, { prompt: '' })}
        >
          <Undo />
          {!line && '恢复为分镜文字'}
        </button>
      )}
    </div>
  )
}

/**
 * The prompt of a picture that text `from` feeds by `mode`, as the picture stores it: its own prompt `prompt`, shown as
 * `own`, and the text as a chip with its name, its words in the tip, where they go, after it or else before it; or, when
 * they leave its own out (`replacesOwn`), the chip and the words. Words that name `OWN_PROMPT` take its own inside them
 * however the line joins, so their chip comes first, marked {}, with the prompt they make in its tip. With `unlink`, the
 * chip starts with the way to take the line away, which leaves the picture its own prompt alone: never at the end of the
 * line, where a busy card's stop button comes. A selected card, draft and inspector show the same joined words.
 * An incompatible input stays visible for removal but must never look like part of the outgoing prompt. What its `settings`
 * look like, which goes out with it, is in the joined words.
 */
export function PromptWith({
  store,
  target,
  onMode,
  from,
  mode,
  prompt,
  settings,
  own,
  unlink,
  stacked,
  invalid,
}: {
  store: Store
  target?: string
  onMode?: (mode: TextMode) => void
  from: string
  mode: TextMode | undefined
  prompt: string
  settings: readonly Described[]
  own: ReactNode
  unlink?: () => void
  stacked?: boolean
  invalid?: string | undefined
}) {
  const node = useStore(store, (s) => s.doc.nodes[from])
  const text = useMemo(() => readText(node), [node])
  const [fullOpen, setFullOpen] = useState(true)
  useEffect(() => setFullOpen(true), [target, from, mode])
  const typed = useStore(store, (s) => (target && s.promptDraft?.id === target ? s.promptDraft.text : undefined))
  const words = text?.text ?? ''
  const composed = withSettings(composePrompt(typed ?? prompt, words, mode), settings)
  const wraps = templateJoin(mode, words)
  const replaced = replacesOwn(words, mode)
  const tip = wraps ? composed : words
  const chip = (
    <span className={`prompt-snippet${invalid ? ' invalid' : ''}`}>
      {unlink ? (
        <button className="prompt-unlink" aria-label="断开" data-tip="断开" onClick={unlink}>
          <Unlink />
        </button>
      ) : (
        <TextGlyph />
      )}
      <span className="prompt-snippet-name" data-tip={invalid ?? (tip || undefined)} aria-description={invalid ?? (tip || undefined)}>
        {text?.name}
      </span>
      {!target && !invalid && wraps && (
        <span className="prompt-snippet-wraps" aria-hidden>
          {'{}'}
        </span>
      )}
    </span>
  )
  if (invalid) {
    return (
      <span className={`prompt-with invalid${stacked ? ' stacked' : ''}`}>
        {chip}
        <span className="prompt-invalid">{invalid}</span>
      </span>
    )
  }
  return (
    <div className={`prompt-with-box${stacked ? ' stacked' : ''}`}>
      <span className={`prompt-with${stacked ? ' stacked' : ''}`}>
        {(mode !== 'after' || wraps) && chip}
        {replaced ? (
          target && fullOpen ? (
            prompt.trim() && <span className="prompt-words">原提示词已保留</span>
          ) : (
            <span className={`prompt-words${words.trim() ? '' : ' none'}`}>{words.trim() || '无提示词'}</span>
          )
        ) : (
          own
        )}
        {mode === 'after' && !wraps && chip}
      </span>
      {target && (
        <div className="prompt-summary">
          <button
            type="button"
            className="prompt-full-toggle"
            aria-label="完整提示词"
            aria-expanded={fullOpen}
            data-tip={fullOpen ? '收起完整提示词' : '查看完整提示词'}
            onClick={() => setFullOpen((v) => !v)}
          >
            完整提示词
            <ChevronDown />
          </button>
          {wraps ? (
            <span className="prompt-mode">{wraps}</span>
          ) : onMode ? (
            <Chip
              label={joinName[mode ?? 'replace']}
              menuClass="edge-menu"
              title={replaced ? '原提示词已保留，断开后恢复' : '更改拼接方式'}
            >
              {(close) => <JoinItems mode={mode} pick={onMode} close={close} />}
            </Chip>
          ) : (
            <span className="prompt-mode">{joinName[mode ?? 'replace']}</span>
          )}
          {!!composed.trim() && (
            <button
              type="button"
              className="prompt-copy"
              aria-label="复制完整提示词"
              data-tip="复制完整提示词"
              onClick={() => void navigator.clipboard.writeText(composed).then(() => toast('已复制完整提示词'), act.failed)}
            >
              <Copy />
            </button>
          )}
        </div>
      )}
      {target && fullOpen && (
        <div className="prompt-full-preview" role="region" aria-label="完整提示词" tabIndex={0}>
          {composed.trim() ? composed : '无提示词'}
        </div>
      )}
    </div>
  )
}

/** Words that go out as the person did not write them, as what the settings add is in them; read-only. */
export const FullWords = ({ label, text }: { label: string; text: string }) => (
  <div className="prompt-with-box stacked">
    <div className="prompt-summary">
      <span className="prompt-mode">{label}</span>
    </div>
    <div className="prompt-full-preview" role="region" aria-label={label} tabIndex={0}>
      {text}
    </div>
  </div>
)

/** How many references the model of `recipe` takes, where it says; what `castLack` is told. */
export const mostReferences = (backend: BackendInfo, { model, output }: Pick<Recipe, 'model' | 'output'>): number | undefined =>
  modelInputs(backend, model, output).images.find(({ role }) => role === 'reference')?.max

/**
 * Why not all of setting `one` goes along with its card, whose model takes `most` references: a badge, and its tip; null
 * where it does. In part is no warning.
 */
export function castLack(one: CastMember, most: number | undefined): { badge: string; tip: string; tone?: 'warn' } | null {
  if (one.lacks === 'unsupported') return { badge: '不支持', tip: '不支持：这个模型不支持参考图', tone: 'warn' }
  if (one.lacks === 'full')
    return one.sent.length
      ? { badge: `${one.sent.length}/${one.pictures.length}`, tip: `参考图已满，「${one.name}」带上主图起 ${one.sent.length} 张` }
      : { badge: '超上限', tip: `超上限：不带${one.name}的图${most === undefined ? '' : `，参考图最多 ${most} 张`}`, tone: 'warn' }
  return one.pictures.length || one.kind === 'world' ? null : { badge: '缺图', tip: `「${one.name}」还没有参考图` }
}

/** That a card goes by an older version of setting `name`, and the way on to the one it is at. */
export const OlderVersion = ({ name, update }: { name: string; update: (() => void) | undefined }) => (
  <button
    type="button"
    className="cast-older"
    disabled={!update}
    aria-label={`更新「${name}」`}
    data-tip={update ? `旧版：更新「${name}」` : undefined}
    onClick={update}
  >
    旧版
  </button>
)

/** Who setting `one` of a card is, and that what it is to be without goes nowhere where the model takes no such words. */
export const castTip = (one: CastMember, takesNegative: boolean): string =>
  one.avoid.trim() && !takesNegative ? `不支持反向提示词：不带「${one.name}」的避免项` : `${kindName[one.kind]}：${one.name}`

/** One picture connected into a card (formal or draft), in document order. */
export interface LinkedInput {
  key: string
  role: Role
  from: string
  name: string
  still: string | undefined
  empty: boolean
  remove?: () => void
}

/**
 * The card's media inputs row, shared by PictureCard and DraftCard: thumbnails and role names of connected pictures
 * (preserving order, flagging incompatible/over-limit/empty sources), always-visible placeholders for missing required
 * inputs (e.g. ＋ 首帧 / ＋ 原图), and in `expanded` (selected or draft) clickable optional input entries—one direct
 * button when a single use is available, or an in-card expandable menu (kept inside `[data-node]` so `[data-port-in]`
 * clicks bubble to the canvas port popover) when several uses apply. The settings of its shot (`cast`) follow the connected
 * pictures, by name and kind; `takeOff` takes one off this card.
 */
export function CardInputs({
  store,
  model,
  output,
  linked,
  cast,
  takeOff,
  update,
  takesNegative,
  hasPromptLink,
  expanded,
  mayEdit,
  onFixModel,
}: {
  store: Store
  model: string
  output: MediaKind
  linked: readonly LinkedInput[]
  cast: readonly CastMember[]
  takeOff(entityId: string): void
  /** Has the card go by the version a setting is at. */
  update?: (entityId: string) => void
  takesNegative: boolean
  hasPromptLink: boolean
  expanded: boolean
  mayEdit: boolean
  onFixModel?: () => void
}) {
  const backend = useStore(store, (s) => s.backend)
  const [menuOpen, setMenuOpen] = useState(false)
  const pickerRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!expanded) setMenuOpen(false)
  }, [expanded])
  useEffect(() => {
    if (!menuOpen) return
    const down = (e: PointerEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [menuOpen])

  const knownModel = backend.models.some((m) => m.id === model)
  const spec = modelInputs(backend, model, output)
  const sent = cast.flatMap((one) => one.adds.map(() => 'reference' as const))
  const roles: Socket[] = [...linked.map((i) => i.role), ...sent, ...(hasPromptLink ? ([PROMPT] as const) : [])]
  const issue = knownModel ? inputIssue(backend, model, output, roles) : null

  // Count per declared slot (including legacy aliases) and annotate each linked item in original order.
  const slotTotals = new Map<Role, number>()
  const items = linked.map((item, index) => {
    const slot = knownModel ? inputSlot(backend, model, spec, item.role) : undefined
    const seen = slot ? (slotTotals.get(slot.role) ?? 0) : 0
    if (slot) slotTotals.set(slot.role, seen + 1)
    const label = slot?.name ?? portName[item.role]
    let bad: string | null = null
    let reason: string | null = null
    if (knownModel) {
      if (!slot) {
        bad = '不支持'
        reason = modelBlocker(backend, model, [item.role]) ?? `当前模型不支持${portName[item.role]}`
      } else if (slot.max !== undefined && seen >= slot.max) {
        bad = '超上限'
        reason = `最多添加 ${slot.max} 张${slot.name}`
      } else if (spec.maxImages !== undefined && index >= spec.maxImages) {
        bad = '超上限'
        reason = `最多添加 ${spec.maxImages} 张图片`
      }
    }
    if (!bad && item.empty) {
      bad = '无图'
      reason = `输入「${item.name}」还没有图片`
    }
    return { item, slot, label, bad, reason }
  })

  const hasLast = linked.some((i) => i.role === 'last')
  const required = knownModel
    ? spec.images
        .map((img) => {
          const along = inputSlot(backend, model, spec, 'reference') === img ? sent.length : 0
          const count = (slotTotals.get(img.role) ?? 0) + along
          const min = img.role === 'first' && hasLast ? Math.max(img.min, 1) : img.min
          return { img, count, missing: Math.max(0, min - count) }
        })
        .filter((x) => x.missing > 0)
    : []
  const requiredRoles = new Set(required.map((x) => x.img.role))
  const totalFull = spec.maxImages !== undefined && linked.length >= spec.maxImages
  const optional =
    knownModel && expanded && mayEdit && !totalFull
      ? spec.images.filter((img) => {
          if (requiredRoles.has(img.role)) return false
          const count = slotTotals.get(img.role) ?? 0
          return img.max === undefined || count < img.max
        })
      : []

  // Show the issue banner for real conflicts (unsupported, over-limit, or unsupported prompt); missing required slots
  // already show the button of their own for what is required.
  const hasConflict = items.some((x) => x.bad === '不支持' || x.bad === '超上限') || (knownModel && !spec.prompt && hasPromptLink)
  const unsupported = expanded && cast.some((one) => one.lacks === 'unsupported')
  const conflictText = (hasConflict && issue) || (unsupported ? '这个模型不支持参考图' : null)

  if (!items.length && !cast.length && !required.length && !optional.length && !conflictText) return null

  return (
    <div className="card2d-inputs">
      {(items.length > 0 || cast.length > 0 || required.length > 0 || optional.length > 0) && (
        <div className="card2d-inputs-row">
          {items.map(({ item, label, bad, reason }) => (
            <span
              key={item.key}
              className={`card2d-input-chip${bad ? ' warn' : ''}`}
              style={{ '--hue': roleHue[item.role] } as CSSProperties}
              data-tip={reason ?? `${label}：${item.name}`}
            >
              {item.still ? (
                <img className="card2d-input-thumb" src={thumbUrl(item.still)} alt={item.name} draggable={false} />
              ) : (
                <span className="card2d-input-thumb empty" aria-hidden="true">
                  <Picture />
                </span>
              )}
              <span className="role-dot" />
              <span className="card2d-input-role">{label}</span>
              {bad && <span className="card2d-input-bad">{bad}</span>}
              {mayEdit && item.remove && (
                <button
                  type="button"
                  className="card2d-input-remove"
                  aria-label={`断开「${item.name}」`}
                  data-tip={`断开「${item.name}」`}
                  onClick={item.remove}
                >
                  <Close />
                </button>
              )}
            </span>
          ))}
          {cast.map((one) => {
            const lack = castLack(one, mostReferences(backend, { model, output }))
            const [still] = one.pictures
            return (
              <span
                key={one.entityId}
                className={`card2d-input-chip cast${lack?.tone ? ' warn' : ''}`}
                data-tip={lack?.tip ?? castTip(one, takesNegative)}
              >
                {still ? (
                  <img className="card2d-input-thumb" src={thumbUrl(still)} alt={one.name} draggable={false} />
                ) : (
                  <span className="card2d-input-thumb empty" aria-hidden="true">
                    <TextGlyph />
                  </span>
                )}
                <span className="card2d-input-name">{one.name}</span>
                <small>{kindName[one.kind]}</small>
                {!lack && one.pictures.length > 1 && <small>{one.pictures.length} 张</small>}
                {lack && <span className="card2d-input-bad">{lack.badge}</span>}
                {one.older && <OlderVersion name={one.name} update={mayEdit && update ? () => update(one.entityId) : undefined} />}
                {mayEdit && (
                  <button
                    type="button"
                    className="card2d-input-remove"
                    aria-label={`去掉「${one.name}」`}
                    data-tip={`去掉「${one.name}」`}
                    onClick={() => takeOff(one.entityId)}
                  >
                    <Close />
                  </button>
                )}
              </span>
            )
          })}
          {required.map(({ img, missing }) => (
            <button
              key={`req-${img.role}`}
              type="button"
              className="card2d-input-add required"
              style={{ '--hue': roleHue[img.role] } as CSSProperties}
              data-port-in={img.role}
              disabled={!mayEdit}
              aria-label={`添加${img.name}`}
              data-tip={`必选：请添加${img.name}`}
            >
              <Plus />
              <span>{missing > 1 ? `${img.name}（缺 ${missing}）` : img.name}</span>
            </button>
          ))}
          {optional.length === 1 &&
            optional[0] &&
            (() => {
              const only = optional[0]
              const count = slotTotals.get(only.role) ?? 0
              const cap = only.max !== undefined ? `（${count}/${only.max}）` : ''
              return (
                <button
                  type="button"
                  className="card2d-input-add"
                  style={{ '--hue': roleHue[only.role] } as CSSProperties}
                  data-port-in={only.role}
                  aria-label={`添加${only.name}`}
                  data-tip={`添加${only.name}${cap}`}
                >
                  <Plus />
                  <span>{only.name}</span>
                  {only.max !== undefined && count > 0 && <small>{`${count}/${only.max}`}</small>}
                </button>
              )
            })()}
          {optional.length > 1 && (
            <span className="card2d-input-picker" ref={pickerRef}>
              <button
                type="button"
                className="card2d-input-add"
                aria-expanded={menuOpen}
                aria-label="添加输入"
                data-tip={`添加输入：${optional.map((o) => o.name).join('、')}`}
                onClick={() => setMenuOpen((o) => !o)}
              >
                <Plus />
                <span>添加输入</span>
                <ChevronDown />
              </button>
              {menuOpen && (
                <div className="card2d-input-menu" role="menu" aria-label="选择输入用途">
                  {optional.map((img) => {
                    const count = slotTotals.get(img.role) ?? 0
                    return (
                      <button
                        key={img.role}
                        type="button"
                        role="menuitem"
                        className="card2d-input-option"
                        style={{ '--hue': roleHue[img.role] } as CSSProperties}
                        data-port-in={img.role}
                        onClick={() => setMenuOpen(false)}
                      >
                        <span className="role-dot" />
                        <span>{img.name}</span>
                        {img.max !== undefined && <small>{`${count}/${img.max}`}</small>}
                      </button>
                    )
                  })}
                </div>
              )}
            </span>
          )}
        </div>
      )}
      {conflictText && (
        <div className="card2d-input-issue" role="status">
          <Alert />
          <span>{conflictText}</span>
          {onFixModel && mayEdit && (
            <button type="button" className="link" onClick={onFixModel}>
              换模型
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** What the 模型 and 运行于 menus read, only while one is open, and where their 填写密钥 leads, closing it. */
function useMenuReads(store: Store, close: () => void) {
  return {
    store,
    doc: useStore(store, (s) => s.doc),
    info: useStore(store, (s) => s.backend),
    library: useStore(store, (s) => s.models.models),
    gpu: useStore(store, (s) => s.gpu),
    onKeys: (plugin: string) => {
      close()
      jump(store, placeAt('engine', plugin))
    },
  }
}

/** A recipe's 模型 chip's menu. */
function ModelChoice({ store, edit, recipe, close }: { store: Store; edit: RecipeEdit; recipe: Recipe; close(): void }) {
  const reads = useMenuReads(store, close)
  return (
    <ModelMenu
      {...reads}
      listed={recipeRows(reads.info, recipe, edit.inputs?.(reads.doc) ?? edit.roles(reads.doc))}
      picked={recipe.model}
      tier={recipe.tier}
      pick={(model) => edit.set(fitChange(recipe, { model }, reads.info))}
      close={close}
    />
  )
}

/** The 模型 chip's menu of a field that picks a model for engine task `task`, as an edit step's does: 自动 or one that can. */
export function TaskModelChoice({
  store,
  task,
  model,
  pick,
  close,
}: {
  store: Store
  task: string
  model: string
  pick(model: string): void
  close(): void
}) {
  const reads = useMenuReads(store, close)
  return <ModelMenu {...reads} listed={taskRows(reads.info, task)} picked={model} auto tier="" pick={pick} close={close} />
}

/** The 运行于 chip's menu of `model`, named as `refs` record it where nothing here does, with what a run at `tier` costs at each place. */
export function PlaceChoice({
  store,
  model,
  node,
  refs,
  tier,
  close,
}: {
  store: Store
  model: string
  /** The picture whose 运行于 this is, whose check tells the time where it runs (PlaceChooser). */
  node?: string | undefined
  refs?: Recipe['refs']
  tier: string
  close(): void
}) {
  const reads = useMenuReads(store, close)
  return (
    <PlaceChooser
      {...reads}
      model={model}
      {...(node === undefined ? {} : { node })}
      {...(refs && { refs })}
      tier={tier}
      ask={placeOf(reads.info, model) === undefined}
      choose={(b) => void api.runOn(model, b).then(close, act.failed)}
    />
  )
}

/** A chip's value, cut short with an ellipsis rather than wrapped, after its icon and before the chip's ⌄. */
export const Value = ({ icon, children }: { icon?: ReactNode; children: ReactNode }) => (
  <>
    {icon}
    <span className="card2d-value">{children}</span>
  </>
)

/** The world px the word 不支持 adds to a chip, with the gap before it (canvas2d.css). */
const OFF = 5 + textWidth(BLOCKED.unsupported, 12)

/**
 * A recipe's 质量 chip, on its card and in the inspector alike, `mixed` in its place where several pictures differ in
 * it. One the model has none of (`lacksTier`) says 不支持 and why, so the setting that keeps the recipe from running is
 * seen where it is changed; `bare`, on a card too narrow for that word, its colour and tip alone say it.
 */
export function TierChip({
  model,
  recipe,
  mixed,
  title = '质量',
  bare = false,
  set,
}: {
  model: BackendModel
  recipe: Recipe
  mixed?: string | undefined
  title?: string
  bare?: boolean
  set(patch: Partial<Recipe>): void
}) {
  const word = mixed ?? tierName(recipe.tier, model)
  const off = mixed === undefined && lacksTier(model, recipe.tier)
  return (
    <Chip
      label={
        <>
          <Value>{word}</Value>
          {off && !bare && <span className="card2d-warn">{BLOCKED.unsupported}</span>}
        </>
      }
      title={off ? blockedTip('unsupported', unfitWords.tier(model.name, word)) : title}
      warn={off}
    >
      {(close) => <TierItems model={model} recipe={recipe} mixed={mixed !== undefined} set={set} close={close} />}
    </Chip>
  )
}

/**
 * A recipe's 模型 chip, on its card and in the inspector alike: its model by name, opening the model picker. `shown`
 * opens and closes it from elsewhere too.
 */
export function ModelChip({
  store,
  edit,
  recipe,
  shown,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  shown?: readonly [boolean, (open: boolean) => void] | undefined
}) {
  const name = useStore(store, (s) => modelTitle(s.backend, s.models.models, recipe))
  // Its menu, as wide as its rows of details, opens at the chip, below or above it inside the window: opened beside the
  // card, as `wide` places one, it read as detached from what it changes.
  return (
    <Chip label={<Value icon={<Models />}>{name}</Value>} title={`模型：${name}`} menuClass="wide" {...(shown ? { shown } : {})}>
      {(close) => <ModelChoice store={store} edit={edit} recipe={recipe} close={close} />}
    </Chip>
  )
}

/**
 * A recipe's 运行于 chip, on its card and in the inspector alike: where its model runs, by the kind of place, or
 * 选择位置 until it is told, opening the chooser. `choosing` opens and closes it from elsewhere too.
 */
export function PlaceChip({
  store,
  recipe,
  node,
  choosing,
}: {
  store: Store
  recipe: Recipe
  /** The picture whose recipe it is; none for several at once, or one not made yet. */
  node?: string | undefined
  choosing?: readonly [boolean, (open: boolean) => void] | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const at = placeOf(backend, recipe.model)
  const where = at === undefined ? undefined : backend.backends.find((b) => b.id === at)
  const blocked = runBlocker(backend, recipe.model, envs)
  const place = at === undefined ? '选择位置' : placeName(backend, at).name
  const kind = where?.machine ? <Machine /> : where?.cloud ? <Globe /> : <Monitor />
  return (
    <Chip
      label={<Value icon={kind}>{place}</Value>}
      title={blocked?.reason ?? `运行于：${place}`}
      warn={!!blocked}
      wide
      {...(choosing ? { shown: choosing } : {})}
    >
      {(close) => <PlaceChoice store={store} model={recipe.model} node={node} refs={recipe.refs} tier={recipe.tier} close={close} />}
    </Chip>
  )
}

/** What the chip of a recipe's shape says: its aspect, or a video's length, which takes its place. */
const shapeWord = (recipe: Recipe): string => (recipe.output === 'video' ? `${recipe.duration} 秒` : shapeOf(recipe.width, recipe.height))

/** The shape picture `p` shows, where its edit steps gave it another than it was made in. */
function editedShape(p: ImageParams | null): string | undefined {
  const [made, shown] = [p?.results[p.current], p && shownResult(p)]
  if (!made || !shown || kindOf(shown) !== 'image') return undefined
  const [from, now] = [made, shown].map((r) => shapeOf(r.width, r.height))
  return now === from ? undefined : now
}

/** A recipe's 画幅 chip, by its aspect, or that its picture is `shown` in once edited; or a video's 时长 in its place. */
function ShapeChip({
  edit,
  recipe,
  model,
  shown,
}: {
  edit: RecipeEdit
  recipe: Recipe
  model: BackendModel | undefined
  shown?: string | undefined
}) {
  const video = recipe.output === 'video'
  const Items = video ? DurationItems : SizeItems
  return (
    <Chip
      label={<Value>{shown ?? shapeWord(recipe)}</Value>}
      title={video ? `视频时长 ${recipe.duration} 秒` : `${shown ? `编辑后 ${shown}，生成` : ''}尺寸 ${recipe.width} × ${recipe.height}`}
    >
      {(close) => <Items model={model} recipe={recipe} set={edit.set} close={close} />}
    </Chip>
  )
}

/**
 * The model of `recipe`, and which of its chips have something to choose: 运行于, 质量, also where the recipe is at one
 * the model has none of (`off`), and its shape.
 */
function choicesOf(backend: BackendInfo, recipe: Recipe) {
  const model = backend.models.find((m) => m.id === recipe.model)
  const taken = takes(backend, recipe)
  const off = lacksTier(model, recipe.tier)
  return {
    model,
    placed: hasPlace(backend, recipe.model),
    off,
    tiered: !!model && (model.tiers.length > 1 || off),
    sized: recipe.output === 'video' ? taken.duration : taken.size,
  }
}

/**
 * The chips of a new picture's recipe on the empty canvas (Starters), which has room for them all: 模型, 运行于, 画幅
 * and 质量. `choosing` opens and closes the 运行于 chooser from elsewhere too.
 */
export function RecipeChips({
  store,
  edit,
  recipe,
  choosing,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  choosing: readonly [boolean, (open: boolean) => void]
}) {
  const { model, placed, tiered, sized } = choicesOf(
    useStore(store, (s) => s.backend),
    recipe,
  )
  return (
    <>
      <ModelChip store={store} edit={edit} recipe={recipe} />
      {placed && <PlaceChip store={store} recipe={recipe} choosing={choosing} />}
      {sized && <ShapeChip edit={edit} recipe={recipe} model={model} />}
      {model && tiered && <TierChip model={model} recipe={recipe} title={`质量：${tierName(recipe.tier, model)}`} set={edit.set} />}
    </>
  )
}

/**
 * Whether `model` has a place to run: one is chosen, or a backend offers it. With none, its 运行于 has nothing to choose
 * from, which a card shows by leaving the chip out and the inspector by NoPlace.
 */
export const hasPlace = (backend: BackendInfo, model: string): boolean =>
  placeOf(backend, model) !== undefined || placesOf(backend, model).length > 0

/**
 * The inspector's 运行于 of a model that has no place to run (`hasPlace`): greyed where its chip would be, as 未安装,
 * beside the one way to a place, 去引擎与平台, as the 缺 N 项 menu offers it; a chooser with nothing in it never opens.
 * For a workflow whose engine is not there (`engineBlocker`), it says that engine's state and names it, and the way
 * leads to its card, or its remote machine's, unless only the owner sees to the engine, when there is no way. While the
 * backends are still found, none offering the model is no sign that none runs it, so it says they are starting.
 */
export function NoPlace({ store, recipe }: { store: Store; recipe: Recipe }) {
  const backend = useStore(store, (s) => s.backend)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const stop = engineBlocker({ backend, plugins, envs, principal }, recipe)
  const engine = stop?.engine
  const way = engineWay(plugins.plugins, stop)
  const told: NonNullable<PlaceBlocker['engine']> =
    engine ??
    (backend.starting ? { state: 'stopped', why: '引擎与平台正在启动' } : { state: 'uninstalled', why: '没有能运行这个模型的引擎或平台' })
  return (
    <span className="need-ways">
      <Unavailable look="chip" reason={told.state} why={told.why}>
        <Value icon={<Monitor />}>选择位置</Value>
      </Unavailable>
      {stop?.fix !== 'wait' && (
        <button className="link" onClick={() => jump(store, way.at)}>
          {way.label}
        </button>
      )}
    </span>
  )
}

/**
 * ⚙ of picture `id`'s card: opens its settings in the inspector, selecting it alone first (`solo` says it is), and
 * folds them again, pressed while they show. A page that may not edit reads them there too, so it is never locked.
 */
export function PanelButton({ store, id, solo, select }: { store: Store; id: string; solo: boolean; select(id: string): void }) {
  const folded = useStore(store, (s) => s.inspectorFolded)
  const key = useKeyOf(store)
  const open = solo && !folded
  const label = `参数面板 ${key('inspector')}`
  return (
    <button
      className="card2d-icon"
      aria-label={label}
      aria-pressed={open}
      data-tip={label}
      onClick={() => {
        if (!solo) select(id)
        store.set({ inspectorFolded: open })
      }}
    >
      <Settings />
    </button>
  )
}

/**
 * The control row: 张数, 模型, 运行于, 质量 (for a model that has several, or not the recipe's), 比例 or, for a video, 时长 (for a model that
 * takes it, `takes`), `settings`, and `run` at the end, which says `runText`. On a card too narrow for all of them in
 * one row, each part measured by what it says, it is two: 模型 and 运行于, then the rest. A row too narrow still gives
 * up parts in the order GIVING says.
 * `choosing` opens and closes the 运行于 chooser, which a run that must first be told where opens. `locked`, on a page
 * that may not edit, greys all but `settings`.
 */
export function ControlRow({
  store,
  edit,
  recipe,
  w,
  run,
  apart,
  choosing,
  settings,
  settingsText,
  locked = false,
  runText,
  node,
  stop,
}: {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  w: number
  run?: ReactNode
  /**
   * What takes `run`'s place while the picture's run is under way or just stopped, never greyed with the rest: the stop
   * stays where the run button was, so a click as the run ends lands on that button again, not on something else.
   */
  stop?: ReactNode
  /** `run` with its 缺 N 项 apart from it, for a bare row of two, which puts `lacks` in the first row. */
  apart?: { lacks: ReactNode; run: ReactNode } | undefined
  /** What `run` shows; without it, the longest word a run button says of the recipe. */
  runText?: RunText
  choosing?: readonly [boolean, (open: boolean) => void]
  /**
   * ⚙: a made picture's opens the inspector (PanelButton), which holds what the row leaves out. A new picture not made
   * yet has none, so its settings are a menu of what the row left out too, which the row never leaves out itself.
   */
  settings: ReactNode | ((left: LeftOut) => ReactNode)
  /** What ⚙ says beside its icon, as a new picture's 对比 N, which widens it by its words and ⌄. */
  settingsText?: string | undefined
  locked?: boolean
  /** The picture whose row it is; none for one not made yet. */
  node?: string
}) {
  const backend = useStore(store, (s) => s.backend)
  const { model, placed, off, tiered, sized } = choicesOf(backend, recipe)
  const { set } = edit
  const tierWord = tierName(recipe.tier, model)
  const unit = recipe.output === 'video' ? '段' : '张'
  const shared = (
    <span className="card2d-shared">
      <ModelChip store={store} edit={edit} recipe={recipe} />
      {placed && <PlaceChip store={store} recipe={recipe} node={node} choosing={choosing} />}
    </span>
  )
  const count = (
    <span className="card2d-count-step" role="group" aria-label="数量" data-tip="数量">
      <button aria-label={`少一${unit}`} disabled={recipe.count <= 1} onClick={() => set({ count: recipe.count - 1 })}>
        <Minus />
      </button>
      <b>{recipe.count}</b>
      <button aria-label={`多一${unit}`} disabled={recipe.count >= MOST} onClick={() => set({ count: recipe.count + 1 })}>
        <Plus />
      </button>
    </span>
  )
  // Greyed in place on a page that may not edit; the fieldset draws no box of its own, so the row lays out the same.
  const lock = (parts: ReactNode) =>
    locked ? (
      <fieldset className="card2d-lock" disabled>
        {parts}
      </fieldset>
    ) : (
      parts
    )
  // The rows count the longest word the run button says of the recipe, without an estimate, whether it shows or not,
  // so a card keeps its rows as it is selected or left, and whether its estimate arrives or not.
  const longest: RunText = { word: runLabel(undefined, 'fresh', recipe), estimate: null }
  const shown = runText ?? longest
  const first = [PART.shared, placed && PART.shared]
  const tierWidth = tiered && chipWidth(tierWord)
  const offWidth = off ? OFF : 0
  // A video's length takes its shape's place on the card; ⚙ still changes its shape.
  // A step that crops or extends the picture leaves it another shape than its recipe's.
  const edited = useStore(store, (s) => (node === undefined ? undefined : editedShape(readImage(s.doc.nodes[node]))))
  const shapeWidth = sized && chipWidth(edited ?? shapeWord(recipe))
  const menu = typeof settings === 'function'
  const gearWidth = settingsText ? ICON + chipWidth(settingsText) : menu ? PART.menu : PART.more
  // The first row is laid out apart from the rest, so the second never borrows its leftover width.
  const one = fits([...first, PART.count, tierWidth && tierWidth + offWidth, shapeWidth, gearWidth, runWidth(longest)], w)
  // Of two rows, the first gives where it is too narrow, so ⚙ stands there for a model that may charge, which leaves the
  // price room beside the run button on a card as wide as a new one.
  const aloft = !one && !apart && mayCharge(backend, recipe.model) && fits([...first, gearWidth], w)
  const ways = GIVING.map((g, i) => ({ ...g, gear: g.gear || menu || aloft, apart: !one && !!apart && i >= BARE }))
  const room =
    ways.find((g) =>
      fits(
        [
          ...(one ? first : []),
          PART.count,
          g.tier && tierWidth && tierWidth + (g.off ? offWidth : 0),
          g.shape && shapeWidth,
          g.gear && !aloft && gearWidth,
          runWidth(g.apart ? { ...shown, badge: undefined } : shown, g.tight, g.priced),
        ],
        w,
        g.tight ? TIGHT : GAP,
      ),
    ) ?? ways[ways.length - 1]!
  const gear = room.gear && (menu ? settings({ shape: sized && !room.shape, tier: tiered && !room.tier }) : settings)
  const row = (
    <div
      className={['card2d-row', room.tight && 'tight', room.tight && room.priced && shown.estimate && !stop && 'priced']
        .filter(Boolean)
        .join(' ')}
    >
      {lock(
        <>
          {count}
          {one && shared}
          {model && tiered && room.tier && (
            <TierChip model={model} recipe={recipe} title={`质量：${tierWord}`} bare={!room.off} set={set} />
          )}
          {sized && room.shape && <ShapeChip edit={edit} recipe={recipe} model={model} shown={edited} />}
        </>,
      )}
      {!aloft && gear}
      {stop ?? lock(room.apart ? apart?.run : run)}
    </div>
  )
  if (one) return row
  return (
    <>
      <div className="card2d-row">
        {lock(
          <>
            {shared}
            {room.apart && apart?.lacks}
          </>,
        )}
        {aloft && gear}
      </div>
      {row}
    </>
  )
}

/** The control row of the one picture selected, on a page that may run, with its run button (RunGo). */
export function SoloControls({
  store,
  id,
  recipe,
  w,
  made,
  run,
  freshness,
  also,
  go,
  choosing,
  needing,
  select,
  locked,
  stop,
}: {
  store: Store
  id: string
  recipe: Recipe
  w: number
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  also: ModelPick[] | undefined
  go(): void
  choosing: readonly [boolean, (open: boolean) => void]
  needing: readonly [boolean, (open: boolean) => void]
  select(id: string): void
  locked: boolean
  /** The run's stop while it is under way, in the run button's place (ControlRow). */
  stop?: ReactNode
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const others = othersOf(
    also,
    recipe,
    backend,
    inputEdges(doc, id).map((e) => e.role),
  )
  // Worked out here once, for the button and for the room the row gives it.
  const said = useRunGo(store, id, recipe, made, run, freshness, others)
  return (
    <ControlRow
      store={store}
      edit={act.pictureEdit(store, id)}
      recipe={recipe}
      node={id}
      w={w}
      run={<RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} />}
      apart={
        said.needs
          ? {
              lacks: <LacksMenu store={store} id={id} recipe={recipe} made={made} shown={needing} />,
              run: <RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} lacksApart />,
            }
          : undefined
      }
      runText={said.text}
      choosing={choosing}
      settings={<PanelButton store={store} id={id} solo select={select} />}
      locked={locked}
      stop={stop}
    />
  )
}

/**
 * What keeps picture `id`'s recipe from running, else what running it takes and costs with its own model and `others`:
 * where it runs, the files and plugins it lacks, or a backend's refusal, as 「无法生成：why」. Its readiness is worked
 * out here and its run checked with the backends, so only what is mounted for the selection reads them. That it has no
 * words yet keeps back no price: its run button asks for them (`runOrFix`), and Enter in their field runs it at once.
 */
function useRunCheck(store: Store, id: string, recipe: Recipe, made: Provenance | undefined, others: ModelPick[]) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const check = useCheck(store, id, others)
  const steps = useStepsCost(store, id)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const principal = useStore(store, (s) => s.principal)
  const placed = placeStop({ backend, plugins, envs, principal }, recipe)
  const lacks = useLacks(store, recipe, made)
  // The sample board's cards say nothing of what they lack until one is run, the backend's refusal included.
  const quiet = useStore(store, quietSample)
  const needs = placed ? null : lacks
  const blocked = placed ?? (needs ? null : unsupported(backend, recipe))
  const input = quiet ? null : cardInputIssue(backend, recipe, runSockets(doc, id, recipe, backend))
  const answers = input || quiet ? null : check
  const refused = answers?.find((c) => !c.unavailable && !c.result.ok)
  const unasked = answers?.find((c) => c.unavailable)
  const refusal = refused
    ? { label: '无法生成', tip: `无法生成：${refused.result.reason || '引擎不支持当前参数，请检查模型设置。'}` }
    : unasked
      ? // A run asked for meanwhile waits for the engine, so the button stays one to press.
        backend.starting
        ? { label: BLOCKED.stopped, tip: blockedTip('stopped', '正在启动引擎') }
        : {
            label: '未能预检',
            tip: unasked.result.reason ? `未能预检：${unasked.result.reason}` : '未能完成生成前检查，请检查引擎或平台连接。仍可尝试生成。',
          }
      : undefined
  // Until the backends answer there is no estimate at all: a part of one, the cost a place is known to charge without
  // the time its check tells, would read as the whole.
  const left = useStore(store, (s) => leftOf(s.runs.get(id), recipe.count))
  // A run makes the picture and then runs its edit steps that are on, up to the first that cannot run, so it takes and
  // costs both, and says neither until both are known.
  const answered = blocked || needs || input || refusal || !steps ? null : pressCost(recipe, left, others, check, steps, backend)
  // A platform whose check tells no time still has the time its model's runs here took, as a new picture's button says.
  const usual = useStore(store, (s) => usualSeconds(s.backend, s.doc, recipe))
  const seconds = answered?.seconds ?? usual
  const estimated: RunCost | null = answered && {
    ...(seconds === undefined ? {} : { seconds: seconds + (steps?.seconds ?? 0) }),
    costs: answered.costs,
    unpriced: answered.unpriced,
    said: { [id]: answered.said },
  }
  const rate = useServerRate(store, [recipe.model, ...others.map((o) => o.model)])
  // Whatever keeps the recipe from running now, a job lost is at its platform already, and waiting for it costs nothing.
  const lost = useStore(store, (s) => lostJob(s, id))
  useDrawn(store, lost ? null : estimated?.said)
  if (lost) {
    return { lost, blocked: awayStop(lost), needs: null, input: null, refusal: undefined, estimated: null, unknownCost: false, rate: null }
  }
  return { lost, blocked, needs, input, refusal, estimated, unknownCost: !!estimated?.unpriced, rate, stop: steps?.stop }
}

/**
 * The files and plugins `recipe` lacks to run here (`readiness`), with the fill that takes those offered; null for none,
 * for no recipe, as an imported picture has, and on the sample board until a card of it is run (`quietSample`).
 */
export function useLacks(store: Store, recipe: Recipe | null, made: Provenance | undefined) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const quiet = useStore(store, quietSample)
  const ready = recipe && !quiet && readiness(recipe, backend, library, plugins, made)
  return ready && 'needs' in ready ? ready : null
}

/**
 * The 缺 N 项 menu of a card that shows no run button, one hovered or among several selected, where its 重试 opens it
 * (`shown`) as the run button's does on the one card selected; nothing once the recipe lacks nothing.
 */
export function LacksMenu({
  store,
  id,
  recipe,
  made,
  shown,
}: {
  store: Store
  id: string
  recipe: Recipe
  made: Provenance | undefined
  shown: readonly [boolean, (open: boolean) => void]
}) {
  const needs = useLacks(store, recipe, made)
  return (
    needs && (
      <ReadinessChip
        store={store}
        state={needs}
        shown={shown}
        pictures={() => [id]}
        onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
      />
    )
  )
}

/**
 * The inspector's foot while the card of the one picture selected holds its run button: what a run would take and cost,
 * or what keeps it from running, so the inspector says it wherever the button is, and goes to fix it as the button
 * does (`openPlaceFix`), its menu opening here.
 */
export function RunSummary({
  store,
  id,
  recipe,
  made,
  others,
  needing,
}: {
  store: Store
  id: string
  recipe: Recipe
  made: Provenance | undefined
  others: ModelPick[]
  /** Whether its 缺 N 项 menu is open and how to open it, as a run of the description's Enter does. */
  needing: readonly [boolean, (open: boolean) => void]
}) {
  const { blocked, needs, input, refusal, estimated } = useRunCheck(store, id, recipe, made, others)
  const backend = useStore(store, (s) => s.backend)
  const free = runsFree(backend, [recipe.model, ...others.map((o) => o.model)])
  const rate = useServerRate(store, [recipe.model, ...others.map((o) => o.model)])
  const warning = useRef<HTMLSpanElement>(null)
  return (
    <span className="inspector-summary">
      {blocked ? (
        <span ref={warning}>
          <button
            className="card2d-warn"
            data-tip={blocked.reason}
            onClick={() =>
              openPlaceFix(store, blocked, {
                choose: () => choosePlace(store, id),
                model: () => chooseModel(store, id),
                lacking: () => needing[1](true),
              })
            }
          >
            {blocked.label}
          </button>
          {blocked.fix === 'swap' && (
            <DeclinedMenu store={store} anchor={warning} shown={needing} rows={[{ model: recipe.model, ids: [id] }]} />
          )}
          {blocked.fix === 'tier' && <TierMenu store={store} anchor={warning} shown={needing} ids={[id]} />}
          {startsFrom(backend, blocked) && <StartMenu store={store} anchor={warning} shown={needing} />}
        </span>
      ) : input ? (
        <span className="card2d-warn" data-tip={input}>
          {inputShortLabel(input)}
        </span>
      ) : (
        refusal && (
          <span className="card2d-warn" data-tip={refusal.tip}>
            {refusal.label}
          </span>
        )
      )}
      <Estimate estimate={estimated} free={free} rate={rate} />
      {needs && (
        <ReadinessChip
          store={store}
          state={needs}
          shown={needing}
          pictures={() => [id]}
          onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
        />
      )}
      <BudgetLeft store={store} />
    </span>
  )
}

/** What is left of the project's budget, in its currency, beside what a run is about to cost; nothing without a budget. */
export function BudgetLeft({ store }: { store: Store }) {
  const budget = useStore(store, (s) => s.preferences.budget)
  const spent = useProjectSpent(store)
  if (!budget) return null
  const inBudget = spent.find((c) => c.currency === budget.currency)?.amount ?? 0
  return (
    <Stat label="本项目预算还剩" mono>
      {money({ amount: Math.max(0, budget.amount - inBudget), currency: budget.currency })}
    </Stat>
  )
}

/** What pictures `ids` are counted in: 段 for videos, 张 for pictures, and 项 for some of each. */
export function unitOf(doc: ProjectDocument, ids: readonly string[]): string {
  const videos = ids.filter((id) => readImage(doc.nodes[id])?.recipe?.output === 'video').length
  return !videos ? '张' : videos === ids.length ? '段' : '项'
}

/**
 * What `pictures` lack to run here (`readiness`), each with its needs, and the fill of each that has one, as the recipe
 * change that takes it; none on the sample board until a card of it is run (`quietSample`). The reads draw the caller
 * again as the models, plugins or backend change.
 */
export function useLacking(store: Store, pictures: { id: string; recipe: Recipe; made: Provenance | undefined }[]) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const quiet = useStore(store, quietSample)
  const lacking = (quiet ? [] : pictures).flatMap((p) => {
    const ready = readiness(p.recipe, backend, library, plugins, p.made)
    return ready && 'needs' in ready ? [{ ...p, ...ready }] : []
  })
  const fills = lacking.flatMap(({ id, recipe, fill }) => (fill ? [{ id, recipe: { ...recipe, ...fill } }] : []))
  return { lacking, fills }
}

/** Whether `run` waits in the queue or is under way, which a cancel ends. */
const busy = (run: RunState | undefined): run is RunState & { state: 'queued' | 'running' } =>
  run?.state === 'queued' || run?.state === 'running'

/**
 * The run button of several pictures selected, or of a frame's, in the inspector's foot as the one picture's is; while
 * any of them is queued or under way, what the set's run has done and the one button that cancels it all (`SetRun`).
 */
export function RunAll({ store, ids, actions }: { store: Store; ids: string[]; actions: Pick<CardActions, 'select' | 'askPrompt'> }) {
  const runs = useStore(store, (s) => s.runs)
  const going = ids.flatMap((id) => {
    const run = runs.get(id)
    return busy(run) ? [run] : []
  })
  return going.length ? <SetRun store={store} ids={ids} going={going} /> : <RunSet store={store} ids={ids} actions={actions} />
}

/**
 * A set's run while `going`, its runs queued or under way: 排队中 until one starts, then 生成中 with how many of the
 * pictures it goes through are done and a bar of the whole, each one under way counted by its own share done. No
 * estimate, as the one picture's button shows none while it runs. One worded button cancels every run of the set; it
 * says 取消排队, as the one picture's does, only while every run still waits in the app's queue.
 */
function SetRun({ store, ids, going }: { store: Store; ids: readonly string[]; going: (RunState & { state: 'queued' | 'running' })[] }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  // Those a run can go through: made from a recipe, or an imported one with edit steps, and any with a run listed, so
  // every run cancelled here is counted; an imported one stays counted once its steps' run ends. One that cannot run
  // here, such as a grid's cell its model does not take, was skipped, so it is not counted until a run of it is.
  const { blocked } = runnableOf(store, ids)
  const counted = ids.filter((id) => {
    const p = readImage(doc.nodes[id])
    return p && (runs.has(id) || ((p.recipe || stepsOf(p).length > 0) && !blocked.includes(id)))
  })
  // Done once it has a result and no run of it waits, goes or has failed.
  const done = counted.filter((id) => {
    const p = readImage(doc.nodes[id])
    return p?.results[p.current] !== undefined && !runs.has(id)
  }).length
  const started = going.filter((r) => r.state === 'running' && !waiting(r))
  const share = started.reduce((sum, r) => sum + (r.state === 'running' ? r.progress : 0), done) / Math.max(counted.length, 1)
  const ending = going.every(isStopping)
  const restart = ending && going.some(isUnanswered)
  const label = ending ? '正在停止' : `全部${cancelLabel(going.find((r) => r.state !== 'queued' && !isStopping(r)) ?? going[0])}`
  return (
    <>
      <span className="inspector-summary">
        {started.length ? (
          <Meter value={share} label="生成中" valueText={`${done}/${counted.length}`} progress />
        ) : (
          <Stat label="排队中" mono>
            {going.length} {unitOf(doc, counted)}
          </Stat>
        )}
      </span>
      <span className="card2d-go">
        <button
          className="card2d-run"
          data-tip={restart ? RESTART_TIP : undefined}
          disabled={ending && !restart}
          onClick={() => (restart ? act.restartEngine() : void act.cancelRuns(store, going))}
        >
          {restart ? <Again /> : <Stop />}
          <span className="card2d-value">{restart ? RESTART : label}</span>
        </button>
      </span>
    </>
  )
}

/**
 * The run button of a set none of whose runs waits or goes: 全部生成, or 全部重新生成 once each has a result, and above it
 * what running them all takes and costs, what is left of the budget, and what any of them lacks, each file or plugin
 * once, whose way forward is taken in every picture that lacks it. Only those that can run here are run, which the
 * button counts (生成 M/N 张, 段 or 项); with none that can, it is greyed and goes to the first one's fix (`runAll`).
 */
function RunSet({ store, ids, actions }: { store: Store; ids: string[]; actions: Pick<CardActions, 'select' | 'askPrompt'> }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  // `runnableOf` reads the store as it is; the reads above draw the button again as what it reads changes.
  const { runnable, blocked } = runnableOf(store, ids)
  const estimated = useEstimate(store, runnable)
  useDrawn(store, estimated?.said)
  const needing = useNeeding(store, ids, true)
  const key = useKeyOf(store)
  const { lacking, fills } = useLacking(
    store,
    ids.flatMap((id) => {
      const p = readImage(doc.nodes[id])
      return p?.recipe ? [{ id, recipe: p.recipe, made: p.results[p.current]?.made?.provenance }] : []
    }),
  )
  const needs = [...new Map(lacking.flatMap((l) => l.needs).map((n) => [JSON.stringify(n), n])).values()]
  const models = runnable.flatMap((id) => readImage(doc.nodes[id])?.recipe?.model ?? [])
  const free = runsFree(backend, models)
  const rate = useServerRate(store, models)
  const pictures = [...runnable, ...blocked]
  const unit = unitOf(doc, pictures)
  const mixed = runnable.length > 0 && blocked.length > 0
  // As the one picture's button says 重新生成 once it has a result (`runLabel`), so does this one once each of them it
  // runs has, as a finished grid's cells have, whose cells that cannot run never had one.
  const runs = mixed ? runnable : pictures
  const again =
    runs.length > 0 &&
    runs.every((id) => {
      const p = readImage(doc.nodes[id])
      return p?.results[p.current] !== undefined
    })
  // While each it runs has a job that was lost, it only waits for those, as the one picture's button does.
  const requests = useStore(store, (s) => s.openRequests)
  const lost = runs.flatMap((id) => lostJob({ openRequests: requests }, id) ?? [])
  const waits = runs.length > 0 && lost.length === runs.length
  const waited = {
    ...(lost.every(isDone) && { unfetched: true as const }),
    ...(lost.some((r) => r.outdated) && { outdated: true as const }),
  }
  const verb = waits ? waitLabel(waited) : again ? '全部重新生成' : undefined
  const label = mixed ? `${verb ?? '生成'} ${runnable.length}/${runnable.length + blocked.length} ${unit}` : (verb ?? '全部生成')
  // With none that can run, the tip says what keeps the first from running, which a click goes to fix.
  const first = runnable.length ? undefined : blocked[0]
  const stop = first === undefined ? null : stopOf(store, first)
  // A first one whose workflow its server's owner declined opens the way out of each declined one in place of 缺 N 项,
  // one at a 质量 its model has none of, the highest in each such one, and one that waits for an engine or a key while
  // nothing can run, the ways to start.
  const place = stop !== null && stop !== 'lacking' && stop !== 'prompt' && !('input' in stop) ? stop : null
  const declined = place?.fix === 'swap'
  const offTier = place?.fix === 'tier'
  const starts = startsFrom(backend, place)
  const at = useRef<HTMLSpanElement>(null)
  const rows = declined
    ? [
        ...Map.groupBy(
          blocked.filter((id) => declinedOf(store.state, id)),
          (id) => readImage(doc.nodes[id])?.recipe?.model ?? '',
        ),
      ].map(([model, of]) => ({ model, ids: of }))
    : []
  const tip =
    first !== undefined && stop
      ? stop === 'lacking'
        ? `缺 ${lacksOf(store.state, first)} 项：补齐后才能生成`
        : stop === 'prompt'
          ? '先输入提示词'
          : 'input' in stop
            ? stop.input
            : stop.reason
      : `${label}${waits ? `：${waitTip(waited)}` : ''}${blocked.length ? `，跳过 ${blocked.length} ${unit}无法生成的` : ''} ${key('run')}`
  return (
    <>
      <span className="inspector-summary">
        <Estimate estimate={estimated} free={free} rate={rate} />
        {needs.length > 0 && (
          <ReadinessChip
            store={store}
            state={{ needs }}
            shown={[needing[0] && !declined && !offTier && !starts, needing[1]]}
            pictures={(need) => lacking.filter((l) => l.needs.some((n) => JSON.stringify(n) === JSON.stringify(need))).map((l) => l.id)}
            onUse={() => act.setRecipes(store, fills)}
          />
        )}
        <BudgetLeft store={store} />
      </span>
      <span className={`card2d-go${runnable.length ? '' : ' blocked'}`} ref={at}>
        <button
          className="card2d-run"
          aria-description={tip}
          data-tip={tip}
          onClick={() => runAll(store, ids, { select: actions.select, lacking: () => needing[1](true), prompt: actions.askPrompt })}
        >
          {again || waits ? <Again /> : <Generate />}
          <span className="card2d-value">{label}</span>
        </button>
        {declined && <DeclinedMenu store={store} anchor={at} shown={needing} rows={rows} />}
        {offTier && <TierMenu store={store} anchor={at} shown={needing} ids={blocked.filter((id) => offTierOf(store.state, id))} />}
        {starts && <StartMenu store={store} anchor={at} shown={needing} />}
      </span>
    </>
  )
}

/**
 * The one run button of the one picture selected, in its card's control row or, where the card has none, the
 * inspector's foot: the estimate of every model a run makes it with, the recipe's own and `others`; none while a run is
 * under way. While something keeps the recipe from running the button is greyed and never starts a run: where it runs
 * says so in the estimate's place, and the button goes to fix it (`go`); what it lacks is its 缺 N 项 badge, whose
 * menu gets each and which the button opens, as `needing` does from elsewhere; a backend's refusal says 无法生成.
 */
export function RunGo({
  store,
  id,
  recipe,
  made,
  run,
  freshness,
  others,
  go,
  needing,
}: {
  store: Store
  id: string
  recipe: Recipe
  /** Where the current result came from, which tells the files the recipe needs by their hashes. */
  made: Provenance | undefined
  run: RunState | undefined
  freshness: Freshness
  others: ModelPick[]
  go(): void
  /** Whether the 缺 N 项 menu is open and how to open it, for a card whose Enter and 重试 open it too. */
  needing?: readonly [boolean, (open: boolean) => void] | undefined
}) {
  const said = useRunGo(store, id, recipe, made, run, freshness, others)
  return <RunButton store={store} id={id} run={run} go={go} needing={needing} said={said} />
}

/** What RunGo's button says of picture `id`, and what it goes by: its word, its estimate and what keeps it from running. */
export function useRunGo(
  store: Store,
  id: string,
  recipe: Recipe,
  made: Provenance | undefined,
  run: RunState | undefined,
  freshness: Freshness,
  others: ModelPick[],
) {
  const check = useRunCheck(store, id, recipe, made, others)
  const { lost, blocked, needs, input, refusal, estimated, unknownCost, rate } = check
  const label = lost ? waitLabel(lost) : runLabel(run, freshness, recipe)
  const estimate = estimateText(estimated, unknownCost)
  const inputLabel = !blocked && !needs && input ? inputShortLabel(input) : null
  const badge = needs ? `缺 ${needs.needs.length} 项` : refusal?.label
  const text: RunText = blocked
    ? blockedText(label, blocked)
    : inputLabel
      ? { word: inputLabel, estimate: null }
      : { word: label, estimate, ...(badge && { badge }) }
  const again = useStore(store, (s) => ordersAgain(s, run)) && run?.kind === 'generate'
  const left = leftOf(run, recipe.count)
  const rest = left < recipe.count && `只生成剩余的 ${left} ${recipe.output === 'image' ? '张' : '段'}`
  const steps = useStore(store, (s) => stepsToRun(remadeLinks(s.doc, id)).length)
  const does = [rest, steps > 0 && `包含 ${steps} 个编辑步骤`, again && ORDERS_AGAIN].filter(Boolean).join('，')
  const about = lost ? `：${waitTip(lost)}` : `${does && `：${does}`}${estimateTip(estimated, unknownCost, rate)}`
  return { ...check, label, about, estimate, inputLabel, text }
}

/** RunGo's button, from what `said` of it (`useRunGo`); `lacksApart`, without its 缺 N 项, which a bare row shows apart. */
export function RunButton({
  store,
  id,
  run,
  go,
  needing,
  said,
  lacksApart = false,
}: {
  store: Store
  id: string
  run: RunState | undefined
  go(): void
  needing?: readonly [boolean, (open: boolean) => void] | undefined
  said: ReturnType<typeof useRunGo>
  lacksApart?: boolean
}) {
  const { blocked, needs, input, inputLabel, refusal, stop, label, about, estimate } = said
  const own = useState(false)
  const shown = needing ?? own
  const key = useKeyOf(store)
  const at = useRef<HTMLSpanElement>(null)
  const model = useStore(store, (s) => readImage(s.doc.nodes[id])?.recipe?.model)
  const starts = useStore(store, (s) => startsFrom(s.backend, blocked))
  const busy = run?.state === 'running' || run?.state === 'queued'
  const stopped = useStopped(store, id)
  const ordering = useStore(store, (s) => s.starting.has(act.comparisonOf(id)))
  const lacking = needs && `缺 ${needs.needs.length} 项：补齐后才能生成`
  const declined = blocked?.fix === 'swap'
  const offTier = blocked?.fix === 'tier'
  // A run that stops at a step says where, as 全部更新 on the picture's page does, so its time is not taken for all of them.
  const stops = stop ? `；「${stop.name}」${stop.tip}` : ''
  const tip = blocked?.reason ?? lacking ?? input ?? refusal?.tip ?? `${label}${about}${stops} ${key('run')}`
  if (busy) return null
  if (stopped) return <Stopped said={stopped} />
  if (ordering) return <Stopped said="生成中" icon={<Generate />} />
  return (
    <span className={`card2d-go${blocked || needs || inputLabel ? ' blocked' : ''}`} ref={at}>
      <button
        className="card2d-run"
        aria-description={tip}
        data-tip={tip}
        onClick={needs || declined || offTier || starts ? () => shown[1](true) : go}
      >
        {label === '生成' ? <Generate /> : <Again />}
        {blocked?.fix !== 'choose' && !inputLabel && <span className="card2d-value">{label}</span>}
        {estimate && <span className="card2d-estimate">{estimate}</span>}
        {(blocked || inputLabel || refusal) && (
          <span className="card2d-warn">{blocked ? blocked.label : (inputLabel ?? refusal?.label)}</span>
        )}
      </button>
      {needs && !lacksApart && (
        <ReadinessChip
          store={store}
          state={needs}
          shown={shown}
          pictures={() => [id]}
          onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
        />
      )}
      {declined && model !== undefined && <DeclinedMenu store={store} anchor={at} shown={shown} rows={[{ model, ids: [id] }]} />}
      {offTier && <TierMenu store={store} anchor={at} shown={shown} ids={[id]} />}
      {starts && <StartMenu store={store} anchor={at} shown={shown} />}
    </span>
  )
}

/**
 * What the run button of a picture whose workflow its server's owner declined (无权限) opens: each such workflow by its
 * name, with its one way out, the default model in its place (SwapModel) in pictures `ids`, or, for a new picture not
 * made yet, by `put`. The recipe changes only once that is picked.
 */
function DeclinedMenu({
  store,
  anchor,
  shown,
  rows,
  put,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  rows: readonly { model: string; ids: readonly string[] }[]
  put?: (model: string) => void
}) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  return (
    <RunMenu anchor={anchor} shown={shown}>
      {(close) =>
        rows.map(({ model, ids }) => (
          <div key={model} className="need-row">
            <span>工作流「{modelTitle(backend, library, { model, refs: [] })}」</span>
            <SwapModel store={store} ids={ids} close={close} {...(put ? { put } : {})} />
          </div>
        ))
      }
    </RunMenu>
  )
}

/**
 * What the run button of pictures `ids` at a 质量 their model has none of opens: each model that lacks one, with the one
 * way out, the highest 质量 it has in every such picture of it, as one step to undo. The recipes change only once that
 * is picked.
 */
function TierMenu({
  store,
  anchor,
  shown,
  ids,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  ids: readonly string[]
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe }] : []
  })
  return (
    <RunMenu anchor={anchor} shown={shown}>
      {(close) =>
        // Several backends may list a model, each with tiers of its own: it runs on the first (`unsupported`).
        [...new Set(recipes.map(({ recipe }) => recipe.model))].flatMap((id) => {
          const model = backend.models.find((m) => m.id === id)
          const best = model && bestTier(model)
          if (!model || best === undefined) return []
          const off = recipes.filter(({ recipe }) => recipe.model === id)
          const words = new Set(off.map(({ recipe }) => tierName(recipe.tier, model)))
          return [
            <div key={model.id} className="need-row">
              <span>{unfitWords.tier(model.name, [...words].join('」「'))}</span>
              <button
                className="link"
                onClick={() => {
                  close()
                  act.setRecipes(
                    store,
                    off.map(({ id, recipe }) => ({ id, recipe: { ...recipe, tier: best } })),
                  )
                }}
              >
                {toTier(best, model)}
              </button>
            </div>,
          ]
        })
      }
    </RunMenu>
  )
}

/**
 * What keeps a new picture of `recipe` from being made: no model that can run anywhere, which the engines and platforms
 * fix, or where its model runs, its engine read with the page's Python environments `envs`. None while the backends are
 * starting: a picture asked for then waits for its backend.
 */
export function draftBlocker(info: BackendInfo, recipe: Recipe, envs: readonly EnvInfo[]): PlaceBlocker | null {
  if (info.starting) return null
  if (!runnableModels(info).length)
    return { reason: blockedTip('uninstalled', '没有能运行的模型'), label: BLOCKED.uninstalled, fix: 'engine' }
  return runBlocker(info, recipe.model, envs)
}

/**
 * What a new picture of `recipe` takes, as its backend declares it, and costs with its copies on the other models picked,
 * as `cost` says, for its button: neither until the cost is known.
 */
export function newEstimate(
  store: Store,
  recipe: Recipe,
  cost: ReturnType<typeof useNewCost>,
): { estimated: Estimated | null; unknownCost: boolean } {
  const { backend, doc } = store.state
  const seconds = usualSeconds(backend, doc, recipe)
  return {
    estimated: cost && { ...(seconds === undefined ? {} : { seconds }), costs: cost.costs, unpriced: cost.unpriced },
    unknownCost: !!cost?.unpriced,
  }
}

/** What DraftGo's button shows: 生成 with what the picture takes and costs (`newEstimate`), or what fixes `blocked`. */
export function draftText(
  { estimated, unknownCost }: ReturnType<typeof newEstimate>,
  blocked: PlaceBlocker | null,
  issue?: string | null,
): RunText {
  if (blocked) return blockedText('生成', blocked)
  if (issue) return { word: inputShortLabel(issue), estimate: null }
  return { word: '生成', estimate: estimateText(estimated, unknownCost) }
}

/**
 * The run button of a new picture not made yet: 生成 with what a run of `recipe` takes and costs (`cost`), or, while
 * `blocked`, what keeps it from running (`blockedText`). `go` makes it, or goes to the fix. The fix may be its menu, open while
 * `menu` says: the way out of a workflow its server's owner declined (DeclinedMenu), whose 换成默认模型 puts the model in
 * by `put`, or, while nothing at all can run, the ways to start (StartMenu), whose start the card then waits on to run.
 * On the empty canvas the estimate stands before the button (`apart`), which is `wordless`, and dimmed, until there are
 * words to make the picture from.
 */
export function DraftGo({
  store,
  recipe,
  cost,
  blocked,
  issue,
  go,
  menu,
  put,
  apart,
  wordless,
  keyless,
}: {
  store: Store
  recipe: Recipe
  cost: ReturnType<typeof useNewCost>
  blocked: PlaceBlocker | null
  issue?: string | null | undefined
  apart?: boolean
  /** That it has no words to be made from, or what to do about that. */
  wordless?: boolean | string
  /** Ctrl+Enter does not press it. */
  keyless?: boolean
  go(): void
  menu: readonly [boolean, (open: boolean) => void]
  put(model: string): void
}) {
  const backend = useStore(store, (s) => s.backend)
  // The time is that of the runs of it in the project.
  useStore(store, (s) => s.doc)
  const rate = useServerRate(store, [recipe.model, ...(cost?.said.copies ?? []).map((c) => c.model)])
  const key = useKeyOf(store)
  const at = useRef<HTMLSpanElement>(null)
  const inputLabel = !blocked && issue ? inputShortLabel(issue) : null
  const { estimated, unknownCost } = newEstimate(store, recipe, blocked || inputLabel ? null : cost)
  const estimate = estimateText(estimated, unknownCost)
  const tip =
    blocked?.reason ??
    (inputLabel ? issue : null) ??
    (typeof wordless === 'string' ? wordless : null) ??
    `生成${estimateTip(estimated, unknownCost, rate)}${keyless ? '' : ` ${key('run')}`}`
  const took = estimate && <span className="card2d-estimate">{estimate}</span>
  return (
    <>
      {apart && took}
      <span className={`card2d-go${blocked || inputLabel ? ' blocked' : ''}`} ref={at}>
        <button
          className="card2d-run"
          aria-label={blocked?.reason ?? (inputLabel ? issue : null) ?? '生成'}
          aria-description={tip}
          data-tip={tip}
          disabled={!!wordless}
          onClick={go}
        >
          <Generate />
          {blocked?.fix !== 'choose' && !inputLabel && <span className="card2d-value">生成</span>}
          {(blocked || inputLabel) && <span className="card2d-warn">{blocked ? blocked.label : inputLabel}</span>}
          {!apart && took}
        </button>
        {blocked?.fix === 'swap' && (
          <DeclinedMenu store={store} anchor={at} shown={menu} rows={[{ model: recipe.model, ids: [] }]} put={put} />
        )}
        {startsFrom(backend, blocked) && <StartMenu store={store} anchor={at} shown={menu} started={(ask) => awaitStart(store, ask)} />}
      </span>
    </>
  )
}

/**
 * The results of the one picture selected, newest last: a click shows one on the canvas, the × on one under the pointer
 * removes it (删除这张), 全部 reviews them all. On a card `w` wide, as many as fit beside 全部; the inspector's wraps.
 */
export function ResultsStrip({
  store,
  id,
  p,
  mayEdit,
  review,
  w,
}: {
  store: Store
  id: string
  p: ImageParams
  mayEdit: boolean
  review(): void
  w?: number
}) {
  // The result shown is shown as its edit steps made it, as the card shows it; the others have no edited version.
  const edited = shownResult(p)
  const start = Math.max(0, p.results.length - (w === undefined ? STRIP : stripRoom(w)))
  const shown = start ? p.results.slice(start) : p.results
  // A video's poster is a thumbnail, not a still to compare. The current image can be older than the strip.
  const pair = w === undefined && shown.length > 1 && edited && kindOf(edited) === 'image' && shown.every((r) => kindOf(r) === 'image')
  const peek = useResultPeek(p, pair ? edited : undefined)
  return (
    <div className="card2d-strip">
      {shown.map((r, at) => {
        const i = at + start
        const still = stillOf(i === p.current && edited ? edited : r)
        return (
          <span key={r.asset + i} className="card2d-thumb">
            <button
              {...peek.button(i)}
              data-result={pair ? i + 1 : undefined}
              className={i === p.current ? 'current' : i === peek.index ? 'peeking' : undefined}
              aria-current={(pair && i === p.current) || undefined}
              disabled={!mayEdit}
              aria-label={`第 ${i + 1} ${r.kind === 'video' ? '段' : '张'}${r.liked ? '，喜欢' : ''}`}
              onClick={() => {
                peek.dismiss()
                void act.setCurrent(id, i)
              }}
            >
              {still ? <img src={thumbUrl(still)} alt="" draggable={false} /> : <span className="thumb-empty" />}
              {r.liked && <Heart filled />}
            </button>
            {mayEdit && act.removable(p, i) && (
              <button
                className="card2d-thumb-remove"
                aria-label={`删除第 ${i + 1} ${r.kind === 'video' ? '段' : '张'}`}
                data-tip={`删除这${r.kind === 'video' ? '段' : '张'}`}
                onClick={() => void act.removeResult(store, id, r.asset)}
              >
                <Close />
              </button>
            )}
          </span>
        )
      })}
      <button className="card2d-all" aria-label={`浏览全部 ${p.results.length} 个结果`} onClick={review}>
        全部 {p.results.length}
      </button>
      {peek.pane}
    </div>
  )
}

/** The heart on the picture under the pointer, which likes it or takes the like back. */
export function LikeButton({ store, id, liked }: { store: Store; id: string; liked: boolean }) {
  const key = useKeyOf(store)
  return (
    <button
      className={`card2d-like${liked ? ' on' : ''}`}
      aria-label={`${liked ? '取消喜欢' : '喜欢'} ${key('like')}`}
      onClick={() => void act.like(store, [id], !liked)}
    >
      <Heart filled={liked} />
    </button>
  )
}

/**
 * A failed run: why, in a sentence that names the edit step it stopped on, which a click opens the inspector at the
 * run's 状态 for, where the whole of it is; then 重试 where given, 详情, which opens what the engine said in place
 * (RunStatus), or where it said nothing, the inspector as the sentence does, and what the kernel offers to fix it, for a
 * page that may run; a failure of the edit steps also offers 编辑, which opens the editor on that step. A step that still
 * cannot run as it is is not offered 重试, which would stop on it at once.
 */
export function Failed({
  store,
  id,
  run,
  mayRun,
  mayEdit,
  actions,
  retry,
  inspected,
  children,
}: {
  store: Store
  id: string
  run: Extract<RunState, { state: 'failed' }>
  mayRun: boolean
  mayEdit: boolean
  actions: CardActions
  /**
   * Runs again what failed, at what the button says its edit steps cost and where they go (`shown`); none where the
   * card's run button already says 重试, or nothing can be made again. A job of an earlier run that was lost is waited
   * for instead.
   */
  retry: ((shown?: ShownPlaces) => void) | undefined
  /** The inspector is on this card: the card is the one selected. */
  inspected: boolean
  /** What else the band carries at the end of its chips, as the card's count of results. */
  children?: ReactNode
}) {
  const model = useStore(store, (s) => modelNameOf(s, id))
  const failure = useFailure(store, id, run)
  const lost = useStore(store, (s) => (retry ? lostJob(s, id, run.kind) : undefined))
  const again = useStore(store, (s) => ordersAgain(s, run))
  const cost = useAgainCosts(store, retry && run, failure)
  // One that names the price its run stopped on sends that (`act.retryPicture`).
  useDrawn(store, run.retry ? null : cost?.said)
  // Neither opens what is already on screen: while the inspector shows this card's 状态, it would do nothing.
  const shown = useStore(store, (s) => inspected && !s.inspectorFolded && !s.foldedSections.includes('状态'))
  const details = () => {
    actions.select(id)
    store.set({ inspectorFolded: false, foldedSections: store.state.foldedSections.filter((n) => n !== '状态') })
  }
  return (
    <div className="card2d-error">
      <Alert />
      <RunStatus
        store={store}
        status={{ text: failure?.line ?? run.message, bad: true }}
        run={run}
        className="card2d-reason"
        model={model}
        {...(shown ? {} : { onWhole: details })}
        {...(mayRun ? { onFix: (i, said) => actions.fix(id, i, said) } : {})}
        first={lost && <WaitAgain lost={lost} look="chip card2d-retry" />}
      />
      {retry && !lost && !failure?.stuck && !failure?.checking && (
        <button className="chip card2d-retry" data-tip={again ? ORDERS_AGAIN : undefined} onClick={() => retry(failure?.places)}>
          {againWords(run, cost)}
        </button>
      )}
      {!shown && !run.detail && (
        <button className="chip" onClick={details}>
          详情
        </button>
      )}
      {run.kind === 'steps' && mayEdit && (
        <button className="chip" onClick={() => actions.edit(id, failure?.step)}>
          编辑
        </button>
      )}
      {children}
    </div>
  )
}

/** What picture `id`'s run buttons say in their place for a moment after the person stopped its run (`act.stopRun`). */
export const useStopped = (store: Store, id: string): string | null =>
  useStore(store, (s) => (busyRun(s.runs.get(id)) ? null : (s.stopped.get(id)?.said ?? null)))

const busyRun = (run: RunState | undefined) => run?.state === 'running' || run?.state === 'queued'

/**
 * A stopped run's word in its run button's place, greyed, which a second click of the stop does nothing on; or, with
 * its `icon`, that of one just ordered.
 */
export function Stopped({ said, icon = <Stop /> }: { said: string; icon?: ReactNode }) {
  return (
    <span className="card2d-go blocked">
      <span className="card2d-run" role="status">
        {icon}
        <span className="card2d-value">{said}</span>
      </span>
    </span>
  )
}

/**
 * What cancelling `run` does, as its button says: one that waits leaves the queue, one under way stops, and one held
 * after a restart, which waits for no turn, is cancelled.
 */
export const cancelLabel = (run: RunState | undefined): string =>
  run?.state === 'queued' ? (run.paused ? '取消' : '取消排队') : isStopping(run) ? '正在停止' : '停止生成'

/** Whether `run` was called off and has yet to end, as a platform takes its time to say so: there is nothing more to stop. */
export const isStopping = (run: RunState | undefined): boolean => run?.state === 'running' && !!run.stopping

/** What the button of a run whose engine has not stopped (`RunState.unanswered`) says, and what else its press does. */
export const RESTART = '重新启动引擎'
export const RESTART_TIP = '引擎中的其他任务也会中断'

/** Whether `run` was called off, and its engine does not answer that. */
export const isUnanswered = (run: RunState | undefined): boolean => run?.state === 'running' && !!run.unanswered

/**
 * The controls of `run`, which waits or is under way, in its run button's place, worded, as a bare stop sign could be
 * read as clearing the description or closing a panel: its stop, and for one held after a restart that the page may let
 * go (`mayContinue`), 继续 before a stop sign that cancels it, as its run button is then.
 */
export function BusyRun({ store, id, run, actions }: { store: Store; id: string; run: RunState | undefined; actions: CardActions }) {
  const held = useStore(store, (s) => run !== undefined && mayContinue(s, run))
  const estimate = heldCost(run)
  const said = saidOf(run)
  useDrawn(store, held ? said : null)
  const go = () => void act.continueRuns(store, [id], said)
  if (held)
    return (
      <span className="card2d-go">
        <button className="card2d-run" data-tip={estimate ? `继续，预计${estimate}` : undefined} onClick={go}>
          <Play playing={false} />
          <span className="card2d-value">继续</span>
          {estimate && <span className="card2d-estimate">{estimate}</span>}
        </button>
        <button className="card2d-icon" aria-label={cancelLabel(run)} data-tip={cancelLabel(run)} onClick={() => actions.cancel(id)}>
          <Stop />
        </button>
      </span>
    )
  if (isUnanswered(run))
    return (
      <span className="card2d-go">
        <button className="card2d-run" data-tip={RESTART_TIP} onClick={act.restartEngine}>
          <Again />
          <span className="card2d-value">{RESTART}</span>
        </button>
      </span>
    )
  return (
    <span className="card2d-go">
      <button className="card2d-run" disabled={isStopping(run)} onClick={() => actions.cancel(id)}>
        <Stop />
        <span className="card2d-value">{cancelLabel(run)}</span>
      </button>
    </span>
  )
}
