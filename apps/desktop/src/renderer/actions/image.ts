/**
 * Adding pictures to make, from a draft, as a variant or with several models at once, and starting them. The kernel
 * weighs every run against the budget and asks this page past it; a run not agreed to is refused, and said in a toast.
 */
import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { creativePlan } from '@picreation/kernel/shared/creativePlan'
import {
  blockerButWords,
  canMake,
  castAmong,
  connectBlocker,
  connectedSockets,
  creativeInputs,
  currentInputs,
  draftSampling,
  fitChange,
  fitRecipe,
  IMAGE,
  initialSampling,
  inputEdges,
  inputIssue,
  isSettingNode,
  keptRecipe,
  nameFromPrompt,
  OUT,
  pictureTargets,
  placeOf,
  PROMPT,
  promptSource,
  readImage,
  replacedLine,
  roleName,
  runnableModels,
  runRecipe,
  runSockets,
  sameShot,
  settingNode,
  settingsFor,
  shotPrompt,
  shownAsset,
  stepChain,
  storedTextMode,
  startKeys,
  sumCosts,
  takes,
  titleAt,
  videoOf,
  type CastMember,
  type GenerationRecord,
  type ImageParams,
  type Recipe,
  type Result,
  type Role,
  type Socket,
  type Start,
} from '@picreation/kernel/shared/image'
import { currentValues, droppedFields, fieldsProblem } from '@picreation/kernel/shared/modelFields'
import type { ShownPlaces, ShownPrice } from '@picreation/kernel/shared/places'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { FRAME, frameBox, readFrame } from '@picreation/kernel/shared/frame'
import { NODE_SIZE, pictureFootprint } from '@picreation/kernel/shared/layout'
import { frameAroundCards } from '@picreation/kernel/shared/tidy'
import { cardSettings, goesByFilm, settingsNamed, type ShotSetting } from '@picreation/kernel/shared/shotPlaces'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { hasPicture, takesOver } from '@picreation/kernel/shared/shots'
import { newPictureRecipe } from '@picreation/kernel/shared/standing'
import type { Worded } from '@picreation/kernel/shared/reason'
import { applyRefs } from '@picreation/kernel/shared/refs'
import { KernelError } from '@picreation/kernel/shared/rpc'
import type { Cell } from '@picreation/kernel/shared/sweep'
import { NEW_TEXT_MODE, readText, readWords, TEXT_OUT, type TextMode } from '@picreation/kernel/shared/text'
import type { RunState } from '@picreation/kernel/shared/api'
import { api, randomId } from '../bridge'
import type { Rect } from '../canvas/camera'
import type { DraggedModel } from '../canvas/incoming'
import { besides, clearSpot, draftRect, draftSize, nodeRect } from '../canvas/geometry'
import { drawnCost, showing, variantOf, type SaidCost, type SaidCosts } from '../canvas/prices'
import { amounts, mayCharge, priceText } from '../canvas/RecipeBar'
import { variantCost } from '../canvas/hooks/useCheck'
import { offerOf } from '../canvas/stepState'
import { cardsSaved, savedDoc } from '../film/project'
import type { VideoSetup } from '../state/workspace'
import type { State, Store } from '../store'
import { dismiss, toast } from '../toast'
import { leftFiles, LONGEST, lostMasks, lostSoFar, saveAll } from '../unsaved'
import { allRects, awaitedBy } from './added'
import { allSaved, createdId, failed, send, setRecipe, setRecipes, tell, written } from './commands'
import { textsMade } from './text'
import { cardPrompt, keepEnglish, translating } from './translation'

export { NODE_SIZE }

/** What a new picture or video starts with, on the model `pick` names where it names one. */
export function newRecipe(store: Store, prompt = '', pick?: Pick<Recipe, 'model' | 'output'>): Recipe {
  const { settings, backend } = store.state
  const base = newPictureRecipe(settings, backend, prompt)
  return pick ? initialSampling(fitRecipe({ ...base, ...pick }, backend), backend) : base
}

/** Check the exact offer again after saving the shot and on arrival. Fitting a draft silently could change what it costs. */
export function videoDraftIssue(info: State['backend'], { recipe, on }: VideoSetup): string | null {
  if (!recipe || info.starting) return null
  if (placeOf(info, recipe.model) !== on)
    return info.models.some((m) => m.id === recipe.model) ? '视频模型的运行位置已更改，请重新选择' : '找不到所选视频模型，请重新选择'
  for (const { model, input } of pictureTargets(info, 'video')) {
    if (input.role !== 'first' || model.id !== recipe.model || (on !== undefined && model.backend !== on)) continue
    const offer = { models: [model], backends: info.backends }
    if (recipe.output !== 'video' || !equal(fitRecipe(recipe, offer), recipe) || droppedFields(recipe, offer.models).length)
      return '当前模型不再支持这组视频参数，请重新选择'
    const plugin = info.backends.find((b) => b.id === model.backend)!.plugin
    return fieldsProblem(model, currentValues(recipe)?.[plugin])
  }
  return '所选视频模型不可用或不支持首帧，请重新选择'
}

/** The model that redraws a part of a picture made with `recipe`, none for one brought in, while the step names none. */
export const ownModel = (store: Store, recipe: Recipe | null): string => (recipe ?? newRecipe(store)).model

/**
 * The model a picture whose own is missing here takes instead: the one a new picture gets, the person's default where
 * it can run, else one that can, so it runs on whatever was set up, a platform or this machine; empty when none can.
 */
export const fallbackModel = (state: Pick<State, 'settings' | 'backend'>): string => newPictureRecipe(state.settings, state.backend).model

/** Pictures `ids` made with the fallback model instead, each fitted to it, as one step to undo. */
export function swapModel(store: Store, ids: readonly string[]): void {
  const { doc, backend } = store.state
  const model = fallbackModel(store.state)
  const changes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe: fitChange(recipe, { model }, backend) }] : []
  })
  setRecipes(store, changes)
}

/**
 * The recipe a picture drafted from a model dragged out of the 模型库 starts from: with that model, or the default
 * model with a dragged LoRA or VAE. A model nothing here runs now, as one whose backend lists it but cannot run yet,
 * keeps its ref, as an imported recipe's does, so the bar keeps it and says what it lacks instead of drafting with
 * another model. One that runs now gets no ref, as it waits for nothing.
 */
export function modelRecipe(store: Store, { ref, model }: DraggedModel): Recipe {
  const { backend, models, settings } = store.state
  if (model !== undefined) {
    const recipe = newRecipe(store, '', { model, output: canMake(backend, model, 'image') ? 'image' : 'video' })
    return runnableModels(backend).some((m) => m.id === model) ? recipe : { ...recipe, refs: [ref] }
  }
  if (ref.kind === 'model') return initialSampling({ ...newPictureRecipe(settings, backend), model: ref.name, refs: [ref] }, backend)
  return applyRefs({ ...newRecipe(store), refs: [ref] }, backend, models.models)
}

/** What the control row changes: the recipe of a picture in the project, or of a new picture not made yet. */
export interface RecipeEdit {
  /** `was` holds what stood in the fields of `patch` as the person began to write in them (`setRecipe`). */
  set(patch: Partial<Recipe>, was?: Partial<Recipe>): void
  /** The roles its inputs feed it in, which a model picked must take. */
  roles(doc: ProjectDocument): Role[]
  /** Every input socket, including a shared prompt, when the editor has it. */
  inputs?(doc: ProjectDocument): Socket[]
}

/** A card and any comparison copies keep their own fitted settings. Check each before creating or charging for it. */
export function pictureInputIssue(doc: ProjectDocument, id: string, recipe: Recipe, backend: State['backend']): string | null {
  if (recipe.creation?.studio) return blockerButWords(doc, id, backend, recipe)
  if (!backend.models.some((m) => m.id === recipe.model)) return null
  const roles = runSockets(doc, id, recipe, backend)
  const issue = inputIssue(backend, recipe.model, recipe.output, roles)
  if (issue || (!recipe.creation && !roles.includes('control'))) return issue
  return creativePlan(backend, recipe, creativeInputs(doc, id, recipe, backend)).problem ?? null
}

/** The control row's edit of picture `id`'s recipe in the project. */
export const pictureEdit = (store: Store, id: string): RecipeEdit => ({
  set: (patch, was) => setRecipe(store, id, patch, was),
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
  /** The settings it is made with and those taken off it, where they are its own (`ImageParams`). */
  cast?: ImageParams['cast']
  castOut?: ImageParams['castOut']
  /** The storyboard supplied a specific video recipe. Keep its model and its full cast, even when it cleared both overrides. */
  boardChoice?: true
  /** Other models to make it with too, each into a picture of its own. */
  also?: ModelPick[]
  /** A copied or hand-set value stays even when it equals the model's default. Only the draft needs this distinction. */
  keepSampling?: { [K in keyof Start]?: boolean }
  /**
   * How the text in `inputs` joins its own prompt, kept from the picture it is made the same as (做同款), as that picture
   * keeps it (`ImageParams.textMode`): null for a line drawn before lines chose. Without it, as a line drawn now.
   */
  textMode?: TextMode | null
  /** 做同款 keeps the chosen model even when unavailable. Null means the copy has no usable original seed. */
  sameSeed?: number | null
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

export const sameDraftRecipe = (made: Recipe, draft: Recipe): boolean => equal(plain(made), plain(draft))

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
      made && sameDraftRecipe(made, kept) && equal(into.map((e) => line(e.from.node, e.to.port, storedTextMode(node))).sort(), lines.sort())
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
const draftShows = (doc: ProjectDocument, d: Draft) => {
  const shown: ReturnType<typeof videoOf> = d.moves === undefined ? {} : videoOf(doc, d.recipe.output, d.inputs, d.moves)
  if (d.boardChoice) {
    delete shown.cast
    delete shown.castOut
  }
  if (d.cast) shown.cast = d.cast
  if (d.castOut) shown.castOut = d.castOut
  return shown
}

/** Whose settings draft `d` goes by: its shot's, or its own. */
export function draftOf(doc: ProjectDocument, d: Draft): Pick<ImageParams, 'shotId' | 'cast' | 'castOut'> {
  const { shotId, cast, castOut } = draftShows(doc, d)
  return { ...(shotId !== undefined && { shotId }), ...(cast && { cast }), ...(castOut && { castOut }) }
}

/** The settings of what `of` says a new picture of `recipe` is of, as its card's will be (`settingsFor`). */
export const newSettings = (doc: ProjectDocument, of: Partial<ImageParams>, recipe: Recipe): readonly ShotSetting[] =>
  recipe.output === 'audio' ? [] : cardSettings(doc.nodes, of)

/** `newSettings` with which of their pictures go along with what `inputs` bring. */
export const newCast = (
  { doc, backend }: Pick<State, 'doc' | 'backend'>,
  of: Partial<ImageParams>,
  inputs: Readonly<Draft['inputs']>,
  recipe: Recipe,
): CastMember[] => {
  const lines = inputs.map(({ from, role }) => ({ role, asset: role === PROMPT ? null : shownAsset(doc, from) }))
  return castAmong(newSettings(doc, of, recipe), lines, recipe, backend)
}

/** Takes setting `entityId` off picture `id` alone; its shot keeps it. */
export const takeSettingOff = (store: Store, id: string, entityId: string) => send('image.takeSettingOff', { id, entityId }, { store })

/** Has picture `id` go by all the settings of its shot again. */
export const followSettings = (store: Store, id: string) => send('image.setCast', { id }, { store })

/** What draft `d` says before a text's words join it: its own prompt, or without one the words of the shot it is for. */
export const draftPrompt = (doc: ProjectDocument, d: Draft): string =>
  d.recipe.prompt.trim()
    ? d.recipe.prompt
    : (shotPrompt(doc, draftShows(doc, d).shotId, d.recipe.output, newSettings(doc, draftOf(doc, d), d.recipe)) ?? d.recipe.prompt)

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
  // A draft has no image.setRecipe command to remove an explicitly cleared group.
  if (rest.creation && !Object.keys(rest.creation).length) delete rest.creation
  const next = source?.model === rest.model ? { ...rest, source } : rest
  // A model pick passes the entire fitted recipe. Individual sampling edits pin only the field the person changed.
  const keepSampling = patch.model === undefined ? { ...d.keepSampling, ...startKeys(patch) } : d.keepSampling
  const recipe = startedAgain(d.recipe, draftSampling(d.recipe, next, backend, keepSampling), startOf)
  return { ...d, recipe, ...(keepSampling && { keepSampling }) }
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
  store: Store,
  position: { x: number; y: number },
  params: ImageParams,
  lines: PastedLine[],
  use = false,
  ask?: string,
  refused?: (why: Worded) => void,
  visit?: string,
  seen?: { documentId: string; baseRev: number },
): Promise<string | null | undefined> {
  const add = (command: string, args: unknown) => send(command, args, { store, id: ask, refused, visit, ...seen })
  const alone = !lines.length && params.shotId === undefined
  const outcome = alone
    ? await add('node.create', { type: IMAGE, position, params })
    : await add('canvas.paste', {
        nodes: [{ key: NEW, type: IMAGE, position, params }],
        edges: lines,
        ...(use && { use: [NEW] }),
      })
  if (!outcome.ok && seen && outcome.code === 'stale') toast('项目已更新，请重新确认')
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
    visit,
    seen,
  }: {
    whole?: boolean
    visit?: string | undefined
    refused?: (why: Worded) => void
    asks?: (ask: Ask | undefined) => void
    /** Taking over a shot must not replace a selection made since the page saw it. */
    seen?: { documentId: string; baseRev: number }
  } = {},
): Promise<string | null> {
  const standing = draftPicture(store.state, draft)
  if (standing) return standing.id
  const ask = draft.ask ?? askFor(store.state, draft, whole, refused)
  if (!ask) return null
  if (ask !== draft.ask) asks(ask)
  const { x, y } = draftRect(draft)
  const id = await addPicture(store, { x, y }, ask.params, ask.lines, ask.use, ask.id, refused, visit, seen)
  if (id === null) asks(undefined)
  return id ?? null
}

/** What the kernel is to be asked for draft `draft`; null where it is refused as `createPicture` says. */
function askFor({ doc, backend }: State, draft: Draft, whole: boolean, refused: (why: Worded) => void = tell): Ask | null {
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
  for (const message of lacks) {
    if (!message) continue
    if (whole) {
      refused({ message })
      return null
    }
    toast(message)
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
    // The person may have translated the restored draft before the page heard of this card.
    const own = readImage(made)?.recipe
    if (own && d.recipe.english?.length && !equal(d.recipe.english, own.english))
      keepEnglish(store, [{ id: made.id, runs: runRecipe(store.state.doc, made.id, own) }], d.recipe.english)
    store.set({
      drafts: drafts.filter((other) => other !== d),
      // Used, what was written on the empty canvas goes; words its model takes none of were left out of the picture.
      ...(d.fromStart && own?.prompt === d.recipe.prompt && { start: {} }),
      ...(awaitingStart?.picture === '' && { awaitingStart: { ...awaitingStart, picture: made.id } }),
    })
  }
}

/** An unbound setting can change its pictures without changing revision. Compare the actual inputs the model takes. */
function changedInputs(doc: ProjectDocument, backend: State['backend'], made: GenerationRecord): boolean {
  if (!made.cast?.length) return made.inputs.some((i) => isSettingNode(i.node) || shownAsset(doc, i.node) !== i.asset)
  const lines = made.inputs.filter((i) => !isSettingNode(i.node))
  if (lines.some((i) => shownAsset(doc, i.node) !== i.asset)) return true
  const cast = castAmong(settingsNamed(doc.nodes, made.cast), lines, made.recipe, backend)
  const now = cast.flatMap(({ entityId, adds }) => adds.map((asset) => ({ node: settingNode(entityId), role: 'reference', asset })))
  return !equal(
    made.inputs.filter((i) => isSettingNode(i.node)),
    now,
  )
}

/** A batch's requested seed is not the seed that made a particular result. Only the recorded one can be reused. */
export function fixedSeed({ backend, doc, server }: State, made: GenerationRecord | undefined, edited = false) {
  if (made?.seed === undefined) return { seed: null, label: '一模一样', hint: '原图没有记录种子' }
  const { recipe, seed } = made
  if (seed < 0 || seed >= 2 ** 32) return { seed: null, label: '一模一样', hint: '原图种子超出可用范围' }
  if (!takes(backend, recipe).seed) return { seed: null, label: '一模一样', hint: '模型不支持固定种子' }
  const at = placeOf(backend, recipe.model)
  const place = backend.backends.find((b) => b.id === at)
  const changed = made.provenance && made.provenance.backend.id !== at
  const uncertain = server || !place?.ready || place.cloud || place.machine !== undefined || changed || made.note
  const otherInput = changedInputs(doc, backend, made)
  const caution = edited ? '不含编辑步骤' : otherInput ? '输入图片已变' : uncertain ? '结果可能不同' : ''
  return { seed, label: caution ? '用原图种子' : '一模一样', hint: caution || '固定原图种子', caution }
}

/** The quantity and the price shown together when the person chose to generate a variant. */
export interface VariantOrder {
  count: number
  said: SaidCost
}

/** The pictures a variant of which is on its way: another press meanwhile, as of its key, was shown no other price. */
const varying = new Set<string>()

/** The toast that offers each picture's variant at a price (`showPrice`), which one press pays, by its button or the key. */
const offers = new Map<string, number>()

/**
 * Makes another picture with a fresh seed, at the quantity and price confirmed together in 变体. Without an explicit
 * order, only the price drawn for the card's full quantity counts (`variantOf`); if none is in sight, `showPrice`
 * asks first. The copy keeps its input lines and the way text joins its prompt. A declined budget adds nothing.
 */
export async function createVariant(store: Store, id: string, order?: VariantOrder): Promise<string | null> {
  if (varying.has(id)) return null
  const recipe = readImage(store.state.doc.nodes[id])?.recipe
  if (!recipe) return null
  const { count, said } = order ?? { count: recipe.count, said: drawnCost(store, variantOf(id)) }
  const offer = offers.get(id)
  if (offer !== undefined) dismiss(offer)
  offers.delete(id)
  varying.add(id)
  try {
    if (!said && mayCharge(store.state.backend, recipe.model) && (await showPrice(store, id, recipe))) return null
    return await vary(store, id, count, said?.price)
  } finally {
    varying.delete(id)
  }
}

/**
 * Says in a toast what a variant of picture `id`, of `recipe`, costs, which a press pays while that shows: whether it did,
 * or could not ask. One its backend refuses costs nothing, and its run says why.
 */
async function showPrice(store: Store, id: string, recipe: Recipe): Promise<boolean> {
  const { current } = store.operation()
  try {
    if (goesByFilm(readImage(store.state.doc.nodes[id])) && !(await allSaved('生成', []))) return true
    await cardsSaved(store, [id])
    if (!current()) return true
    const result = await api.check(id)
    if (!current()) return true
    const cost = variantCost(recipe, [{ result }], store.state.backend)
    if (!cost) return false
    const hide = showing(store, { [variantOf(id)]: cost.said })
    const taken = () => {
      hide()
      if (current() && offers.get(id) === shown) void createVariant(store, id, { count: recipe.count, said: cost.said })
    }
    const press = { label: '生成', run: taken, lapse: hide }
    const price = priceText({ ...cost, places: cost.said.steps, free: false, rate: result.rate ?? null })
    const shown = toast(`变体 ${recipe.count} ${recipe.output === 'image' ? '张' : '段'}：${price}，再按一次生成`, PRICE_SHOWS_MS, press)
    offers.set(id, shown)
  } catch (error) {
    failed(error)
  }
  return true
}
/** How long a price said in a toast shows: long enough to read it and press again. */
const PRICE_SHOWS_MS = 8000

async function vary(store: Store, id: string, count: number, price: ShownPrice | undefined): Promise<string | null> {
  const { current } = store.operation()
  if (!(await ready(store, [id], '生成', { copied: true })) || !current()) return null
  const isCut = watchConnection(store)
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const source = nodeRect(node, p)
  const at = besides(source, { w: source.w, h: source.h }, allRects(store))
  const recipe = { ...p.recipe, seed: null, count }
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
  const lines = sameInputs(store.state.doc, id, NEW)
  const planned = [{ on: id, recipe: runRecipe(store.state.doc, id, recipe), ...(price && { price }) }]
  const agreed = await started(store, [], { planned })
  if (!agreed || !current()) return null
  const created = await addPicture(store, at, params, lines)
  if (!created || !current()) return null
  if (!isCut()) await startedPlanned(store, [created], planned, agreed)
  return current() ? created : null
}

/** A model at one of its tiers, as the model chip offers it. */
export interface ModelPick {
  model: string
  tier: string
}

export type RunsWith = ReturnType<typeof runsWith>

/** What card `id` is run with: its recipe with the words that feed it, the pictures it reads, its settings, and its edit steps. */
export function runsWith(doc: ProjectDocument, id: string) {
  const p = readImage(doc.nodes[id])
  // What another person's tool is set to is no part of the picture yet (`Step.draft`).
  const steps = p && stepsOf(p)
  if (!p?.recipe) return { steps }
  // The project leaves these out of a recipe it saves where they say nothing, which is no change of it.
  const { source, plugins = {}, modelFields = {}, ...recipe } = runRecipe(doc, id, p.recipe)
  const file = source?.model === recipe.model ? source : undefined
  return { recipe: { ...recipe, file, plugins, modelFields }, inputs: currentInputs(doc, id), cast: settingsFor(doc, id, p.recipe), steps }
}

/**
 * Tells from now on whether the connection was lost since, which a toast says: a run that waited for it does not start,
 * as what others set meanwhile nobody here has seen.
 */
export function watchConnection(store: Store): () => boolean {
  const { cuts } = store
  return () => {
    const isCut = store.cuts !== cuts
    if (isCut) toast('连接中断，未生成')
    return isCut
  }
}

/**
 * Watches until `stop` whether someone else changes what `look` finds in the project, from now on or since the person
 * knew it as `since`. What the person sets is none of that, as they know of it: `knows` hears what they know it as.
 */
export function watchChanges<T>(
  store: Store,
  look: (doc: ProjectDocument) => T,
  { since, knows }: { since?: T | undefined; knows?: (now: T) => void } = {},
): { isChanged(): boolean; stop(): void } {
  // As JSON, which `since` was kept as while another project was open: that has no `undefined`.
  const looked = (doc = store.state.doc) => JSON.parse(JSON.stringify(look(doc))) as T
  let [seen, shown, saved, cuts] = [store.state, looked(), looked(savedDoc(store)), store.cuts]
  let isChanged = since !== undefined && !equal(shown, since)
  if (!isChanged) knows?.(shown)
  // What the person sets shows at once, on the project as the page has it, or comes with a revision nobody else made.
  const stop = store.subscribe(() => {
    const { doc, documentId, rev } = store.state
    if (doc === seen.doc) return
    // A kernel started again counts its revisions anew.
    const isTold = documentId !== seen.documentId || (rev !== seen.rev && rev !== store.ownRev)
    const [before, had, isCut] = [shown, saved, store.cuts !== cuts]
    ;[seen, shown, saved, cuts] = [store.state, looked(), looked(savedDoc(store)), store.cuts]
    // Words of one's own not saved yet can hide it. After a cut the project may also have those, by an answer that was lost.
    if (isTold && !isCut && !equal(saved, had)) isChanged = true
    if (equal(shown, before)) return
    if (isTold) isChanged = true
    else if (!isChanged) knows?.(shown)
  })
  return { isChanged: () => isChanged, stop }
}

/** What says no to a press of a run button while what it needs is still on its way (`watchPress`). */
export interface Press {
  /** Whether it may start as things are now; a toast says why not. */
  holds(): boolean
  /** Settles once the connection is lost, which nothing waits out: the press is over. */
  cut: Promise<void>
  stop(): void
}

/**
 * Watches a press of a run button, from the press until `stop`: it starts nothing without a connection, nor once it was
 * lost, though it is back, nor where someone else changed what `look` finds. Nobody pays for what they have not seen.
 */
export function watchPress(store: Store, then: '生成' | '运行', look: (doc: ProjectDocument) => unknown): Press {
  const [{ cuts }, lost] = [store, lostSoFar()]
  const changes = watchChanges(store, look)
  const cut = Promise.withResolvers<void>()
  const off = store.subscribe(() => store.cuts !== cuts && cut.resolve())
  return {
    cut: cut.promise,
    holds() {
      // Of an edit let go of, as of a step deleted meanwhile, a toast told already.
      if (lostSoFar() !== lost) return false
      const why = !store.state.online ? '未连接' : store.cuts !== cuts ? '连接中断' : changes.isChanged() ? '参数刚有变化' : undefined
      if (why) toast(`${why}，未${then}`)
      return !why
    },
    stop() {
      changes.stop()
      off()
    },
  }
}

/** Those of `ids` that would be made with a mask not stored yet: the pictures it is of, and what they feed in the same press. */
function lackingMask(doc: ProjectDocument, ids: readonly string[]): Set<string> {
  const held = new Set(ids.filter((id) => leftFiles([id]).length))
  for (const id of held) for (const fed of ids) if (inputEdges(doc, fed).some(({ edge }) => edge.from.node === id)) held.add(fed)
  return held
}

/**
 * Saves what cards `ids` are run with: what was set on them, and the words that feed them. One that
 * goes by the film (`goesByFilm`) waits for the edits of that too. Resolves with those that may start, or null:
 * nothing starts, which a toast says, while some of it cannot be saved, nor where the press no longer holds
 * (`watchPress`); a mask that cannot be stored keeps back only what would be made with it. What the person sets while it
 * waits is run too. Of a picture just made of `draft`, the page may know what feeds it from that alone yet. Pictures only
 * `copied` have none of their steps run. A text the kernel has yet to make has no words to save until then: while it is
 * waited for, `ids` say 排队中 (`State.starting`), and are not started twice.
 */
async function ready(
  store: Store,
  ids: readonly string[],
  then: '生成' | '运行' = '生成',
  { draft, copied }: { draft?: Draft; copied?: true } = {},
): Promise<string[] | null> {
  const { current } = store.operation()
  const waiting = () => then === '生成' && store.state.translating.size > 0 && translating(store, ids.map(cardPrompt))
  if (waiting()) return null
  if (ids.some((id) => store.state.starting.has(id))) {
    toast('已在排队')
    return null
  }
  const feeding = draft?.inputs.map(({ from }) => from)
  const texts = draft?.inputs.flatMap(({ from, role }) => (role === PROMPT ? from : [])) ?? []
  const masks = draft || copied ? [] : ids
  const press = watchPress(store, then, (doc) =>
    feeding ? feeding.map((id) => readText(doc.nodes[id])?.text ?? shownAsset(doc, id)) : ids.map((id) => runsWith(doc, id)),
  )
  const made = draft
    ? [{ ...draftShows(store.state.doc, draft), recipe: draft.recipe }]
    : ids.map((id) => readImage(store.state.doc.nodes[id]))
  const isFilmed = then === '生成' && made.some(goesByFilm)
  const madeWith = [...ids, ...texts]
  let isSaid = false
  /** Has `ids` say which text their start waits for, if it does for one, and returns what they say. */
  const awaited = (): string | undefined => {
    if (!current()) return undefined
    const [text] = awaitedBy(store.state, madeWith)
    if (!text) return undefined
    const why = text.closing ? `${text.closing} 正在移除` : `${readWords(text.node)?.name} 正在保存`
    store.set({ starting: new Map([...store.state.starting, ...ids.map((id) => [id, why] as const)]) })
    isSaid = true
    return why
  }
  awaited()
  try {
    if (!press.holds() || !(await textsMade(store, madeWith, then, press))) return null
    if (leftFiles(masks).length) await saveAll(false, masks)
    const lost = lostMasks(masks)
    const held = lackingMask(store.state.doc, masks)
    const names = ids.flatMap((id) => (held.has(id) ? [`「${titleAt(store.state.doc, id)}」`] : []))
    if (lost) tell({ ...lost, message: `${names.join('、')}未${then}，${lost.message}` })
    const goes = ids.filter((id) => !held.has(id))
    if (ids.length && !goes.length) return null
    if (isFilmed && !(await allSaved(then, []))) return null
    const areWritten = () => written(store, [...(feeding ?? []), ...goes], then, [])
    if (!(await areWritten())) return null
    // They are made with a text added at them meanwhile too, but whoever goes on adding is not followed for ever.
    const end = Date.now() + LONGEST
    for (let why = awaited(); why; why = awaited()) {
      if (Date.now() > end) {
        toast(`${why}，未${then}`)
        return null
      }
      if (!(await textsMade(store, madeWith, then, press)) || !(await areWritten())) return null
    }
    return current() && press.holds() && !waiting() ? goes : null
  } finally {
    press.stop()
    if (isSaid && current()) store.set({ starting: new Map([...store.state.starting].filter(([id]) => !ids.includes(id))) })
  }
}

/**
 * What the run buttons of pictures `ids` say now that running each costs, for a run to carry, so that it pays for nothing
 * the person was not told. Read at the press, before anything is waited for, as a price that comes in later was not seen;
 * none of a picture whose button names no price. The run checks the picture and the steps as they are by then, and stops
 * before what costs more, naming its price.
 */
const saidNow = (store: Store, ids: string[]): SaidCosts =>
  Object.fromEntries(
    ids.flatMap((id) => {
      const cost = drawnCost(store, id)
      return cost ? [[id, cost]] : []
    }),
  )

/** What a run carries of what a button `said` that pictures cost: their edit steps, and making each. */
function carried(said: SaidCosts): Pick<NonNullable<Parameters<typeof api.run>[1]>, 'shown' | 'prices'> {
  const costs = Object.entries(said)
  const shown = Object.fromEntries(costs.flatMap(([id, { steps }]) => (Object.keys(steps).length ? [[id, steps]] : [])))
  const prices = Object.fromEntries(costs.flatMap(([id, { price }]) => (price ? [[id, price]] : [])))
  return { ...(Object.keys(shown).length && { shown }), ...(Object.keys(prices).length && { prices }) }
}

/** How `started` starts pictures: as the kernel's `run` takes it, and what the button pressed `said` they cost. */
type Starting = Omit<NonNullable<Parameters<typeof api.run>[1]>, 'shown' | 'prices'> & {
  said?: SaidCosts
  /** Told that the kernel's answer was lost, so that they may be under way. */
  lost?: () => void
}

/**
 * Starts the given pictures, at what the button pressed `said` that they and the edit steps after them cost; null, said
 * in a toast, when the kernel did not take them.
 */
async function started(store: Store, ids: string[], { said = {}, lost, ...how }: Starting = {}): Promise<{ grant?: string } | null> {
  const options = { ...how, ...carried(said) }
  try {
    store.set({ ordered: [...new Set([...store.state.ordered, ...ids])] })
    return await api.run(ids, Object.keys(options).length ? options : undefined)
  } catch (error) {
    // A server's gateway says these two of a kernel that may have taken the call before it was cut off.
    if (!(error instanceof KernelError) || error.code === 'unavailable' || error.code === 'internal') lost?.()
    else store.set({ ordered: store.state.ordered.filter((id) => !ids.includes(id)) })
    failed(error)
    return null
  }
}

/**
 * Starts the given pictures, as `started` does; imported ones are skipped, since there is nothing to make. With `missing`,
 * so are those whose shot has a picture by the time the kernel comes to them.
 */
export async function run(
  store: Store,
  ids: string[],
  said = saidNow(store, ids),
  { confirmed, ...how }: Pick<Starting, 'missing'> & { confirmed?(): boolean } = {},
): Promise<void> {
  const runnable = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe)
  // Those that wait to start do so by themselves.
  const more = runnable.filter((id) => !store.state.starting.has(id))
  const goes = runnable.length ? await ready(store, more.length ? more : runnable) : null
  // A storyboard confirmation belongs to one visit and first frame, even while `ready` is saving edits.
  if (goes && (!confirmed || confirmed())) await started(store, goes, { said, ...how })
}

/** What `makePicture` last asked for of each recipe, with the card it became once the kernel told, and its undo step. */
const ordered = new WeakMap<Store, Map<string, { draft: Draft; card?: string; visit?: string | undefined }>>()

/**
 * Adds a picture of `recipe` where the canvas has room, tells `added` its id and starts it, at what its button `said`; it
 * is one undo step with what else was sent in `visit`. Pressed again before that card runs, as where an answer was lost or
 * the page has not heard of the run yet, it goes on with the same one, which the kernel never runs twice at once.
 */
export async function makePicture(
  store: Store,
  recipe: Recipe,
  said: SaidCost | undefined,
  { added, visit }: { added(id: string): void; visit?: string | undefined },
): Promise<void> {
  const { current } = store.operation()
  const isCut = watchConnection(store)
  const orders = ordered.get(store) ?? new Map<string, { draft: Draft; card?: string; visit?: string | undefined }>()
  ordered.set(store, orders)
  const key = JSON.stringify([store.state.documentId, recipe])
  const before = orders.get(key)
  if (before?.card !== undefined && store.state.online) await store.caughtUp()
  if (!current() || isCut()) return
  const { doc } = store.state
  const isOpen = (card: string) => readImage(doc.nodes[card])?.recipe?.prompt === recipe.prompt && !wasStarted(store.state, card)
  const again = before && (before.card === undefined || isOpen(before.card)) ? before : undefined
  const at = () => clearSpot({ x: 0, y: 0 }, draftSize(recipe), allRects(store))
  const { draft, ...known } = again ?? { draft: { at: at(), recipe, inputs: [] }, visit }
  const asks = (ask: Ask | undefined) => void (ask ? orders.set(key, { ...known, draft: { ...draft, ask } }) : orders.delete(key))
  const id = known.card ?? (await createPicture(store, draft, { whole: true, asks, visit: known.visit }))
  if (!id || !current()) return
  if (again && known.card === undefined && store.state.online) {
    // The order was done the first time, and the kernel answers with that card, also where it was undone since.
    await store.caughtUp()
    if (!current() || isCut()) return
    if (!store.state.doc.nodes[id]) {
      orders.delete(key)
      return makePicture(store, recipe, said, { added, visit })
    }
  }
  orders.set(key, { draft, card: id })
  // A reused card can outlive the login that was watching for its result.
  added(id)
  if (current() && !isCut()) await runDraft(store, id, draft, said ? { [id]: said } : {})
}

/** Starts picture `id`, just made of `draft`, at what its button `said`: what feeds it can still wait to be saved. */
export async function runDraft(store: Store, id: string, draft: Draft, said: SaidCosts): Promise<void> {
  if (await ready(store, [id], '生成', { draft })) await started(store, [id], { said })
}

/**
 * Makes the picture of failed run `run` again, at what the button pressed `said`. A 重试 that names the price the run
 * stopped on, which is that of the picture alone, pays that and no more: its edit steps then stop at theirs. One for
 * several that stopped together (`Offer.all`) makes them all, each at its own. Of a press for the shots without a picture,
 * those that have got one since are left out, as they would be paid for again.
 */
export async function retryPicture(store: Store, { node, retry }: Extract<RunState, { state: 'failed' }>, said?: SaidCosts): Promise<void> {
  if (!retry) return run(store, [node], said)
  const {
    cost,
    hourly,
    video,
    missing,
    all = { [node]: { ...(cost && { cost }), ...(hourly && { hourly }), ...(video && { video }) } },
  } = retry
  const ids = Object.keys(all)
  if (missing && ids.every((id) => hasPicture(store.state.doc, id, new Set()))) return void toast('镜头已有画面，未重新生成')
  await run(store, ids, Object.fromEntries(Object.entries(all).map(([id, price]) => [id, { price, steps: {} }])), missing && { missing })
}

/**
 * Makes picture `id` anew though a job of it that was lost may be done, which stays in the queue's list, at what the
 * button pressed `said` that it and its edit steps cost.
 */
export async function runAnew(store: Store, id: string, said: SaidCost | undefined): Promise<void> {
  if (await ready(store, [id])) await started(store, [id], { anew: true, said: said ? { [id]: said } : {} })
}

/**
 * Runs picture `id`'s edit steps that are out of date, in order, up to step `until` when given; it shows in the runs
 * like making a picture. `again` has it run `until` even when that is current, for more results. It carries `shown`, where
 * the button pressed says they go and what they cost there, so it stops before one that costs more by the time the page's
 * own changes are in, or that the button said nothing of. `free`, as an instant run sends it, has the kernel run them
 * only while they spend nothing.
 */
export async function runSteps(
  store: Store,
  id: string,
  until?: string,
  { free, again, shown }: { free?: true; again?: true; shown?: ShownPlaces | undefined } = {},
): Promise<void> {
  const preview = free && store.operation()
  if (!(await (free ? written(store, [id]) : ready(store, [id], '运行')))) return
  if (preview && !preview.current()) return
  const p = again ? readImage(store.state.doc.nodes[id]) : null
  const current = p && stepChain(p).some((l) => l.step.id === until && l.fresh)
  const options = {
    ...(free && { free }),
    ...(current && { again: true as const }),
    ...(shown && Object.keys(shown).length && { shown }),
  }
  const sent = Object.keys(options).length
    ? api.runSteps(id, until ?? null, options)
    : until === undefined
      ? api.runSteps(id)
      : api.runSteps(id, until)
  await sent.catch(failed)
}

/**
 * Runs the edit steps again that failed run `run` stopped in: up to the one it was asked to go up to, though it is
 * current, as that is one the person asked more results of, at what the button counts of them (`shown`); or where it
 * names a price instead (`RunState.retry`), which is of the step it stopped on alone, up to that at that price.
 */
export const retrySteps = (
  store: Store,
  { node, step, until, retry }: Extract<RunState, { state: 'failed' }>,
  shown?: ShownPlaces,
): Promise<void> =>
  retry && step
    ? runSteps(store, node, step.id, { again: true, shown: offerOf(retry, step.id).places })
    : runSteps(store, node, until, { again: true, shown })

/**
 * Cancels `runs`, those that wait first, once the kernel has them all out of the queue the ones under way: a run that
 * stops frees its place, which would start the next one waiting, maybe a paid one, before that one's cancel came. What
 * came all the same is told as of one (`stopRun`).
 */
export async function cancelRuns(store: Store, runs: readonly RunState[]): Promise<void> {
  const came = cameSince(
    store,
    runs.map((r) => r.node),
  )
  const cancel = (state: (s: RunState['state']) => boolean) =>
    Promise.all(runs.filter((r) => state(r.state)).map((r) => api.cancel(r.node)))
  await cancel((s) => s === 'queued')
    .then(() => cancel((s) => s !== 'queued'))
    .then(() => came.tell(() => undefined), failed)
}

/** Lets the runs of pictures `ids`, held since a restart, go on, at what the button pressed `said` that each costs. */
export async function continueRuns(store: Store, ids: string[], said = saidNow(store, ids)): Promise<void> {
  const goes = await ready(store, ids)
  const costs = carried(said)
  if (goes) await (Object.keys(costs).length ? api.continueRuns(goes, costs) : api.continueRuns(goes)).catch(failed)
}

/** How long a run's buttons say 已停止 in their place once the person's stop has ended it. */
const STOPPED_MS = 1600

/**
 * How long a stop looks for its run to end, in ms: a run whose engine does not stop it, or a link to the kernel lost,
 * would keep it looking for good. Its buttons show the run as it is then.
 */
const STOP_ENDS_MS = 30_000

/**
 * Watches what the runs of pictures `ids` still make once the person stops them, as some of it may come only after that
 * and is paid for too: `tell` says it with its cost in a toast as the last of them ends, whenever that
 * is, and has `over` hear whether they did in time.
 */
function cameSince(store: Store, ids: readonly string[]) {
  const results = (id: string) => readImage(store.state.doc.nodes[id])?.results ?? []
  const before = new Set(ids.flatMap(results).map((r) => r.asset))
  /** What each had once its run ended: run again while another still stops, what it makes then is none of the stopped. */
  const ended = new Map<string, Result[]>()
  const say = () => {
    const came = [...ended.values()].flat().filter((r) => !before.has(r.asset))
    if (!came.length) return
    const videos = came.filter((r) => r.kind === 'video').length
    const unit = !videos ? '张' : videos === came.length ? '段' : '项'
    const cost = amounts(sumCosts(came.flatMap((r) => r.made?.cost ?? [])), false)
    const isOpen = store.state.openRequests.some(
      ({ node, status }) => node !== undefined && ids.includes(node) && (status === 'cancelling' || status === 'stopped'),
    )
    toast(`已停止，完成 ${came.length} ${unit}${cost && `，花费 ${cost}`}${isOpen ? '，另有任务可能仍会计费' : ''}`)
  }
  return {
    tell(over: (inTime: boolean) => void): void {
      const look = () => {
        for (const id of ids)
          if (!ended.has(id) && !['running', 'queued'].includes(store.state.runs.get(id)?.state ?? '')) ended.set(id, results(id))
        if (ended.size < new Set(ids).size) return
        off()
        clearTimeout(deadline)
        say()
        over(true)
      }
      const off = store.subscribe(look)
      const deadline = setTimeout(() => over(false), STOP_ENDS_MS)
      look()
    },
  }
}

/**
 * Stops picture `id`'s run, or takes it out of the queue, from its stop button: its run buttons then say so in their
 * place for a moment (`stopped`), from when the run has ended, which takes a moment after the kernel is told; each
 * picture's for itself, as the person may stop several in a row. What came all the same, a toast says with its cost.
 */
export function stopRun(store: Store, id: string): void {
  const run = store.state.runs.get(id)
  const stop = { said: run?.state === 'queued' ? '已取消' : '已停止' }
  const came = cameSince(store, [id])
  store.set({ stopped: new Map(store.state.stopped).set(id, stop) })
  const clear = () => {
    if (store.state.stopped.get(id) !== stop) return
    const stopped = new Map(store.state.stopped)
    stopped.delete(id)
    store.set({ stopped })
  }
  api.cancel(id).then(
    () => came.tell((inTime) => (inTime ? void setTimeout(clear, STOPPED_MS) : clear())),
    (error: unknown) => {
      clear()
      failed(error)
    },
  )
}

/** Restarts the engine that does not answer the stop of a run, which ends that. */
export const restartEngine = (): void => void api.restartEngine().catch(failed)

/**
 * Makes fix `index` of those picture `id`'s failed run lists, such as a smaller size, and runs it again, at what the
 * button pressed `said` that costs.
 */
export async function applyFix(store: Store, id: string, index: number, said?: SaidCost): Promise<void> {
  if (!(await ready(store, [id]))) return
  const costs = said && { ...(said.price && { price: said.price }), steps: said.steps }
  await (costs ? api.applyFix(id, index, costs) : api.applyFix(id, index)).catch(failed)
}

/** Does what a button orders unless a press of it is still under way, which `State.starting` says by `key`; `none` then. */
export async function once<T>(store: Store, key: string, none: T, order: () => Promise<T>): Promise<T> {
  if (store.state.starting.has(key)) return none
  const { current } = store.operation()
  store.set({ starting: new Map([...store.state.starting, [key, '生成中']]) })
  try {
    return await order()
  } finally {
    if (current()) store.set({ starting: new Map([...store.state.starting].filter(([other]) => other !== key)) })
  }
}

/** What `State.starting` calls the comparison, and the grid, ordered of picture `id`. */
export const comparisonOf = (id: string): string => `comparison:${id}`
export const gridOf = (id: string): string => `grid:${id}`

type Pasted = { nodes: { key: string; type: string; position: { x: number; y: number }; params: object }[]; edges: PastedLine[] }

/** A set of pictures the kernel was asked for, with the id of the asking; `had`, how many results its source had then. */
interface SetAsk extends Pasted {
  id: string
  /** What `once` calls the order. */
  of: string
  had: number
  /** Its cards, once the kernel told of them. */
  ids?: string[]
}

/** The sets whose cards, or whose start, the kernel was asked for without its answer coming, by what is in them. */
const unansweredSets = new WeakMap<Store, Map<string, SetAsk>>()

/** The set last ordered as `of` (`comparisonOf`, `gridOf`) whose answer was lost, if any. */
export const unansweredSet = (store: Store, of: string): { had: number } | undefined =>
  [...(unansweredSets.get(store)?.values() ?? [])].findLast((ask) => ask.of === of)

/**
 * What to ask the kernel for a set made of picture `id`: what it was asked before, where that answer was lost and its
 * cards, if known, are still there, so that no second set is made or paid for. It is kept until `forget`.
 */
function setAsk(store: Store, id: string, of: string, { nodes, edges }: Pasted) {
  const { documentId, doc } = store.state
  const asks = unansweredSets.get(store) ?? new Map<string, SetAsk>()
  unansweredSets.set(store, asks)
  // A set that was made after all takes the room beside its source, so the places differ.
  const key = JSON.stringify([documentId, id, nodes.map(({ position: _, ...node }) => node), edges])
  const had = readImage(doc.nodes[id])?.results.length ?? 0
  const kept = asks.get(key)
  const again = kept?.ids?.some((card) => !doc.nodes[card]) ? undefined : kept
  const ask: SetAsk = again ?? { id: randomId(), of, nodes, edges, had }
  asks.set(key, ask)
  const isBusy = ['queued', 'running'].includes(store.state.runs.get(id)?.state ?? '')
  return {
    ask,
    again: !!again,
    /** The source itself was started by the press before. */
    ran: !!again && (isBusy || had > again.had),
    forget: () => void asks.delete(key),
  }
}

/** Adds the cards of `ask`, and keeps their ids with it; null where the kernel refused, undefined where its answer was lost. */
async function addSet(store: Store, ask: SetAsk, forget: () => void): Promise<string[] | null | undefined> {
  const outcome = await send('canvas.paste', { nodes: ask.nodes, edges: ask.edges }, { store, id: ask.id })
  if (!outcome.ok) {
    if (outcome.rev < 0 || outcome.code === 'unsaved') return undefined
    forget()
    return null
  }
  ask.ids = (outcome.result as { ids: string[] }).ids
  return ask.ids
}

/** Whether card `id` of a set asked for before was started then. */
const wasStarted = ({ runs, doc }: State, id: string | undefined): boolean =>
  id !== undefined && (runs.has(id) || !!readImage(doc.nodes[id])?.results.length)

/**
 * Starts picture `id` and, around it, one picture for each of `others` with the same name, inputs and recipe, fitted
 * to that model; the new pictures and their lines are one undo step, so undo never leaves one waiting without its
 * inputs. The budget weighs them all at once, before any is added: declined, none is. Returns all their ids, `id`
 * first, or none when the user declined past the budget or a run could not be started, or while a press before is under way.
 */
export const runWithModels = (store: Store, id: string, others: ModelPick[], said = saidNow(store, [id])): Promise<string[]> =>
  once(store, comparisonOf(id), [], () => orderComparison(store, id, others, said))

async function orderComparison(store: Store, id: string, others: ModelPick[], said: SaidCosts): Promise<string[]> {
  const isCut = watchConnection(store)
  // A picture just drafted, and the lines into it, may not have reached the page's copy yet.
  if (store.state.online) await store.caughtUp()
  if (isCut() || !(await ready(store, [id]))) return []
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return []
  const recipe = p.recipe
  // A new input may have arrived after the models were picked. Check every copy before the first paid run.
  const { backend, doc } = store.state
  const fittedCopies = others.map((pick) => fitChange(recipe, pick, backend))
  for (const next of [recipe, ...fittedCopies]) {
    const issue = pictureInputIssue(doc, id, next, backend)
    if (issue) {
      toast(`${backend.models.find((m) => m.id === next.model)?.name ?? next.model}：${issue}`)
      return []
    }
  }
  const source = nodeRect(node, p)
  // All are placed before any is added, so each keeps the next out of its place.
  const taken = allRects(store)
  const planned: { on: string; recipe: Recipe; price?: ShownPrice }[] = []
  const nodes = fittedCopies.map((fitted, i) => {
    const pick = others[i]!
    const price = said[id]?.copies?.find((c) => c.model === pick.model && c.tier === pick.tier)?.price
    planned.push({ on: id, recipe: runRecipe(doc, id, fitted), ...(price && { price }) })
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
  const edges = nodes.flatMap(({ key }) => sameInputs(store.state.doc, id, key))
  const { ask, again, ran, forget } = setAsk(store, id, comparisonOf(id), { nodes, edges })
  const isWaiting = planned.map((_, i) => !wasStarted(store.state, ask.ids?.[i]))
  const waiting = planned.filter((_, i) => isWaiting[i])
  const heard = { lost: false }
  const lost = () => void (heard.lost = true)
  const first = ran && !waiting.length ? {} : await started(store, ran ? [] : [id], { planned: waiting, said: ran ? {} : said, lost })
  if (!first) {
    if (!heard.lost && !again) forget()
    return []
  }
  const ids = await addSet(store, ask, forget)
  // Refused, the picture itself runs all the same; unheard of, the picks stay for the press that asks again.
  if (ids === null) return [id]
  if (!ids || isCut()) return []
  const starts = ids.filter((_, i) => isWaiting[i])
  const isStarted = !starts.length || (await startedPlanned(store, starts, waiting, first, lost))
  if (!heard.lost) forget()
  return isStarted ? [id, ...ids] : []
}

/** Starts pictures `ids`, those that were `planned` in that order, at the prices said then, with the grant the plan got. */
const startedPlanned = (
  store: Store,
  ids: string[],
  planned: readonly { price?: ShownPrice }[],
  { grant }: { grant?: string },
  lost?: () => void,
) =>
  started(store, ids, {
    ...(lost && { lost }),
    ...(grant && { grant }),
    said: Object.fromEntries(ids.map((id, i) => [id, { price: planned[i]?.price, steps: {} }])),
  })

/** The room between the cards of a sweep's cells, all each draws included (`pictureFootprint`), in world units. */
const SWEEP_GAP = 40

/**
 * Makes a sweep of picture `id`: a frame named `title` beside it, holding a picture for each cell at its row and
 * column, each with the source's inputs, added as one undo step. A `blocked` cell is added with the recipe its name
 * says but not started: its model cannot make it, the kernel refuses to run it as it stands, and its card says why
 * until its model or value is changed in place. Of the others, only those whose recipe `runs` here start, as the
 * canvas tells (`recipeStop`): the kernel would fail the rest, and each keeps its card's way to what it lacks instead.
 * The budget weighs those that start before any cell is added, so a sweep declined adds nothing. `prices` are what the
 * form said that each cell costs, in their order, none where it named no price. Returns the frame and its box, or null
 * when nothing was made, as when the words the cells were made of have changed while it waited (`ready`), or a press
 * before is under way.
 */
export const createSweep = (store: Store, id: string, ...grid: Grid): Promise<{ frame: string; box: Rect } | null> =>
  once(store, gridOf(id), null, () => orderSweep(store, id, ...grid))

type Grid = [cells: Cell[], title: string, runs: (recipe: Recipe) => boolean, prices?: readonly (ShownPrice | undefined)[]]

async function orderSweep(
  store: Store,
  id: string,
  cells: Cell[],
  title: string,
  runs: (recipe: Recipe) => boolean,
  prices: readonly (ShownPrice | undefined)[] = [],
): Promise<{ frame: string; box: Rect } | null> {
  const isCut = watchConnection(store)
  if (store.state.online) await store.caughtUp()
  const runsAs = () => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    return recipe && runRecipe(store.state.doc, id, recipe)
  }
  const says = () => runsAs()?.prompt
  const said = says()
  if (isCut() || !(await ready(store, [id], '生成', { copied: true }))) return null
  const { doc } = store.state
  const node = doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe || !cells.length) return null
  // A cell whose prompt the sweep left as the source's words keeps the source's own prompt, or its shot to follow, and
  // the text's line, joined as the source's are, so writing in the text or the shot changes it too; one whose prompt it
  // changed holds the words as its own.
  const text = promptSource(doc, id)
  const own = p.recipe
  const words = says()
  const negative = runsAs()?.negative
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
    // What its settings are to be without is added again as the cell runs.
    const kept = c.recipe.negative === negative ? { ...c.recipe, negative: own.negative } : c.recipe
    const recipe = keeps(c) ? { ...kept, prompt: own.prompt } : kept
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
    return { id: `cell-${i}`, type: IMAGE, position, params, cell: c, price: prices[i] }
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
  const pictures = placed.map(({ id: key, type, position, params }) => ({
    key,
    type,
    position: { x: position.x + shift.x, y: position.y + shift.y },
    params,
  }))
  const edges = placed.flatMap(({ id: key, cell }) => sameInputs(doc, id, key).filter((e) => e.port !== PROMPT || keeps(cell)))
  const nodes = [{ key: 'frame', type: FRAME, position: at, params: around.params }, ...pictures]
  const { ask, again, forget } = setAsk(store, id, gridOf(id), { nodes, edges })
  const starting = going.map((goes, i) => goes && !wasStarted(store.state, ask.ids?.[i + 1]))
  const planned = placed.filter((_, i) => starting[i]).map(({ cell, price }) => ({ on: id, recipe: cell.recipe, ...(price && { price }) }))
  const granted = planned.length ? await started(store, [], { planned }) : {}
  if (!granted) {
    // Of a set not asked for before nothing can be under way.
    if (!again) forget()
    return null
  }
  const [frame, ...ids] = (await addSet(store, ask, forget)) ?? []
  if (!frame) return null
  const box = { ...ask.nodes[0]!.position, w, h }
  const starts = ids.filter((_, i) => starting[i])
  if (starts.length && isCut()) return { frame, box }
  const heard = { lost: false }
  if (starts.length) await startedPlanned(store, starts, planned, granted, () => void (heard.lost = true))
  if (!heard.lost) forget()
  return { frame, box }
}
