/** Sending commands to the kernel and saying what went wrong, plus the graph edits that are one command each. */
import { equal, type Outcome, type Undone } from '@picreation/core'
import {
  connectBlocker,
  isVideo,
  nameFromPrompt,
  OUT,
  PROMPT,
  readImage,
  replacedLine,
  type ImageParams,
  type ownCast,
  type Recipe,
  type Result,
  type Socket,
} from '@picreation/kernel/shared/image'
import { filmPlace } from '@picreation/kernel/shared/film'
import { MEDIA_ID, MESH_ID } from '@picreation/kernel/shared/mediaId'
import { onCanvas } from '@picreation/kernel/shared/nodeTypes'
import { NEW_TEXT_MODE, type TextMode } from '@picreation/kernel/shared/text'
import type { Settings } from '@picreation/kernel/shared/api'
import { withPreferences, type PreferencesPatch } from '@picreation/kernel/shared/prefs'
import { PAGE_LINE } from '@picreation/kernel/shared/calls/logs'
import { messageOf, type Worded } from '@picreation/kernel/shared/reason'
import { KernelError } from '@picreation/kernel/shared/rpc'
import type { Declined, EditedSince, TurnUndone, Unsaved, UndoOutcome } from '@picreation/kernel/shared/calls/document'
import { readFrame } from '@picreation/kernel/shared/frame'
import { withDrafts, type Step, type StepResult, type Tool } from '@picreation/kernel/shared/steps'
import { cellName } from '@picreation/kernel/shared/sweep'
import { tidyGrowing, tidyMoves, type Move, type TidyTarget } from '@picreation/kernel/shared/tidy'
import { wordsOf } from '../../shared/failure'
import { isAwaited } from '../activity/outcome'
import { api } from '../bridge'
import type { Rect } from '../canvas/camera'
import { assetsOf, namedHere, placed, settledIn, withoutSources, type Copied } from '../canvas/clipboard'
import { cardsSaved, changeCards, leftOfCards } from '../film/project'
import { gridNames, howMany, howManyNew } from '../labels'
import { goTo, keepsPage, leaveToUndo } from '../pages'
import { jump, placeAt } from '../places/places'
import { stepFieldsOf } from '../registry'
import { holds, writerName, type State, type Store } from '../store'
import { dismiss, toast } from '../toast'
import { inTime, leftFiles, lostSoFar, saveAll } from '../unsaved'
import { ASK_TO_EDIT } from '../ui/labels'
import { allRects } from './added'
import { changedAt } from './changedAt'
import { explain, isOutdated, NOT_REDONE, STEP_BY_STEP } from './refusal'
import { stepName } from './stepName'

/** Only error reporting and its links use the mounted page. Document edits always name their store. */
let pageStore: Store | undefined

/** The newest toast saying the projects folder is gone, which the next takes the place of: both lead to one setting. */
let folderToast: number | undefined

/** Why no other project opened: the person went back to what is not saved here, which needs no message. */
export class Stays extends Error {}

/**
 * Says in a toast why a call to the kernel or the shell failed (`wordsOf`), an error's own words it leaves out
 * behind 「详情」 and in 日志, under the page's lines as a warning: the toast has told the person, so the log keeps the
 * words without counting them as a new error. Where the projects folder is gone, the toast leads to the setting that
 * chooses another.
 */
export function failed(error: unknown): void {
  if (error instanceof Stays) return
  console.error(error)
  const store = pageStore
  if (store && error instanceof KernelError && error.code === 'folder-gone') {
    if (folderToast !== undefined) dismiss(folderToast)
    folderToast = toast(error.message, OFFER_MS, {
      label: '更改文件夹',
      run: () => jump(store, { ...placeAt('general'), setting: 'projects' }),
    })
    return
  }
  tell(worded(error, 'toast'))
}

/** Says in a toast why something came to nothing, for what has no place of its own on the page to say it. */
export function tell({ message, detail }: Worded): void {
  if (detail === undefined) toast(message)
  else toast(message, 8000, undefined, detail)
}

/** Why a call failed, told at `where` on the page: what 「详情」 opens goes in 日志 too. */
export function worded(error: unknown, where: string): Worded {
  const why = wordsOf(error)
  if (why.detail !== undefined) logPage(where, why.detail, 'warn')
  return why
}

/** `text` cut to `most` characters, the cut marked with an ellipsis, so a long error still shows how it starts. */
const clip = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text)

/** Bind logging permissions and failure links before mounting the page. */
export function bindPage(store: Store): void {
  pageStore = store
  told.clear()
}

/**
 * Puts a line of the page's own in 日志, under `page` (`logPageError`): where it comes from, such as a place of the canvas
 * that failed to draw, and its words, each cut to what the log takes. Only a page that may read the log may write it
 * (`admin`). Any other, or one with no store yet, sends nothing, as its line would be refused, and the console line the
 * caller wrote is all there is; a failure to log goes there too.
 */
export function logPage(where: string, message: string, level: 'warn' | 'error' = 'error'): void {
  if (!pageStore || !holds(pageStore.state, 'admin')) return
  void api
    .logPageError(clip(where, PAGE_LINE.where), clip(message, PAGE_LINE.message), level)
    .catch((e: unknown) => console.error('[log] could not log:', e))
}

/** How long a fault is not written again, in ms: one in what runs on each frame, or is drawn so often, would fill the log. */
const QUIET_MS = 60_000

/** When each fault was written last, by where it came from and was thrown, or by itself where it does not tell. */
const told = new Map<unknown, number>()

/** Puts `error`, a fault of the page's own code at `where`, in 日志 (`logPage`), once a minute at most. */
export function logFault(where: string, error: unknown): void {
  const stack = error instanceof Error ? error.stack : undefined
  // The stack may begin with the message, whose numbers may change each time; where it was thrown does not.
  const at = stack ? `${where}\n${stack.slice(Math.max(0, stack.indexOf('\n    at ')))}` : error
  const now = Date.now()
  for (const [fault, when] of told) if (now - when >= QUIET_MS) told.delete(fault)
  if (told.has(at)) return
  told.set(at, now)
  logPage(where, messageOf(error))
}

/**
 * Changes some preferences: on the page at once, and in the kernel, which keeps them for the next launch and is sent
 * only these, as another page may have changed others.
 */
export function savePreferences(store: Store, patch: PreferencesPatch): void {
  store.set({ preferences: withPreferences(store.state.preferences, patch) })
  void store.noteSaving({ preferences: patch }, api.savePreferences(patch)).catch(failed)
}

/** Has exports show 「AI 生成」 on what a model made, or not: one choice for every export, kept for the next time. */
export function setAiMark(store: Store, aiMark: boolean): void {
  // Who holds nothing of their own here, and may only see or edit another's project, keeps it while the page is open.
  if (holds(store.state, 'own')) savePreferences(store, { aiMark })
  else store.set({ preferences: { ...store.state.preferences, aiMark } })
}

/** Changes some of the defaults for new pictures, as `savePreferences` does the preferences. */
export function saveSettings(store: Store, patch: Partial<Settings>): void {
  store.set({ settings: { ...store.state.settings, ...patch } })
  void store.noteSaving({ settings: patch }, api.saveSettings(patch)).catch(failed)
}

/** Runs a plugin's command by its global id; what it changes in the document arrives as every change does. */
export async function runPluginCommand(id: string): Promise<void> {
  if (await allSaved('运行')) await api.runPluginCommand(id).catch(failed)
}

/**
 * Runs a command as the person, or as plugin `plugin` for its page components, and says what went wrong. A person who
 * said no when asked first chose so, and a write sent with `baseRev` that is stale is its sender's to tell. One with an
 * `id` is sent once more when no answer comes: the project does it once all the same, and answers for it. What went wrong
 * is a toast's to say, or `refused`'s, for a card that shows it itself.
 */
export async function send(
  command: string,
  args: unknown,
  {
    store,
    plugin,
    baseRev,
    documentId,
    id,
    refused,
    visit,
  }: {
    store: Store
    plugin?: string
    baseRev?: number
    documentId?: string
    id?: string
    refused?: (why: Worded) => void
    visit?: string
  },
): Promise<Outcome | Declined | Unsaved> {
  const request = {
    command,
    args,
    ...(baseRev !== undefined && { baseRev }),
    ...(documentId !== undefined && { documentId }),
    ...(id !== undefined && { id }),
    ...(visit !== undefined && { visit }),
  }
  const execute = () => (plugin ? api.pluginExecute(plugin, request) : api.execute(request))
  const retry = id === undefined ? undefined : store.operation()
  const answer = execute()
    .catch((error: unknown) => {
      if (!retry?.current() || error instanceof KernelError) throw error
      return execute()
    })
    .catch((error: unknown) => {
      if (refused) {
        console.error(error)
        refused(worded(error, 'canvas'))
      } else failed(error)
      return { ok: false, code: 'failed', message: wordsOf(error).message, rev: -1 } as const
    })
  const outcome = await store.noteSending(answer)
  if (!outcome.ok && outcome.rev >= 0 && outcome.code !== 'declined' && !(outcome.code === 'stale' && baseRev !== undefined))
    (refused ?? tell)(outcome.code === 'unsaved' ? outcome : { message: explain(outcome) })
  return outcome
}

/**
 * Sends a command that replaces a list someone else may be changing too, such as a picture's lines, based on the revision the page's copy is at, so it never overwrites what the page has not seen. When someone else
 * changed it since, the page shows their change and says so, and the command is dropped. When only the page's own
 * commands still on their way, or a run storing its results, wrote it since, it is sent again once the page has caught
 * up: the person knows their own changes, and a run never writes these lists.
 */
async function sendSeen(store: Store, command: string, args: unknown): Promise<void> {
  for (;;) {
    const operation = store.operation()
    const outcome = await send(command, args, operation)
    if (!operation.current() || outcome.ok || outcome.code !== 'stale') return
    // A revision past the kernel's is of another document, such as one open before a restart: nothing to wait for.
    if (outcome.rev <= operation.baseRev || !(await store.received(operation.documentId, outcome.rev))) {
      if (operation.current()) toast(explain(outcome))
      return
    }
    if (!operation.current()) return
    if (outcome.by !== undefined) {
      toast(`${writerName(store.state, outcome.by) ?? '别人'} 刚改过这里，已更新`)
      return
    }
  }
}

export const createdId = (outcome: Outcome | Declined | Unsaved): string | null => {
  if (!outcome.ok) return null
  const result = outcome.result as { id?: unknown }
  return typeof result.id === 'string' ? result.id : null
}

/**
 * Connects picture or text `from` to picture `to` at `role`, or says why it cannot. A socket that takes one line and has
 * one gets the new line in its place, in the same undo step. A text's words go after the picture's own prompt, and a
 * layout is taken for a picture whose depth is read first.
 */
export async function connect(store: Store, from: string, to: string, role: Socket): Promise<void> {
  const { doc, backend } = store.state
  const blocker = connectBlocker(doc, from, to, role, backend)
  if (blocker) {
    toast(blocker)
    return
  }
  const replace = replacedLine(doc, to, role)?.id
  if (role === PROMPT) await sendSeen(store, 'edge.connectText', { from, to, mode: NEW_TEXT_MODE, ...(replace && { replace }) })
  else if (role === 'control') await sendSeen(store, 'edge.connectLayout', { from, to, ...(replace && { replace }) })
  else await sendSeen(store, 'edge.connect', { from: { node: from, port: OUT }, to: { node: to, port: role }, ...(replace && { replace }) })
}

export const disconnect = (store: Store, edge: string) => sendSeen(store, 'edge.disconnect', { id: edge })

/** Has the words of the text feeding picture `id` go before, after or in place of its own prompt. */
export const joinText = (store: Store, id: string, mode: TextMode) => changeCards(store, [{ id, params: { textMode: mode } }])

/** Likes (or unlikes) the current result of each of these pictures, as one undo step. */
export async function like(store: Store, ids: string[], liked: boolean): Promise<void> {
  const items = ids.flatMap((id) => {
    const p = readImage(store.state.doc.nodes[id])
    return p?.results[p.current] ? [{ id, index: p.current }] : []
  })
  if (items.length) await send('image.like', { items, liked }, { store })
}

/** Likes (or unlikes) result `index` of picture `id`, whether the picture shows it or not. */
export const likeResult = (store: Store, id: string, index: number, liked: boolean) =>
  send('image.like', { items: [{ id, index }], liked }, { store })

/** How long a notice with 撤销 stays: long enough to read what was done and reach back. */
export const UNDO_MS = 8000
/**
 * Takes away the newest notice whose action is for one step (`stepNotice`): only that one is left, as an older one's
 * would take back a newer one.
 */
let stepNoticed: (() => void) | undefined

/** Which way 撤销 or 重做 on a notice takes its step. */
type Way = 'undo' | 'redo'

/** The revision by which the kernel knows the step that the person's undo or redo takes next. */
const nextRev = ({ state: { history } }: Store, way: Way) => (way === 'undo' ? history.undoRev : history.redoRev)

/**
 * Shows `said` with an action for the person's step that last wrote at revision `rev`: 撤销 takes it back, and with `way`
 * as `redo` 重做 does it again. The notice goes once another step is the next one that way, as a later change
 * of theirs or an undo from the toolbar makes one: its action would no longer take what it says. `isListed` is as for `undone`.
 */
function stepNotice(store: Store, said: string, rev: number, way: Way = 'undo', isListed = false): void {
  stepNoticed?.()
  // Until the page has the step, the history it has is of before it.
  const isNext = () => store.state.rev < rev || nextRev(store, way) === rev
  if (!isNext()) return void toast(said)
  const { current } = store.operation()
  const gone = () => {
    off()
    dismiss(id)
  }
  const label = way === 'undo' ? '撤销' : '重做'
  // What is still being typed may be on a card that the step deletes. Once saved it is the newest step, so that is refused.
  const take = async (agreed = false) => {
    if ((await allSaved(label)) && current()) await takeStep(store, way, rev, isListed, agreed)
  }
  const id = toast(said, UNDO_MS, {
    label,
    run: () => {
      gone()
      if (current()) void (isListed ? take() : leaveToUndo(store, way, take))
    },
  })
  // The toasts do not say when the notice times out, so this watches on till the next step or notice; each notice ends
  // the one before, so one is watched at a time.
  const off = store.subscribe(() => {
    if (!current() || !isNext()) gone()
  })
  stepNoticed = gone
}

/** How many times the action of a notice tries while steps keep landing between its look and its request, before it says so. */
const UNDO_TRIES = 3

/**
 * Takes back, or does again, the person's step that last wrote at revision `rev` while it is still the next one that way
 * (`nextRev`), looking once the page has that revision, as the notice comes with the command's answer, which
 * may be before the page has the step. Based on the revision the page has, so a step that lands meanwhile, which the
 * page has not seen, is never taken in its stead: the kernel refuses it as stale then, and the page looks
 * again once it has what landed, up to `UNDO_TRIES` times. The kernel also refuses it when another step would be taken
 * (`other_step`), as an older one is once this one has nothing left to take back. `isListed` is as for `undone`.
 */
async function takeStep(store: Store, way: Way, rev: number, isListed = false, agreed = false): Promise<void> {
  // The project may have been made view-only for the person since, which the kernel would refuse it for.
  if (!holds(store.state, 'edit')) return void toast(ASK_TO_EDIT)
  const operation = { ...store.operation(), agreed }
  if (store.state.rev < rev && !(await store.received(operation.documentId, rev))) return
  for (let tries = 1; operation.current(); tries++) {
    if (nextRev(store, way) !== rev) return void toast(way === 'undo' ? STEP_BY_STEP : NOT_REDONE)
    const baseRev = store.state.rev
    const outcome = await store.noteSending(api[way](baseRev, { step: rev }).catch(failed))
    if (!operation.current()) return
    if (outcome?.ok !== false || outcome.code !== 'stale' || outcome.rev <= baseRev || tries === UNDO_TRIES)
      return void (await (way === 'undo' ? undone(operation, outcome, undefined, isListed) : redone(operation, outcome)))
    if (!(await store.received(operation.documentId, outcome.rev))) return
  }
}

/**
 * Takes back the step the person's command made at revision `rev` while it is still the one their undo takes back, from
 * where that shows by itself, as in 活动.
 */
export const undoStep = (store: Store, rev: number): Promise<void> => takeStep(store, 'undo', rev, true)

/**
 * The results each page has on their way out, by picture, file and run, until its copy no longer shows them: a removal
 * before then leaves them out, as a second click on a ×, or a second Delete, which the kernel would refuse as a result
 * no longer there.
 */
const removing = new WeakMap<Store, Set<string>>()

/**
 * Removes the chosen results of picture `id` as one undo step, and says with 撤销 what `said` makes of
 * the results it sent, which leave out those already on their way out, as 撤销 brings back only the ones sent. 撤销 takes
 * the step back while it is still the person's newest (`stepNotice`).
 */
async function removeResults(store: Store, id: string, p: ImageParams, results: Result[], said: (sent: Result[]) => string): Promise<void> {
  const pending = removing.get(store) ?? new Set<string>()
  removing.set(store, pending)
  const key = (r: Result) => `${id} ${r.asset} ${r.made?.at ?? ''}`
  const sent = results.filter((r) => !pending.has(key(r)))
  if (!sent.length) return
  for (const r of sent) pending.add(key(r))
  const gone = () => {
    for (const r of sent) pending.delete(key(r))
  }
  const timed = p.results.some((r) => r.made?.at !== undefined)
  const assets = sent.map((r) => (timed ? { asset: r.asset, at: r.made?.at ?? null } : r.asset))
  const { current } = store.operation()
  const outcome = await send('image.removeResults', { id, assets }, { store })
  if (!current() || !outcome.ok) {
    gone()
    return
  }
  void store.caughtUp().then(gone)
  stepNotice(store, said(sent), outcome.rev)
}

/**
 * Deletes the cards `ids` as one undo step, and says so with 撤销, as a key or a menu leaves nothing in sight where
 * they were: 「已删除「name」」 for one card, 「已删除 N 张」 for more. 撤销 takes the step back while it is still the
 * person's newest (`stepNotice`). Those gone already are left out, for which all would be refused. The notice also says
 * which of them were `edited`: `unsure` where there may be more, `mine` where nobody but this person did that. `isListed`
 * is as for `undone`, of its 撤销.
 */
export async function removeCards(
  store: Store,
  ids: string[],
  edited?: { ids: string[]; unsure: boolean; mine: boolean },
  isListed = false,
): Promise<void> {
  const nodes = ids.flatMap((id) => store.state.doc.nodes[id] ?? [])
  if (!nodes.length) return
  const { current } = store.operation()
  const outcome = await remove(
    store,
    nodes.map(({ id }) => id),
  )
  if (!current() || !outcome.ok) return
  const changed = nodes.filter(({ id }) => edited?.ids.includes(id))
  const also =
    !changed.length && !edited?.unsure
      ? ''
      : nodes.length === 1
        ? `，含${edited?.mine ? '你' : ''}之后的修改`
        : `，含${edited?.mine ? '你' : '之后'}改过的${edited?.unsure ? '卡片' : ` ${howMany(changed)}`}`
  const name = nodes.length === 1 ? (nodes[0]!.params as { name?: unknown }).name : undefined
  stepNotice(
    store,
    `${typeof name === 'string' && name ? `已删除「${name}」` : `已删除 ${howMany(nodes)}`}${also}`,
    outcome.rev,
    'undo',
    isListed,
  )
}

/**
 * Whether result `index` of picture `p` can be removed on its own (删除这张): one of several. The last one goes with its
 * card (删除), so no card is left showing nothing.
 */
export const removable = (p: ImageParams, index: number): boolean => !!p.results[index] && p.results.length > 1

/**
 * Removes picture `id`'s result made as file `asset` (删除这张, or 这段 for a video), as one undo step with a notice
 * offering 撤销. By its file and run, not its place: a menu names the result it opened on, and its place can hold another by the
 * time it is picked; one the page's copy no longer has is gone already, and nothing is removed in its stead.
 */
export async function removeResult(store: Store, id: string, asset: string, at?: number): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  const r = p?.results.find((x) => x.asset === asset && x.made?.at === at)
  if (p && r) await removeResults(store, id, p, [r], () => `已删除这${r.kind === 'video' ? '段' : '张'}结果`)
}

/**
 * Why picture `p` cannot keep only its liked results (只保留喜欢的), or null when it can: some are liked and some not.
 * Worded for the menu entry it greys.
 */
export function keepLikedBlocker(p: ImageParams): string | null {
  const liked = p.results.filter((r) => r.liked).length
  if (liked === 0) return '先把要保留的结果标为喜欢'
  return liked === p.results.length ? '结果都已标为喜欢' : null
}

/** Removes picture `id`'s results not liked (只保留喜欢的), as one undo step with a notice offering 撤销. */
export async function keepLiked(store: Store, id: string): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  if (!p || keepLikedBlocker(p)) return
  const unliked = p.results.filter((r) => !r.liked)
  await removeResults(store, id, p, unliked, (sent) => `已删除 ${sent.length} ${isVideo(p) ? '段' : '张'}未喜欢的结果`)
}

/** Replaces picture `id`'s edit steps: adding, moving, turning on or off and removing one all come here. Drafts stay. */
export function setSteps(store: Store, id: string, steps: Step[]): void {
  const p = readImage(store.state.doc.nodes[id])
  if (p) changeCards(store, [{ id, params: { steps: withDrafts(steps, p.steps) } }])
}

/**
 * Makes what the tool in the person's hand is set to the step it becomes in picture `id`, as it is about to run, if that
 * is as the page saw it at `rev`: else what someone set or took back since would be written over. `why` it is no step. It
 * is one undo step with what was set of it in `visit`.
 */
export async function putStep(
  store: Store,
  id: string,
  tool: Tool,
  { rev, documentId }: Pick<State, 'rev' | 'documentId'>,
  visit?: string,
): Promise<{ rev: number; why?: Worded }> {
  let why: Worded | undefined
  const outcome = await send('image.putStep', { id, ...tool }, { store, baseRev: rev, documentId, refused: (said) => (why = said), visit })
  if (outcome.ok) return { rev: outcome.rev }
  return { rev: outcome.rev, why: why && !isOutdated(outcome, rev) ? why : { message: '参数刚有变化，未运行' } }
}

/** Chooses `result` of step `step` of picture `id`, and gives the step back what made it, as one undo step. */
export const chooseVariant = (store: Store, id: string, step: string, { asset, made: { at } }: StepResult) =>
  send('image.chooseVariant', { id, step, asset, ...(at === undefined ? {} : { at }) }, { store })

/**
 * Moves line `edge` to arrive at picture `to` in `role`; the picture it comes from stays. A line already in a socket that
 * takes one goes, as `connect` replaces it.
 */
export async function rewire(store: Store, edge: string, to: string, role: Socket): Promise<void> {
  const { doc, backend } = store.state
  const from = doc.edges[edge]?.from.node
  if (!from) return
  const blocker = connectBlocker(doc, from, to, role, backend, edge)
  if (blocker) {
    toast(blocker)
    return
  }
  const replace = replacedLine(doc, to, role, edge)?.id
  await send('edge.rewire', { id: edge, to: { node: to, port: role }, ...(replace && { replace }) }, { store })
}

/** The fields of `patch` that are not left out. */
const given = (patch: object) => Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))

/**
 * The name of picture `p` once its recipe is `recipe`. A grid cell's follows its values, so a cell changed in place never
 * names what it no longer is, until the user names it.
 */
function cellRenamed({ backend }: Pick<State, 'backend'>, p: ImageParams, recipe: Recipe): string {
  if (!p.recipe || !p.gridAxes) return p.name
  const names = gridNames(backend)
  const now = cellName(recipe, p.gridAxes, backend, names)
  return now !== null && p.name === cellName(p.recipe, p.gridAxes, backend, names) ? now : p.name
}

/**
 * Changes fields of picture `id`'s recipe. `was`, when given, holds what stood in those the person wrote in as they
 * began: what others wrote there since stays.
 */
export function setRecipe(store: Store, id: string, patch: Partial<Recipe>, was: Partial<Recipe> = {}): void {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  // The card can be gone by the time its field is left, which the person is then told, with their words.
  if (!p?.recipe) return void (node || changeCards(store, [{ id, params: { recipe: patch } }]))
  const before = { ...p.recipe, ...was }
  const recipe: Recipe = { ...before, ...given(patch) }
  if (equal(before, recipe)) return
  // The name follows the description until the user names the picture.
  const follows = patch.prompt !== undefined && p.name === nameFromPrompt(p.recipe.prompt)
  const name = follows ? nameFromPrompt(patch.prompt!) : cellRenamed(store.state, p, recipe)
  changeCards(store, [{ id, params: { recipe, name }, was: { recipe: before } }])
}

/**
 * Gives picture `id` back the fields `patch` of an older result's recipe and `cast`, what is its own of the settings that
 * result was made with (`ownCast`), in one undo step.
 */
export async function takeBack(store: Store, id: string, patch: Partial<Recipe>, cast: ReturnType<typeof ownCast>): Promise<void> {
  if (!cast) return setRecipe(store, id, patch)
  await cardsSaved(store, [id])
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return
  const name = patch.prompt !== undefined && p.name === nameFromPrompt(p.recipe.prompt) ? nameFromPrompt(patch.prompt) : p.name
  await send('image.setRecipe', { id, recipe: patch, name, cast }, { store })
}

/** Sets each picture of `changes` to its recipe there, as one undo step: an edit of several selected at once. */
export function setRecipes(store: Store, changes: { id: string; recipe: Recipe }[]): void {
  const cards = changes.flatMap(({ id, recipe: next }) => {
    const p = readImage(store.state.doc.nodes[id])
    if (!p?.recipe) return []
    const recipe = { ...p.recipe, ...given(next) }
    return [{ id, params: { recipe, name: cellRenamed(store.state, p, recipe) } }]
  })
  changeCards(store, cards)
}

/**
 * Pastes copied pictures centred on `at`, or the nearest place there clear of the cards on the canvas, inside world box
 * `view` when there is room there (`placed`), as one undoable step; pictures copied from another project bring their
 * files over first. Returns the new pictures' ids.
 */
export async function paste(store: Store, copied: Copied, at: { x: number; y: number }, view?: Rect): Promise<string[]> {
  const { current, documentId } = store.operation()
  const missing = await api.adoptAssets(assetsOf(copied)).catch((error: unknown) => {
    if (current()) failed(error)
    return null
  })
  if (missing === null || !current()) return []
  if (missing.some((id) => MESH_ID.test(id))) {
    toast('无法粘贴：缺少 3D 模型，请在原项目恢复模型文件或重新生成后再复制')
    return []
  }
  const pictures = missing.filter((id) => MEDIA_ID.test(id)).length
  if (pictures) toast(`原项目缺少 ${pictures} 份素材，引用它们的预览或创作工具可能无法使用`)
  const { doc, backend, contributions } = store.state
  const there = settledIn(placed(withoutSources(copied, missing), at, allRects(store), view), doc)
  const nodes = namedHere(there, backend, stepFieldsOf(contributions.entries))
  const outcome = await send('canvas.paste', { nodes, edges: copied.edges }, { store, documentId })
  return outcome.ok && current() ? ((outcome.result as { ids: string[] }).ids ?? []) : []
}

export const setCurrent = (store: Store, id: string, index: number) => send('image.setCurrent', { id, index }, { store })
export const rename = (store: Store, id: string, name: string) => changeCards(store, [{ id, params: { name } }])
export const move = (store: Store, moves: { id: string; position: { x: number; y: number } }[]) => send('node.move', { moves }, { store })
export const remove = (store: Store, ids: string[]) => send('node.delete', { ids }, { store })
/** Puts the cards of `ids` on top of the others or under them, keeping their order among themselves. */
export const reorder = (store: Store, ids: string[], to: 'front' | 'back') => send('node.reorder', { ids, to }, { store })
/** Adds a node of `type` with its top left at `position`; the new node's id, or null when it was refused. */
export const createNode = async (store: Store, type: string, position: { x: number; y: number }) =>
  createdId(await send('node.create', { type, position }, { store }))

/**
 * Has the canvas bring nodes `ids`, added or moved where the window may not show them, into sight, once this copy of
 * the document holds them where they are to be drawn: the canvas looks for what it is asked to show among what it draws.
 */
export async function bringIntoSight(store: Store, ids: readonly string[]): Promise<void> {
  const { here } = store.operation()
  await store.caughtUp()
  if (here()) store.set({ bringIntoSight: { ids } })
}

/** How long an offer shows, such as of a tidy that grows the frames: long enough to read it and take it, and closable. */
const OFFER_MS = 8000

/**
 * Tidies `target` (kernel shared/tidy.ts) as one undoable step, or says why it cannot, or that it already is. All it
 * tidied is then brought into sight, the cards it left where they were too: a tidy can spread them past the window's
 * edge, where the person would not see what it did, and the board is seen whole only with all of it.
 */
export async function tidy(store: Store, target: TidyTarget): Promise<void> {
  const moves = tidyMoves(store.state.doc, target)
  if (!moves) return refuseTidy(store, target)
  if (!moves.length) return void toast('已经整齐')
  const { here } = store.operation()
  if ((await move(store, moves)).ok && here()) await showTidied(store, target, moves)
}

/**
 * Says in one sentence why a tidy was not made, as it would take pictures out of a frame or put them in. Where the
 * frames grown to the right and down would hold their pictures tidied (`tidyGrowing`), it offers 整理并扩大画框.
 */
function refuseTidy(store: Store, target: TidyTarget): void {
  if (!tidyGrowing(store.state.doc, target)) toast('未整理：整理会把图片移进或移出画框')
  else toast('未整理：画框放不下整理后的图片', OFFER_MS, { label: '整理并扩大画框', run: () => void tidyGrowingFrames(store, target) })
}

/**
 * Tidies `target` and grows the frames to hold their pictures, as one step to undo (`canvas.arrange`), from the board
 * as it is when the offer is taken: one changed since so that a tidy fits, or no longer can, goes as a tidy does.
 */
async function tidyGrowingFrames(store: Store, target: TidyTarget): Promise<void> {
  const grown = tidyGrowing(store.state.doc, target)
  if (!grown) return tidy(store, target)
  const { here } = store.operation()
  if ((await send('canvas.arrange', grown, { store })).ok && here()) await showTidied(store, target, grown.moves)
}

/** Brings what a tidy of `target` laid out into sight, the cards it left where they were too. */
async function showTidied(store: Store, target: TidyTarget, moves: readonly Move[]): Promise<void> {
  const tidied = target === 'canvas' ? Object.keys(store.state.doc.nodes) : 'ids' in target ? target.ids : [target.frame]
  await bringIntoSight(store, [...new Set([...tidied, ...moves.map((m) => m.id)])])
}

/**
 * Goes to the page that shows what an undo or a redo changed, which brought the document to `rev`, with its episode and
 * cut open, unless the person sees some of it where they are. `tell` tells them then, left out where a toast has told of
 * it already. Who has moved on meanwhile, or is in a place such as 设置, is told and left there.
 */
async function showChanged(operation: Operation, nodes: readonly string[], rev: number, tell?: () => void): Promise<void> {
  const { store, here, documentId, doc: before, agreed } = operation
  const isCovered = () => store.state.home || store.state.place.place !== 'canvas'
  // The canvas draws every card and line, so nothing has to arrive first to tell that they show.
  if (!isCovered() && store.state.workspace === 'canvas' && !(nodes.length && nodes.every(filmPlace))) return
  if (!(await store.received(documentId, rev))) return
  const { state } = store
  const { spots, seen } = changedAt(state, before, nodes)
  if (seen && !isCovered()) return
  const { pages, episode, cut } = spots.find((s) => s.pages.includes(state.workspace)) ?? spots[0]!
  // It is done by now, too late to ask: what is at work on the page shown keeps that page, and the notice tells.
  if (here() && !isCovered() && (agreed || !keepsPage())) {
    const { cuts } = state.opened
    const opened = episode !== undefined && { opened: { episode, cuts: { ...cuts, ...(cut !== undefined && { [episode]: cut }) } } }
    const stays = pages.includes(state.workspace)
    const cards = Object.values(state.doc.nodes).filter(({ id, type }) => nodes.includes(id) && onCanvas(type))
    const sight = !stays && pages[0] === 'canvas' ? cards.map(({ id }) => id) : []
    if (opened || !stays) goTo(store, { workspace: stays ? state.workspace : pages[0], sight, ...opened }, { agreed: true })
  }
  tell?.()
}

/**
 * Shows what an undo changed, and tells what it left alone: the later edits it kept, or why it did not happen. `what` is
 * what was undone where that is not all of the step. An undo of 撤销 of an agent's task says that it brought that back.
 * Saying no to the kernel's question first is the person's own choice, so that needs no word. Resolves with whether it
 * undid a step. With `isListed` it was undone in a list that says so itself, such as 任务结果: the person goes on with that,
 * so the page stays and only what was kept is told.
 */
async function undone(operation: Operation, outcome: UndoOutcome | void, what?: string, isListed = false): Promise<boolean> {
  if (!outcome || !operation.current()) return false
  const { store } = operation
  if (outcome.ok) {
    const result = outcome.result as Undone & Partial<TurnUndone>
    const { state } = store
    // A frame is kept for the cards somebody added to it since, so it is not offered for deletion.
    const {
      frames,
      making = [],
      made = [],
    } = Object.groupBy(result.held ?? [], (id) => (readFrame(state.doc.nodes[id]) ? 'frames' : isAwaited(state, id) ? 'making' : 'made'))
    const pictures = made.flatMap((id) => state.doc.nodes[id] ?? [])
    const took = `已撤销${what ?? stepName(result.label)}`
    const kept = [
      ...(result.kept > 0 ? [`之后改过的 ${result.kept} 处保留`] : []),
      ...(making.length ? [`${making.length} 张卡片正在生成，已保留`] : []),
      ...(pictures.length ? [`保留了 ${howManyNew(pictures)}`] : []),
      ...(frames ? ['画框里还有卡片，已保留'] : []),
      ...(result.paid ? ['花费不退'] : []),
    ]
    if (result.restored) {
      // What was kept is there no more to be kept: the task is as its agent left it.
      store.set({ keptCards: new Map() })
      toast(`已恢复${stepName(result.label)}`)
    } else if (kept.length && !result.turn) {
      const said = [took, ...kept].join('，')
      const drop = () => void (operation.current() && removeCards(store, made, undefined, isListed))
      if (pictures.length) toast(said, UNDO_MS, { label: '删除', run: drop })
      else toast(said)
    }
    const tell = () => stepNotice(store, [took, ...kept].join('，'), result.rev, 'redo')
    // A whole turn of 小派's goes at one press, which the person may not have meant: it always says so, with the way back.
    if (result.turn) tell()
    if (!isListed) await showChanged(operation, result.nodes, outcome.rev, result.restored || kept.length || result.turn ? undefined : tell)
  } else if (outcome.code !== 'nothing_to_undo' && outcome.code !== 'declined') toast(explain(outcome))
  return outcome.ok
}

/** What does not happen while something is not saved. */
type Then = '撤销' | '重做' | '生成' | '运行' | '发送' | '导出' | '分享' | '清理' | '打开'

/**
 * Saves what is still being typed, which is the newest step, before `then` goes by what the project holds. Whether all of
 * it is saved: with some of it left, `then` is not to happen, which a toast says, as one does of what was let go of. Of
 * the files still to be stored, those of `cards` alone count where given.
 */
export async function allSaved(then: Then, cards?: readonly string[]): Promise<boolean> {
  const lost = lostSoFar()
  const [left] = await saveAll(false, cards)
  if (left) toast(`${left}，未${then}`)
  return !left && lostSoFar() === lost
}

/**
 * The same of cards `ids` and what feeds them alone, for what goes by those: whether the project has them as the page
 * shows them, with the files of `files` alone. Without `then` no toast says that it does not.
 */
export async function written(store: Store, ids: readonly string[], then?: Then, files = ids): Promise<boolean> {
  const lost = lostSoFar()
  const leftNow = (): Worded | undefined => {
    const message = leftOfCards(store, ids)
    return leftFiles(files)[0] ?? (message === undefined ? undefined : { message })
  }
  if (leftNow()) await saveAll(false, files)
  const left = leftNow()
  if (left && then) tell({ ...left, message: `${left.message}，未${then}` })
  return !left && lostSoFar() === lost
}

/**
 * Sends `what` once everything typed is saved, where it is. It counts as on its way (`noteSending`) from now on: a run
 * waiting for the same is not to go by what this is about to take back.
 */
const onceSaved = <T extends { rev: number }>(
  { store, current }: Operation,
  then: Then,
  what: () => Promise<T | void>,
): Promise<T | void> => store.noteSending(allSaved(then).then((isSaved) => (isSaved && current() ? what().catch(failed) : undefined)))

/**
 * The files and new texts the person asked for that are not on the canvas, or not off it again, each with where it is.
 * It `isLast` unless they took a step since, which only a file still being read lets by: the kernel does what it is asked
 * in turn.
 */
const coming = ({ arriving, added, history }: State) => [
  ...arriving.flatMap(({ name, begun, asked, notMade }) =>
    begun ? [{ name, begun, isLast: asked || begun.since === history.undoRev, notMade, said: notMade ? '未导入' : '正在导入' }] : [],
  ),
  ...added.flatMap(({ id, node, closing, begun, notMade }) => {
    if (!begun || id !== undefined) return []
    return [
      { name: closing ?? node?.params.name, begun, isLast: true, notMade, said: closing ? '正在移除' : notMade ? '未保存' : '正在新建' },
    ]
  }),
]

/**
 * Waits for the files or the new text the person asked for last while they are on their way, unless a step of theirs
 * since is the one to undo. Whether they have come; where not, a toast says that nothing was undone, as the step before
 * would be.
 */
async function landed(store: Store): Promise<boolean> {
  const [last] = coming(store.state)
    .filter(({ notMade }) => !notMade)
    .sort((a, b) => b.begun.order - a.begun.order)
  if (!last?.isLast) return true
  const left = () => coming(store.state).filter(({ begun }) => begun.order === last.begun.order)
  await inTime(store.until(() => left().every(({ notMade }) => notMade)))
  const [first] = left()
  if (first) toast(`${String(first.name)}：${first.said}，未撤销`)
  return !first
}

/** `agreed` when the person has said that the page may be left for what it changed. */
type Operation = ReturnType<Store['operation']> & { agreed?: boolean }

/** Undoes the newest step. */
export const undo = (store: Store): Promise<void> =>
  leaveToUndo(store, 'undo', async (agreed) => {
    const operation = { ...store.operation(), agreed }
    const outcome = await onceSaved<UndoOutcome>(operation, '撤销', async () =>
      (await landed(store)) && operation.current() ? api.undo() : undefined,
    )
    await undone(operation, outcome)
  })

/** What someone has changed since in what an undo would take back, as it was at revision `rev`. */
export type Since = Pick<EditedSince, 'edits' | 'rev'>

/**
 * Takes back what an agent's `task` did, or what it did to `cards` of it, wherever it is in history. It answers with what
 * someone has changed since in the same places, of which it then took back nothing, for the caller to ask about; an
 * answer comes back with the revision it was asked at, and is asked for again where that is no longer what there is. A card
 * whose later changes the person keeps is remembered (`State.keptCards`). `all` is for 全部撤销, though it leaves some out.
 */
export async function undoTask(
  store: Store,
  { all, ...what }: { task: string; cards?: string[]; edited?: { choice: 'keep' | 'replace'; rev: number }; all?: boolean },
): Promise<Since | undefined> {
  const { task, cards = [], edited } = what
  const [card] = cards
  const named = all || card === undefined ? undefined : store.state.doc.nodes[card]?.params.name
  const operation = store.operation()
  const outcome = await onceSaved(operation, '撤销', () => api.undoTask(what))
  if (!operation.current()) return undefined
  if (outcome && !outcome.ok && outcome.code === 'edited') return outcome
  // All there was to take back is what they chose to keep.
  const keptAll = edited?.choice === 'keep' && outcome && !outcome.ok && outcome.code === 'conflict' && !outcome.held
  if (edited?.choice === 'keep' && !all && (outcome?.ok || keptAll))
    store.set({ keptCards: new Map(store.state.keptCards).set(task, [...(store.state.keptCards.get(task) ?? []), ...cards]) })
  if (!keptAll) await undone(operation, outcome, typeof named === 'string' && named ? `对「${named}」的修改` : undefined, true)
  return undefined
}

/** Does again what the person took back last. */
export const redo = (store: Store): Promise<void> =>
  leaveToUndo(store, 'redo', async (agreed) => {
    const operation = { ...store.operation(), agreed }
    await redone(operation, await onceSaved(operation, '重做', () => api.redo()))
  })

/** Shows what a redo changed, or tells why it did not happen. */
async function redone(operation: Operation, outcome: UndoOutcome | void): Promise<void> {
  if (!outcome || !operation.current()) return
  if (outcome.ok) {
    const result = outcome.result as Undone
    await showChanged(operation, result.nodes, outcome.rev, () =>
      stepNotice(operation.store, `已重做${stepName(result.label)}`, result.rev),
    )
  } else if (outcome.code !== 'nothing_to_redo') toast(explain(outcome, '重做'))
}
