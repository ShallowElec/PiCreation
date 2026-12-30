import type { BackendInfo, EnvInfo, OpenRequest, PluginInfo, RunState } from '@picreation/kernel/shared/api'
import {
  fitBlocker,
  inputIssue,
  promptOf,
  promptSource,
  readImage,
  runnableModels,
  wordsTaken,
  type Provenance,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import { currentValues, fieldsProblem, listedModel } from '@picreation/kernel/shared/modelFields'
import { readiness } from '@picreation/kernel/shared/readiness'
import { composePrompt } from '@picreation/kernel/shared/text'
import * as act from '../../actions'
import { pictureInputIssue } from '../../actions/image'
import { api } from '../../bridge'
import { machineCard } from '../../chrome/settings/MachineBilling'
import { lacksTier } from '../../labels'
import { jump } from '../../places/places'
import { holds, lostJob, type State, type Store } from '../../store'
import { toast } from '../../toast'
import { BLOCKED, blockedTip } from '../../ui/labels'
import type { NodeActions } from '../ImageNode'
import { engineAt, engineBlocker, runBlocker, type PlaceBlocker } from '../ModelPicker'
import { awayTip } from '../RecipeBar'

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

/**
 * Opens picture `id`'s 运行于 chooser where that shows: on its card, on its page, whose panel unfolds if folded, or in
 * 更多参数 while its card is drawn too small for controls, which the inspector then opens for (`Inspector`).
 */
export function choosePlace(store: Store, id: string): void {
  store.set({
    pageFolded: false,
    foldedSections: store.state.foldedSections.filter((n) => n !== '模型设置'),
    choosingPlace: id,
  })
}

/** Opens the model chooser of picture `id`, where `choosePlace` opens the one of where it runs. */
export function chooseModel(store: Store, id: string): void {
  store.set({
    pageFolded: false,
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
export function lacksOf(state: State, id: string): number {
  const p = readImage(state.doc.nodes[id])
  return p?.recipe ? lacking(state, p.recipe, p.results[p.current]?.made?.provenance) : 0
}

/** Whether picture `id`'s model is a workflow its server's owner declined, whose way out its run button's menu holds. */
export function declinedOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
  const model = readImage(state.doc.nodes[id])?.recipe?.model
  return model !== undefined && runBlocker(state.backend, model)?.fix === 'swap'
}

/** Whether picture `id` is at a 质量 its model has none of (`lacksTier`), whose way out its run button's menu holds. */
export function offTierOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
  const recipe = readImage(state.doc.nodes[id])?.recipe
  return !!recipe && unsupported(state.backend, recipe)?.fix === 'tier'
}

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
export function startsOf(state: Pick<State, 'backend' | 'doc'>, id: string): boolean {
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

/** What keeps a picture from running here: where it runs, what it lacks, invalid/missing inputs, or no words. */
type Stop = PlaceBlocker | 'lacking' | 'prompt' | { input: string }

/** What keeps a run from having `lost`, a job its platform still has: the platform's plugin, which alone can ask for it, is off. */
export const awayStop = (lost: OpenRequest): PlaceBlocker | null =>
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
  const input = pictureInputIssue(store.state.doc, id, p.recipe, store.state.backend)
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
function openFix(store: Store, id: string, stop: Stop, fix: Fix): void {
  if (holds(store.state, 'edit') && readImage(store.state.doc.nodes[id])?.recipe?.creation?.studio) return store.set({ studio: { id } })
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
export function openPlaceFix(store: Store, stop: PlaceBlocker, open: Pick<Fix, 'choose' | 'model' | 'lacking'>): void {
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
  if (stop) openFix(store, id, stop, { ...fix, model: () => chooseModel(store, id), prompt: () => actions.askPrompt(id) })
  // Its own job and nothing beside it: the models picked to compare are ordered from once the button says so again.
  else if (lost) void api.reconnect(lost.id).catch(act.failed)
  else actions.run(id)
}

/** Whether `run` waits in the queue or is under way, which a cancel ends. */
export const busy = (run: RunState | undefined): run is RunState & { state: 'queued' | 'running' } =>
  run?.state === 'queued' || run?.state === 'running'

/**
 * Of pictures `ids`, those a run starts and those something keeps from running here, in order; an imported picture,
 * with nothing to make, is in neither, nor is one already queued or under way, whose own run button offers no run.
 */
export function runnableOf(store: Store, ids: readonly string[]): { runnable: string[]; blocked: string[] } {
  const made = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe && !busy(store.state.runs.get(id)))
  const blocked = made.filter((id) => stopOf(store, id))
  return { runnable: made.filter((id) => !blocked.includes(id)), blocked }
}

/**
 * Runs those of pictures `ids` that can run, and only those: the kernel would refuse the others anyway, each as a
 * failed run. With none that can, it goes to the first one's fix as its own run button does, selecting it (`select`)
 * where that is its 运行于 chooser, which only the one picture selected shows, or its words (`prompt`).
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
  openFix(store, first, stop, {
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
