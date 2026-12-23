/**
 * Adding pictures to make, from a draft, as a variant or with several models at once, and starting them. The kernel
 * weighs every run against the budget and asks this page past it; a run not agreed to is refused, and said in a toast.
 */
import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import {
  canMake,
  connectBlocker,
  connectedSockets,
  fitChange,
  fitRecipe,
  IMAGE,
  inputEdges,
  inputIssue,
  keptRecipe,
  nameFromPrompt,
  OUT,
  PROMPT,
  promptSource,
  readImage,
  replacedLine,
  roleName,
  runnableModels,
  runRecipe,
  sameShot,
  shotPrompt,
  storedTextMode,
  takes,
  videoOf,
  type ImageParams,
  type Recipe,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import { FRAME, frameBox, readFrame } from '@picreation/kernel/shared/frame'
import { NODE_SIZE, pictureFootprint } from '@picreation/kernel/shared/layout'
import { frameAroundCards } from '@picreation/kernel/shared/tidy'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { takesOver } from '@picreation/kernel/shared/shots'
import { newPictureRecipe } from '@picreation/kernel/shared/standing'
import { applyRefs } from '@picreation/kernel/shared/refs'
import type { Cell } from '@picreation/kernel/shared/sweep'
import { NEW_TEXT_MODE, readWords, TEXT_OUT, type TextMode } from '@picreation/kernel/shared/text'
import type { RunState } from '@picreation/kernel/shared/api'
import { api, randomId } from '../bridge'
import type { Rect } from '../canvas/camera'
import type { DraggedModel } from '../canvas/incoming'
import { besides, draftRect, nodeRect } from '../canvas/geometry'
import { lastStepChecks, offerOf, placesOf, type StepsOffer } from '../canvas/stepState'
import type { State, Store } from '../store'
import { toast } from '../toast'
import { allRects, awaitedBy } from './added'
import { createdId, failed, send, setRecipe, setRecipes, tell, type Refusal } from './commands'
import { textsSaved } from './text'

export { NODE_SIZE }

/** The recipe a new picture starts from, with the user's defaults and a model that can run now, if any can. */
export const newRecipe = (store: Store, prompt = ''): Recipe => newPictureRecipe(store.state.settings, store.state.backend, prompt)

/**
 * The model a picture whose own is missing here takes instead: the one a new picture gets, the person's default where
 * it can run, else one that can, so it runs on whatever was set up, a platform or this machine; empty when none can.
 */
export const fallbackModel = (state: Pick<State, 'settings' | 'backend'>): string => newPictureRecipe(state.settings, state.backend).model

/** Pictures `ids` made with the fallback model instead, each fitted to it, as one step to undo. */
export function swapModel(store: Store, ids: readonly string[]): Promise<void> {
  const { doc, backend } = store.state
  const model = fallbackModel(store.state)
  const changes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe: fitChange(recipe, { model }, backend) }] : []
  })
  return setRecipes(store, changes)
}

/**
 * The recipe a picture drafted from a model dragged out of the 模型库 starts from: with that model, or the default
 * model with a dragged LoRA or VAE. A model nothing here runs now, as one whose backend lists it but cannot run yet,
 * keeps its ref, as an imported recipe's does, so the bar keeps it and says what it lacks instead of drafting with
 * another model. One that runs now gets no ref, as it waits for nothing.
 */
export function modelRecipe(store: Store, { ref, model }: DraggedModel): Recipe {
  const { backend, models } = store.state
  const recipe = newRecipe(store)
  if (model !== undefined) {
    const refs = runnableModels(backend).some((m) => m.id === model) ? [] : [ref]
    return fitRecipe({ ...recipe, model, output: canMake(backend, model, 'image') ? 'image' : 'video', refs }, backend)
  }
  if (ref.kind === 'model') return { ...recipe, model: ref.name, refs: [ref] }
  return applyRefs({ ...recipe, refs: [ref] }, backend, models.models)
}

/** What the control row changes: the recipe of a picture in the project, or of a new picture not made yet. */
export interface RecipeEdit {
  set(patch: Partial<Recipe>): void
  /** The roles its inputs feed it in, which a model picked must take. */
  roles(doc: ProjectDocument): Role[]
  /** Every input socket, including a shared prompt, when the editor has it. */
  inputs?(doc: ProjectDocument): Socket[]
}

/** The control row's edit of picture `id`'s recipe in the project. */
export const pictureEdit = (store: Store, id: string): RecipeEdit => ({
  set: (patch) => void setRecipe(store, id, patch),
  roles: (doc) => inputEdges(doc, id).map((e) => e.role),
  inputs: (doc) => connectedSockets(doc, id),
})

/** A picture not made yet: where its middle will be, its recipe, and the pictures that will feed it. */
export interface Draft {
  at: { x: number; y: number }
  recipe: Recipe
  /** What feeds it once made: pictures in their roles, and a text adding its words to its prompt. */
  inputs: { from: string; role: Socket }[]
  /** The picture 图生视频 was asked of, whose shot the video shows unless it is given another to start on (`videoOf`). */
  moves?: string
  /** The picture it will feed, and in what role: one started from an empty input port. */
  feeds?: { node: string; role: Role }
  /** Other models to make it with too, each into a picture of its own. */
  also?: ModelPick[]
  /**
   * How the text in `inputs` joins its own prompt, kept from the picture it is made the same as (做同款), as that picture
   * keeps it (`ImageParams.textMode`): null for a line drawn before lines chose. Without it, as a line drawn now.
   */
  textMode?: TextMode | null
  /** It began with the words written on the empty canvas (`State.start`), which go once it is made, whatever its own are by then. */
  fromStart?: boolean
  /** What the kernel was asked for it, unless it was written otherwise or refused since. */
  ask?: Ask
}

/**
 * A new picture as the kernel was asked for it. Asked again in just these words, as where the answer was lost, it makes no
 * second one; what it would be asked by now may differ, as the models and the cards change meanwhile.
 */
export interface Ask {
  id: string
  params: ImageParams
  lines: PastedLine[]
  use: boolean
  /** The recipe as the kernel keeps it, without the words its shot said then. */
  kept: Recipe
}

/**
 * The words typed into draft `d` for another model before one that takes no prompt was picked, which nothing shows: they
 * are not its own, as they would name the picture and go out with it.
 */
export function hiddenWords({ backend }: Pick<State, 'backend'>, { recipe, inputs, ask }: Draft): string {
  const shown = ask ? ask.params.recipe?.prompt : inputs.some((i) => i.role === PROMPT) || takes(backend, recipe).prompt
  return shown || !recipe.prompt.trim() ? '' : recipe.prompt
}

/** The pictures that stand just at `x`, `y`, as one made or brought in does where the card that waited for it was. */
export const picturesAt = (doc: ProjectDocument, { x, y }: { x: number; y: number }): NodeRecord[] =>
  Object.values(doc.nodes).filter((node) => node.position.x === x && node.position.y === y && readImage(node))

/** `recipe` to tell it from another by, whatever way the kernel keeps it: less the file it finds for the model, and empty sets. */
const plain = ({ source: _source, plugins = {}, modelFields = {}, ...recipe }: Recipe) => ({ ...recipe, plugins, modelFields })

/**
 * The picture the kernel made of draft `d`, once the project has it: the one that stands just where the draft was, with the
 * recipe and the lines it was asked for with, less those of cards deleted since. One made of it before it was written
 * otherwise is not it, as a run of that one would cost what is no longer asked for.
 */
export function draftPicture({ doc }: Pick<State, 'doc'>, d: Draft): NodeRecord | undefined {
  if (!d.ask) return undefined
  const { kept, lines: sent } = d.ask
  const line = (from: string, port: string, mode?: TextMode) => [from, port, port === PROMPT && mode].join(' ')
  const lines = sent.flatMap((l) => (l.to === NEW && doc.nodes[l.from] ? [line(l.from, l.port, l.mode)] : []))
  return picturesAt(doc, draftRect(d)).find((node) => {
    const made = readImage(node)?.recipe
    const into = Object.values(doc.edges).filter((e) => e.to.node === node.id)
    return (
      made &&
      equal(plain(made), plain(kept)) &&
      equal(into.map((e) => line(e.from.node, e.to.port, storedTextMode(node))).sort(), lines.sort())
    )
  })
}

/** Which cards that feed draft `d` are deleted, in words, by the `names` they are known to have had; undefined when none is. */
export function goneInputs(doc: ProjectDocument, d: Draft, names?: ReadonlyMap<string, string>): string | undefined {
  const gone = d.inputs.flatMap(({ from, role }) => {
    if (doc.nodes[from]) return []
    const name = names?.get(from)
    return [`${role === PROMPT ? '提示词片段' : roleName[role]}${name ? `「${name}」` : ''}`]
  })
  return gone.length ? `${gone.join('、')}已删除` : undefined
}

/**
 * What the picture draft `d` becomes takes of the one 图生视频 was asked of, its name and its shot (`videoOf`). A first
 * frame alone does not tell: a wire let go on empty canvas may start another shot on it.
 */
const draftShows = (doc: ProjectDocument, d: Draft) => (d.moves === undefined ? {} : videoOf(doc, d.recipe.output, d.inputs, d.moves))

/** What draft `d` says before a text's words join it: its own prompt, or without one the words of the shot it is for. */
export const draftPrompt = (doc: ProjectDocument, d: Draft): string =>
  d.recipe.prompt.trim() ? d.recipe.prompt : (shotPrompt(doc, draftShows(doc, d).shotId, d.recipe.output) ?? d.recipe.prompt)

/**
 * `next`, what a change made of `recipe`, for a card that starts with `startOf` its recipe (`shotRecipe`). On another model
 * its size and its length start from its shot again, as that model may make others that are nearer it, but for one that
 * somebody has set to something else.
 */
export function startedAgain(recipe: Recipe, next: Recipe, startOf: (recipe: Recipe) => Recipe): Recipe {
  if (next.model === recipe.model) return next
  const [was, { width, height, duration }] = [startOf(recipe), startOf(next)]
  const sized = was.width !== recipe.width || was.height !== recipe.height
  const timed = was.duration !== recipe.duration
  return { ...next, ...(!sized && { width, height }), ...(!timed && { duration }) }
}

/** Draft `d` with `patch` over its recipe. The file its old model was brought in by goes with that model, as in `fitChange`. */
export function patchDraft({ state: { doc, backend } }: Store, d: Draft, patch: Partial<Recipe>): Draft {
  const startOf = (recipe: Recipe) => shotRecipe(doc, draftShows(doc, { ...d, recipe }).shotId, recipe, backend)
  const { source, ...rest } = { ...d.recipe, ...patch }
  const next = source?.model === rest.model ? { ...rest, source } : rest
  return { ...d, recipe: startedAgain(d.recipe, next, startOf) }
}

/** How the text feeding draft `d` joins its own prompt (`Draft.textMode`); none for a line drawn before lines chose. */
export const draftTextMode = (d: Draft): TextMode | undefined => (d.textMode === undefined ? NEW_TEXT_MODE : (d.textMode ?? undefined))

/** What a paste of one card calls it, for the lines that come with it. */
const NEW = 'new'

/** A line of a paste, between cards on the canvas and those it adds, as `canvas.paste` takes it. */
interface PastedLine {
  from: string
  to: string
  port: string
  fromPort: string
  replace?: string
  mode?: TextMode
}

/** The lines into picture `id`, drawn into card `key` of a paste as well, so it is made from the same inputs. */
const sameInputs = (doc: ProjectDocument, id: string, key: string): PastedLine[] =>
  Object.values(doc.edges)
    .filter((e) => e.to.node === id)
    .map((e) => ({ from: e.from.node, to: key, port: e.to.port, fromPort: e.from.port }))

/**
 * Adds a picture with `lines`, which call it `NEW`, as one step, so undo never leaves it on the canvas without them; its
 * id, null when it was refused, or undefined when it may be there all the same, as with no answer. A video its shot shows from now on (`use`) takes the shot over in the same step. A
 * picture of no shot without lines is no paste, and the undo button does not call it one; one of a shot is, as the paste
 * is what tells when it came to it. `ask` names it, and `refused` is told why not, as in `send`.
 */
async function addPicture(
  position: { x: number; y: number },
  params: ImageParams,
  lines: PastedLine[],
  use = false,
  ask?: string,
  refused?: (why: Refusal) => void,
): Promise<string | null | undefined> {
  const add = (command: string, args: unknown) => send(command, args, undefined, undefined, undefined, ask, refused)
  const alone = !lines.length && params.shotId === undefined
  const outcome = alone
    ? await add('node.create', { type: IMAGE, position, params })
    : await add('canvas.paste', {
        nodes: [{ key: NEW, type: IMAGE, position, params }],
        edges: lines,
        ...(use && { use: [NEW] }),
      })
  if (!outcome.ok) return outcome.rev >= 0 && outcome.code !== 'unsaved' ? null : undefined
  return alone ? createdId(outcome) : ((outcome.result as { ids: string[] }).ids[0] ?? null)
}

/** Whether draft `d` was asked for less an input it could not have, as one left by a press away is. */
export const askedForLess = ({ ask, inputs }: Draft): boolean => !!ask && ask.lines.filter((l) => l.to === NEW).length < inputs.length

/**
 * Adds the drafted picture with its lines; its id, or null when it was not added, which a toast says why, or `refused`.
 * One made when it was asked for before, whose answer was lost, is not made again. Less the inputs it cannot have, which a
 * toast says why too, unless `whole`: one to run is refused then, as it would cost what was not asked for. `asks` is told
 * what the kernel is asked for it, as it is, to ask the same again; and undefined once that is refused.
 */
export async function createPicture(
  store: Store,
  draft: Draft,
  {
    whole = false,
    refused,
    asks = () => undefined,
  }: { whole?: boolean; refused?: (why: Refusal) => void; asks?: (ask: Ask | undefined) => void } = {},
): Promise<string | null> {
  const standing = draftPicture(store.state, draft)
  if (standing) return standing.id
  const ask = draft.ask ?? askFor(store.state, draft, whole, refused)
  if (!ask) return null
  if (ask !== draft.ask) asks(ask)
  const { x, y } = draftRect(draft)
  const id = await addPicture({ x, y }, ask.params, ask.lines, ask.use, ask.id, refused)
  if (id === null) asks(undefined)
  return id ?? null
}

/** What the kernel is to be asked for draft `draft`; null where it is refused as `createPicture` says. */
function askFor({ doc, backend }: State, draft: Draft, whole: boolean, refused: (why: Refusal) => void = tell): Ask | null {
  const { recipe, inputs, feeds } = draft
  const { x, y } = draftRect(draft)
  const position = { x, y }
  const params: ImageParams = {
    name: nameFromPrompt(recipe.prompt),
    recipe,
    results: [],
    current: 0,
    size: NODE_SIZE,
    steps: [],
    outputs: {},
    ...draftShows(doc, draft),
  }
  // Each line is checked as one drawn by hand is (`connect`), on the canvas with the picture and the lines before it.
  let ahead: ProjectDocument = { ...doc, nodes: { ...doc.nodes, [NEW]: { id: NEW, type: IMAGE, position, params } } }
  const lines: PastedLine[] = []
  /** Why the line cannot be drawn, or null with it drawn. */
  const draw = (from: string, to: string, role: Socket): string | null => {
    const blocker = connectBlocker(ahead, from, to, role, backend)
    if (blocker) return blocker
    const id = `${NEW}-${lines.length}`
    const fromPort = role === PROMPT ? TEXT_OUT : OUT
    ahead = { ...ahead, edges: { ...ahead.edges, [id]: { id, from: { node: from, port: fromPort }, to: { node: to, port: role } } } }
    // Only a line on the canvas can be in the way: a draft holds one for a socket that takes one.
    const replace = replacedLine(doc, to, role)?.id
    const mode = role === PROMPT ? draftTextMode(draft) : undefined
    lines.push({ from, to, port: role, fromPort, ...(replace && { replace }), ...(mode && { mode }) })
    return null
  }
  const lacks = [goneInputs(doc, draft), ...inputs.map(({ from, role }) => (doc.nodes[from] ? draw(from, NEW, role) : undefined))]
  for (const said of lacks) {
    if (!said) continue
    if (whole) {
      refused({ said })
      return null
    }
    toast(said)
  }
  // The line to a card deleted by now goes with that card, as every line of it does.
  const blocker = feeds && doc.nodes[feeds.node] && draw(NEW, feeds.node, feeds.role)
  if (blocker) toast(blocker)
  const use = draft.moves !== undefined && takesOver(doc, recipe.output, inputs, draft.moves)
  return { id: randomId(), params, lines, use, kept: keptRecipe(ahead, NEW, recipe) }
}

/**
 * Goes on with the new pictures the page before this one asked for, as the answers went with that page: one the kernel
 * made is on the canvas, where the draft was, and waits on the draft's start in its place. One it did not make is the
 * canvas's to go on with.
 */
export function hearDrafts(store: Store): void {
  for (const d of store.state.drafts) {
    const { drafts, awaitingStart } = store.state
    const made = draftPicture(store.state, d)
    if (!made) continue
    store.set({
      drafts: drafts.filter((other) => other !== d),
      // Used, what was written on the empty canvas goes; words its model takes none of were left out of the picture.
      ...(d.fromStart && readImage(made)?.recipe?.prompt === d.recipe.prompt && { start: {} }),
      ...(awaitingStart?.picture === '' && { awaitingStart: { ...awaitingStart, picture: made.id } }),
    })
  }
}

/**
 * Makes another picture from the same recipe with a fresh seed, beside the original, and starts it. It takes the same
 * inputs, a text's words joining its prompt as they join the original's.
 */
export async function createVariant(store: Store, id: string): Promise<string | null> {
  if (!(await ready(store, [id]))) return null
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const source = nodeRect(node, p)
  const at = besides(source, { w: source.w, h: source.h }, allRects(store))
  const recipe = { ...p.recipe, seed: null }
  const params: ImageParams = {
    ...sameShot(p, recipe.prompt),
    recipe,
    results: [],
    current: 0,
    size: p.size,
    from: id,
    steps: [],
    outputs: {},
    ...(p.textMode && { textMode: p.textMode }),
  }
  const created = await addPicture(at, params, sameInputs(store.state.doc, id, NEW))
  if (!created) return null
  await started(store, [created])
  return created
}

/** A model at one of its tiers, as the model chip offers it. */
export interface ModelPick {
  model: string
  tier: string
}

/**
 * Where the page last showed picture `id`'s edit steps go and what each costs, for a run of them to carry, so that it
 * costs no more than the person saw: with `anew`, for a run that makes the picture first, as that run's button said it;
 * for the `offer` they pressed, as that says. Its settings may have changed since, the words typed last coming in as
 * they press, say: the run checks the steps as they are then, and stops before one that costs more, naming its price.
 */
export async function shownSteps(
  store: Store,
  id: string,
  { offer, anew }: { offer?: StepsOffer; anew?: true } = {},
): Promise<ShownPlaces> {
  await store.settled()
  const last = lastStepChecks(store.state.contributions.entries, id, anew)
  return { ...placesOf(last?.checks.values() ?? []), ...offer?.places }
}

/**
 * Whether what cards `ids` are made with is all there to start them, which every start asks before anything else: a text
 * may wait for the kernel to have its words. Until then they say 排队中 (`State.starting`), and are not started twice.
 * What feeds one just made of `draft` the page may know from that alone yet.
 */
async function ready(
  store: Store,
  ids: readonly string[],
  then: '生成' | '运行' = '生成',
  { draft }: { draft?: Draft } = {},
): Promise<boolean> {
  if (ids.some((id) => store.state.starting.has(id))) {
    toast('已在排队')
    return false
  }
  const texts = draft?.inputs.flatMap(({ from, role }) => (role === PROMPT ? from : [])) ?? []
  const madeWith = [...ids, ...texts]
  const [text] = awaitedBy(store.state, madeWith)
  if (!text) return true
  const why = text.closing ? `${text.closing} 正在移除` : `${readWords(text.node)?.name} 正在保存`
  store.set({ starting: new Map([...store.state.starting, ...ids.map((id) => [id, why] as const)]) })
  try {
    return await textsSaved(store, madeWith, then)
  } finally {
    store.set({ starting: new Map([...store.state.starting].filter(([id]) => !ids.includes(id))) })
  }
}

/**
 * Starts the given pictures, with `options` as the kernel's `run` takes them, and what the page showed of their edit
 * steps, which run after them; null, said in a toast, when the kernel did not take them.
 */
async function started(store: Store, ids: string[], options?: Parameters<typeof api.run>[1]): Promise<{ grant?: string } | null> {
  const stepped = ids.filter((id) => readImage(store.state.doc.nodes[id])?.steps.length)
  try {
    const shown = await Promise.all(stepped.map(async (id) => [id, await shownSteps(store, id, { anew: true })] as const))
    const places = shown.filter(([, steps]) => Object.keys(steps).length)
    return await api.run(ids, places.length ? { ...options, shown: Object.fromEntries(places) } : options)
  } catch (error) {
    failed(error)
    return null
  }
}

/** Starts the given pictures; imported ones are skipped, since there is nothing to make. */
export async function run(store: Store, ids: string[]): Promise<void> {
  const runnable = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe)
  // Those that wait to start do so by themselves.
  const more = runnable.filter((id) => !store.state.starting.has(id))
  if (runnable.length && (await ready(store, more.length ? more : runnable))) await started(store, more)
}

/** Starts picture `id`, just made of `draft`. */
export async function runDraft(store: Store, id: string, draft: Draft): Promise<void> {
  if (await ready(store, [id], '生成', { draft })) await started(store, [id])
}

/** Makes picture `id` anew though a job of it that was lost may be done, which stays in the queue's list. */
export async function runAnew(store: Store, id: string): Promise<void> {
  if (await ready(store, [id])) await started(store, [id], { anew: true })
}

/**
 * Runs picture `id`'s edit steps that are out of date, in order, up to step `until` when given; it shows in the runs
 * like making a picture. It carries where the page showed they go and what they ask there (`shownSteps`): `shown`, for a
 * caller that checked them itself since, and the `offer` the person pressed. `free`, as an instant run sends it, has the
 * kernel run them only while they spend nothing.
 */
export async function runSteps(
  store: Store,
  id: string,
  until?: string,
  { free, shown, offer }: { free?: true; shown?: ShownPlaces; offer?: StepsOffer } = {},
): Promise<void> {
  if (!free && !(await ready(store, [id], '运行'))) return
  try {
    const places = free ? {} : (shown ?? (await shownSteps(store, id, offer && { offer })))
    const options = { ...(free && { free }), ...(Object.keys(places).length && { shown: places }) }
    if (Object.keys(options).length) await api.runSteps(id, until ?? null, options)
    else await (until === undefined ? api.runSteps(id) : api.runSteps(id, until))
  } catch (error) {
    failed(error)
  }
}

/**
 * Runs the edit steps again that failed run `run` stopped in: up to the one it was asked to go up to, or where its
 * button names a price (`RunState.retry`), which is of the step it stopped on, up to that.
 */
export const retrySteps = (store: Store, { node, step, until, retry }: Extract<RunState, { state: 'failed' }>): Promise<void> =>
  retry && step ? runSteps(store, node, step.id, { offer: offerOf(retry, step.id) }) : runSteps(store, node, until)

/**
 * Cancels `runs`, those that wait first, once the kernel has them all out of the queue the ones under way: a run that
 * stops frees its place, which would start the next one waiting, maybe a paid one, before that one's cancel came.
 */
export async function cancelRuns(runs: readonly RunState[]): Promise<void> {
  const cancel = (state: (s: RunState['state']) => boolean) =>
    Promise.all(runs.filter((r) => state(r.state)).map((r) => api.cancel(r.node)))
  await cancel((s) => s === 'queued')
    .then(() => cancel((s) => s !== 'queued'))
    .catch(failed)
}

/** Lets the runs of pictures `ids`, held since a restart, go on. */
export async function continueRuns(store: Store, ids: string[]): Promise<void> {
  if (await ready(store, ids)) await api.continueRuns(ids).catch(failed)
}

/** How long a run's buttons say 已停止 in their place once the person's stop has ended it. */
const STOPPED_MS = 1600

/**
 * How long a stop looks for its run to end, in ms: a run whose engine does not stop it, or a link to the kernel lost,
 * would keep it looking for good. Its buttons show the run as it is then.
 */
const STOP_ENDS_MS = 30_000

/**
 * Stops picture `id`'s run, or takes it out of the queue, from its stop button: its run buttons then say so in their
 * place for a moment (`stopped`), from when the run has ended, which takes a moment after the kernel is told; each
 * picture's for itself, as the person may stop several in a row.
 */
export function stopRun(store: Store, id: string): void {
  const run = store.state.runs.get(id)
  const stop = { said: run?.state === 'queued' ? '已取消' : '已停止' }
  store.set({ stopped: new Map(store.state.stopped).set(id, stop) })
  const clear = () => {
    if (store.state.stopped.get(id) !== stop) return
    const stopped = new Map(store.state.stopped)
    stopped.delete(id)
    store.set({ stopped })
  }
  api.cancel(id).then(
    () => {
      const ended = () => store.state.runs.get(id)?.state !== 'running' && store.state.runs.get(id)?.state !== 'queued'
      const look = () => {
        if (!ended()) return
        off()
        clearTimeout(deadline)
        setTimeout(clear, STOPPED_MS)
      }
      const off = store.subscribe(look)
      const deadline = setTimeout(() => {
        off()
        clear()
      }, STOP_ENDS_MS)
      look()
    },
    (error: unknown) => {
      clear()
      failed(error)
    },
  )
}

/** Makes fix `index` of those picture `id`'s failed run lists, such as a smaller size, and runs it again. */
export async function applyFix(store: Store, id: string, index: number): Promise<void> {
  if (await ready(store, [id])) await api.applyFix(id, index).catch(failed)
}

/**
 * Starts picture `id` and, around it, one picture for each of `others` with the same name, inputs and recipe, fitted
 * to that model; the new pictures and their lines are one undo step, so undo never leaves one waiting without its
 * inputs. The budget weighs them all at once, before any is added: declined, none is. Returns all their ids, `id`
 * first, or none when the user declined past the budget or a run could not be started.
 */
export async function runWithModels(store: Store, id: string, others: ModelPick[]): Promise<string[]> {
  // A picture just drafted, and the lines into it, may not have reached the page's copy yet.
  await store.caughtUp()
  if (!(await ready(store, [id]))) return []
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return []
  const recipe = p.recipe
  // A new input may have arrived after the models were picked. Check every copy before the first paid run.
  const { backend, doc } = store.state
  const sockets = connectedSockets(doc, id)
  for (const { model } of [recipe, ...others]) {
    const issue = inputIssue(backend, model, recipe.output, sockets)
    if (issue) {
      toast(`${backend.models.find((m) => m.id === model)?.name ?? model}：${issue}`)
      return []
    }
  }
  const source = nodeRect(node, p)
  // All are placed before any is added, so each keeps the next out of its place.
  const taken = allRects(store)
  const planned: { on: string; recipe: Recipe }[] = []
  const nodes = others.map((pick, i) => {
    const fitted = fitChange(recipe, pick, store.state.backend)
    planned.push({ on: id, recipe: runRecipe(doc, id, fitted) })
    const size = { w: p.size, h: (p.size * fitted.height) / fitted.width }
    const position = besides(source, size, taken)
    taken.push({ ...position, ...size })
    const params: ImageParams = {
      ...sameShot(p, recipe.prompt),
      recipe: fitted,
      results: [],
      current: 0,
      size: p.size,
      from: id,
      steps: [],
      outputs: {},
      // It takes the source's inputs, a text's words joining its prompt as they join the source's.
      ...(p.textMode && { textMode: p.textMode }),
    }
    return { key: `beside-${i}`, type: IMAGE, position, params }
  })
  const first = await started(store, [id], { planned })
  if (!first) return []
  const edges = nodes.flatMap(({ key }) => sameInputs(store.state.doc, id, key))
  const outcome = await send('canvas.paste', { nodes, edges })
  if (!outcome.ok) return [id]
  const ids = (outcome.result as { ids: string[] }).ids
  return (await started(store, ids, first.grant ? { grant: first.grant } : undefined)) ? [id, ...ids] : []
}

/** The room between the cards of a sweep's cells, all each draws included (`pictureFootprint`), in world units. */
const SWEEP_GAP = 40

/**
 * Makes a sweep of picture `id`: a frame named `title` beside it, holding a picture for each cell at its row and
 * column, each with the source's inputs, added as one undo step. A `blocked` cell is added with the recipe its name
 * says but not started: its model cannot make it, the kernel refuses to run it as it stands, and its card says why
 * until its model or value is changed in place. Of the others, only those whose recipe `runs` here start, as the
 * canvas tells (`recipeStop`): the kernel would fail the rest, and each keeps its card's way to what it lacks instead.
 * The budget weighs those that start before any cell is added, so a sweep declined adds nothing. Returns the frame and
 * its box, or null when nothing was made, as when the words the cells were made of have changed while it waited (`ready`).
 */
export async function createSweep(
  store: Store,
  id: string,
  cells: Cell[],
  title: string,
  runs: (recipe: Recipe) => boolean,
): Promise<{ frame: string; box: Rect } | null> {
  await store.caughtUp()
  const says = () => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    return recipe && runRecipe(store.state.doc, id, recipe).prompt
  }
  const said = says()
  if (!(await ready(store, [id]))) return null
  const { doc } = store.state
  const node = doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe || !cells.length) return null
  // A cell whose prompt the sweep left as the source's words keeps the source's own prompt, or its shot to follow, and
  // the text's line, joined as the source's are, so writing in the text or the shot changes it too; one whose prompt it
  // changed holds the words as its own.
  const text = promptSource(doc, id)
  const own = p.recipe.prompt
  const words = says()
  if (words !== said) {
    toast('提示词已更新，请重新生成网格')
    return null
  }
  const keeps = (c: Cell) => c.recipe.prompt === words
  // One cell size for the grid, as tall as the tallest picture, so its rows and columns line up whatever the shapes.
  const heightOf = (r: Recipe) => (p.size * r.height) / r.width
  const cellH = Math.max(...cells.map((c) => heightOf(c.recipe)))
  // Cells are pitched by all a card draws, its title, ports and control row, so none lands on its neighbour's.
  const footprint = pictureFootprint({ x: 0, y: 0, w: p.size, h: cellH })
  const placed = cells.map((c, i) => {
    const recipe = keeps(c) ? { ...c.recipe, prompt: own } : c.recipe
    const params: ImageParams = {
      ...sameShot(p, recipe.prompt),
      // A cell is told from the others by its values.
      name: c.name,
      recipe,
      results: [],
      current: 0,
      size: p.size,
      from: id,
      steps: [],
      outputs: {},
      ...(c.gridAxes && { gridAxes: c.gridAxes }),
      ...(text?.mode && keeps(c) && { textMode: text.mode }),
    }
    const position = {
      x: c.col * (footprint.w + SWEEP_GAP),
      y: c.row * (footprint.h + SWEEP_GAP) + (cellH - heightOf(c.recipe)) / 2,
    }
    return { id: `cell-${i}`, type: IMAGE, position, params, cell: c }
  })
  // Laid out from the origin first, so the frame's size is known before it is placed beside the source.
  const around = frameAroundCards(placed, title)
  if (!around) return null
  const { w, h } = around.params
  // Clear of frames too: a picture whose middle fell inside another frame would belong to both.
  const frames = Object.values(doc.nodes).flatMap((n) => {
    const f = readFrame(n)
    return f ? [frameBox(n, f)] : []
  })
  const at = besides(nodeRect(node, p), { w, h }, [...allRects(store), ...frames])
  const shift = { x: at.x - around.position.x, y: at.y - around.position.y }
  // Told before the cells are added, so that the budget weighs only what starts.
  const going = placed.map(({ cell }) => !cell.blocked && runs(cell.recipe))
  const planned = placed.filter((_, i) => going[i]).map(({ cell }) => ({ on: id, recipe: cell.recipe }))
  const granted = planned.length ? await started(store, [], { planned }) : {}
  if (!granted) return null
  const pictures = placed.map(({ id: key, type, position, params }) => ({
    key,
    type,
    position: { x: position.x + shift.x, y: position.y + shift.y },
    params,
  }))
  const edges = placed.flatMap(({ id: key, cell }) => sameInputs(doc, id, key).filter((e) => e.port !== PROMPT || keeps(cell)))
  const outcome = await send('canvas.paste', {
    nodes: [{ key: 'frame', type: FRAME, position: at, params: around.params }, ...pictures],
    edges,
  })
  if (!outcome.ok) return null
  const [frame, ...ids] = (outcome.result as { ids: string[] }).ids
  if (!frame) return null
  const starts = ids.filter((_, i) => going[i])
  if (starts.length) await started(store, starts, granted.grant ? { grant: granted.grant } : undefined)
  return { frame, box: { ...at, w, h } }
}
