/** Sending commands to the kernel and saying what went wrong, plus the graph edits that are one command each. */
import type { Actor, Outcome, Undone } from '@picreation/core'
import {
  cardRects,
  connectBlocker,
  isVideo,
  nameFromPrompt,
  OUT,
  PROMPT,
  promptOf,
  readImage,
  replacedLine,
  type ImageParams,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import { activeEpisode, filmPlace, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { MEDIA_ID } from '@picreation/kernel/shared/mediaId'
import { NEW_TEXT_MODE, type TextMode } from '@picreation/kernel/shared/text'
import type { Settings } from '@picreation/kernel/shared/api'
import { withPreferences, type PreferencesPatch } from '@picreation/kernel/shared/prefs'
import { PAGE_LINE } from '@picreation/kernel/shared/calls/logs'
import { KernelError } from '@picreation/kernel/shared/rpc'
import type { Presence } from '@picreation/kernel/shared/auth'
import type { Declined, Unsaved, UndoOutcome } from '@picreation/kernel/shared/calls/document'
import type { Step, StepResult, Tool } from '@picreation/kernel/shared/steps'
import { cellName } from '@picreation/kernel/shared/sweep'
import { tidyGrowing, tidyMoves, type Move, type TidyTarget } from '@picreation/kernel/shared/tidy'
import { api } from '../bridge'
import type { Rect } from '../canvas/camera'
import { assetsOf, namedHere, placed, settledIn, withoutSources, type Copied } from '../canvas/clipboard'
import { gridNames, howMany } from '../labels'
import { jump, placeAt } from '../places/places'
import { stepFieldsOf } from '../registry'
import { holds, noteSaving, noteSending, type State, type Store } from '../store'
import { dismiss, toast } from '../toast'
import { saveAll } from '../unsaved'
import { ASK_TO_EDIT } from '../ui/labels'

/**
 * The kernel's refusals of what a write leaves that are worded for the user, by their opening: a node's params, named
 * by its type (`invalidParams`), and a picture's steps' settings (`invalidSettings`).
 */
const WORDED = /^[^：]*(参数|设置)无效：/

/** Why 撤销 on a notice took nothing back: the step it names is no longer the one undo would take back. */
const STEP_BY_STEP = '之后又改过项目，请用工具栏的「撤销」逐步撤销'

/** A failure in words for the user, of `travel` where it differs; the core's own messages are for developers and stay in the log. */
export function explain(outcome: Extract<Outcome | Declined, { ok: false }>, travel: '撤销' | '重做' = '撤销'): string {
  if (outcome.code === 'invalid_args' && WORDED.test(outcome.message)) return outcome.message
  // A command of the app that refuses says why in the user's words, such as of a version that is gone by now.
  if (outcome.code === 'failed' && /\p{Script=Han}/u.test(outcome.message)) return outcome.message
  if (outcome.code === 'stale') return '项目刚被改过，请再试一次'
  if (outcome.code === 'other_step') return STEP_BY_STEP
  if (outcome.code === 'conflict') return `无法${travel}「${outcome.label}」：之后有人改过同一处`
  if (outcome.code === 'denied') return `没有权限：${outcome.message}`
  // The call itself failed, which `send` has put into words.
  if (outcome.rev < 0) return outcome.message
  console.warn('[command]', outcome.code, outcome.message)
  return '操作未生效，请重试'
}

/** Why a call to the kernel or the shell failed, without Electron's "Error invoking remote method" wrapping. */
export function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/**
 * The system's errors a call can end in, by their code, in words for the user. The code is what Node and the system
 * put first in the message ("ENOENT: no such file or directory, copyfile …"), which tells the user nothing.
 */
const SYSTEM_ERRORS: Record<string, string> = {
  ENOENT: '找不到要用的文件或文件夹，它可能已被移走或删除',
  EACCES: '没有读写这个文件或文件夹的权限',
  EPERM: '没有读写这个文件或文件夹的权限',
  EROFS: '这个位置只能读，不能写入',
  ENOSPC: '磁盘空间不足',
  EEXIST: '同名的文件或文件夹已经存在',
  ENOTEMPTY: '文件夹不是空的',
  EBUSY: '文件正被其他程序占用',
  EISDIR: '需要文件，不是文件夹',
  ENOTDIR: '需要文件夹，不是文件',
  EMFILE: '同时打开的文件太多，请稍后再试',
  ECONNREFUSED: '无法连接，对方服务可能未运行',
  ECONNRESET: '连接已断开',
  ETIMEDOUT: '连接超时',
  ENOTFOUND: '找不到这个地址，请检查网络',
  EAI_AGAIN: '找不到这个地址，请检查网络',
}

/** The system error whose code `text` names, in words for the user; undefined for any other text. */
export const systemError = (text: string): string | undefined => SYSTEM_ERRORS[/\b(E[A-Z_]{3,})\b/.exec(text)?.[1] ?? '']

/**
 * `reason` in words for the user: the kernel's and the plugins' words as they are, and in their place a system error in
 * words or, for an error with no Chinese in it, such as the browser's 「Failed to fetch」, that it did not go through.
 */
export function reasonInWords(error: unknown): string {
  const text = reason(error)
  return systemError(text) ?? (/\p{Script=Han}/u.test(text) ? text : '操作未完成，请重试')
}

/** The page's store, once there is one (`logFrom`): what its person may do, and where a failure's toast leads. */
let pageStore: Store | undefined

/** The newest toast saying the projects folder is gone, which the next takes the place of: both lead to one setting. */
let folderToast: number | undefined

/** Why no other project opened: the person went back to what is not saved here, which needs no message. */
export class Stays extends Error {}

/**
 * Says in a toast why a call to the kernel or the shell failed (`reasonInWords`), an error's own words it leaves out
 * behind 「详情」 and in 日志, under the page's lines as a warning: the toast has told the person, so the log keeps the
 * words without counting them as a new error. Where the projects folder is gone, the toast leads to the setting that
 * chooses another.
 */
export function failed(error: unknown): void {
  if (error instanceof Stays) return
  console.error(error)
  const text = reason(error)
  const store = pageStore
  if (store && error instanceof KernelError && error.code === 'folder-gone') {
    if (folderToast !== undefined) dismiss(folderToast)
    folderToast = toast(text, OFFER_MS, {
      label: '更改文件夹',
      run: () => jump(store, { ...placeAt('general'), setting: 'projects' }),
    })
    return
  }
  tell(worded(error, 'toast'))
}

/** Why something came to nothing, in words for the person, and in those it came in where they say less (`detail`). */
export interface Refusal {
  said: string
  detail?: string
}

/** Says in a toast why something came to nothing, for what has no place of its own on the page to say it. */
export function tell({ said, detail }: Refusal): void {
  if (detail === undefined) toast(said)
  else toast(said, 8000, undefined, detail)
}

/** Why a call failed, told at `where` on the page: its own words, where the person's leave them out, go in 日志 too. */
function worded(error: unknown, where: string): Refusal {
  const text = reason(error)
  const said = reasonInWords(error)
  if (said === text) return { said }
  logPage(where, text, 'warn')
  return { said, detail: text }
}

/** `text` cut to `most` characters, the cut marked with an ellipsis, so a long error still shows how it starts. */
const clip = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 1)}…` : text)

/** Has `logPage` ask `store` whether this page may write the log, and `failed` open on it what a failure leads to. */
export function logFrom(store: Store): void {
  pageStore = store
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

/**
 * Changes some preferences: on the page at once, and in the kernel, which keeps them for the next launch and is sent
 * only these, as another page may have changed others.
 */
export function savePreferences(store: Store, patch: PreferencesPatch): void {
  store.set({ preferences: withPreferences(store.state.preferences, patch) })
  void noteSaving(store, { preferences: patch }, api.savePreferences(patch)).catch(failed)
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
  void noteSaving(store, { settings: patch }, api.saveSettings(patch)).catch(failed)
}

/** Runs a plugin's command by its global id; what it changes in the document arrives as every change does. */
export function runPluginCommand(id: string): void {
  void api.runPluginCommand(id).catch(failed)
}

/**
 * Runs a command as the person, or as plugin `plugin` for its page components, and says what went wrong. A person who
 * said no when asked first chose so, and a write sent with `baseRev` that is stale is its sender's to tell. One with an
 * `id` is sent once more when no answer comes: the project does it once all the same, and answers for it. The writes of
 * one `visit`, an id made when the caret goes into a field, undo as one step. What went wrong is a toast's to say, or
 * `refused`'s, for a card that shows it itself.
 */
export async function send(
  command: string,
  args: unknown,
  plugin?: string,
  baseRev?: number,
  documentId?: string,
  id?: string,
  visit?: string,
  refused?: (why: Refusal) => void,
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
  const outcome = await noteSending(
    execute()
      .catch((error: unknown) => {
        if (id === undefined || error instanceof KernelError) throw error
        return execute()
      })
      .catch((error: unknown) => {
        if (refused) {
          console.error(error)
          refused(worded(error, 'canvas'))
        } else failed(error)
        return { ok: false, code: 'failed', message: reasonInWords(error), rev: -1 } as const
      }),
  )
  if (!outcome.ok && outcome.rev >= 0 && outcome.code !== 'declined' && !(outcome.code === 'stale' && baseRev !== undefined))
    (refused ?? tell)({ said: outcome.code === 'unsaved' ? outcome.message : explain(outcome) })
  return outcome
}

/**
 * Sends a command that replaces a list someone else may be changing too, such as a picture's edit steps or its lines,
 * based on the revision the page's copy is at, so it never overwrites what the page has not seen. When someone else
 * changed it since, the page shows their change and says so, and the command is dropped. When only the page's own
 * commands still on their way, or a run storing its results, wrote it since, it is sent again once the page has caught
 * up: the person knows their own changes, and a run never writes these lists.
 */
async function sendSeen(store: Store, command: string, args: unknown, visit?: string): Promise<void> {
  for (;;) {
    const baseRev = store.state.rev
    const outcome = await send(command, args, undefined, baseRev, undefined, undefined, visit)
    if (outcome.ok || outcome.code !== 'stale') return
    // A revision past the kernel's is of another document, such as one open before a restart: nothing to wait for.
    if (outcome.rev <= baseRev) {
      toast(explain(outcome))
      return
    }
    await store.reached(outcome.rev)
    if (outcome.by !== undefined) {
      toast(`${writerName(store.state.clients, outcome.by)} 刚改过这里，已更新`)
      return
    }
  }
}

/** Who wrote as `actor`, by the name the people at pages know them by; an agent is Agent, anyone not at a page 别人. */
function writerName(clients: readonly Presence[], actor: Actor): string {
  if (actor.startsWith('agent:')) return 'Agent'
  const person =
    actor === 'user'
      ? clients.find((c) => c.kind === 'owner')
      : actor.startsWith('user:')
        ? clients.find((c) => c.principalId === actor.slice('user:'.length))
        : undefined
  return person?.name ?? '别人'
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
export const joinText = (id: string, mode: TextMode) => send('node.setParams', { id, params: { textMode: mode } })

/** Likes (or unlikes) the current result of each of these pictures, as one undo step. */
export async function like(store: Store, ids: string[], liked: boolean): Promise<void> {
  const items = ids.flatMap((id) => {
    const p = readImage(store.state.doc.nodes[id])
    return p?.results[p.current] ? [{ id, index: p.current }] : []
  })
  if (items.length) await send('image.like', { items, liked })
}

/** Likes (or unlikes) result `index` of picture `id`, whether the picture shows it or not. */
export const likeResult = (id: string, index: number, liked: boolean) => send('image.like', { items: [{ id, index }], liked })

/** How long a notice with 撤销 stays: long enough to read what was done and reach back. */
export const UNDO_MS = 8000
/**
 * Takes away the notice of the newest removal of results or cards: only its 撤销 is left, as an older one's would take
 * back a newer one.
 */
let removalNotice: (() => void) | undefined

/**
 * Shows `said` with 撤销, which takes back the step the person's command made at revision `rev` (`undoStep`). The notice
 * goes once another step is the person's newest, as a later change of theirs or an undo from the toolbar makes one: its
 * 撤销 would no longer take back what it says.
 */
function undoNotice(store: Store, said: string, rev: number): void {
  removalNotice?.()
  const gone = () => {
    off()
    dismiss(id)
  }
  const id = toast(said, UNDO_MS, {
    label: '撤销',
    run: () => {
      gone()
      void undoStep(store, rev)
    },
  })
  // Until the page has the step, the history it has is of before it. The toasts do not say when the notice times out,
  // so this watches on till the next step or notice; each notice ends the one before, so one is watched at a time.
  const off = store.subscribe(() => {
    if (store.state.rev >= rev && store.state.history.undoRev !== rev) gone()
  })
  removalNotice = gone
}

/** How many times 撤销 on a notice tries while steps keep landing between its look and its undo, before it says so. */
const UNDO_TRIES = 3

/**
 * Takes back the step the person's command made at revision `rev` while it is still the one their undo takes back
 * (`History.undoRev`), looking once the page has that revision, as the notice comes with the command's answer, which
 * may be before the page has the step. Based on the revision the page has, so a step that lands meanwhile, which the
 * page has not seen, is never taken back in its stead: the kernel refuses the undo as stale then, and the page looks
 * again once it has what landed, up to `UNDO_TRIES` times. The kernel also refuses it when another step would be taken
 * back (`other_step`), as an older one is once this one has nothing left to take back.
 */
async function undoStep(store: Store, rev: number): Promise<void> {
  // The project may have been made view-only for the person since, which the kernel would refuse the undo for.
  if (!holds(store.state, 'edit')) return void toast(ASK_TO_EDIT)
  if (store.state.rev < rev) await store.reached(rev)
  for (let tries = 1; ; tries++) {
    if (store.state.history.undoRev !== rev) return void toast(STEP_BY_STEP)
    const baseRev = store.state.rev
    const outcome = await noteSending(api.undo(baseRev, { step: rev }).catch(failed))
    if (outcome?.ok !== false || outcome.code !== 'stale' || outcome.rev <= baseRev || tries === UNDO_TRIES)
      return void undone(store, outcome)
    await store.reached(outcome.rev)
  }
}
/**
 * The results each page has on their way out, by picture and file, until its copy no longer shows them: a removal
 * before then leaves them out, as a second click on a ×, or a second Delete, which the kernel would refuse as a result
 * no longer there.
 */
const removing = new WeakMap<Store, Set<string>>()

/**
 * Removes the results of picture `id` made as files `assets` as one undo step, and says with 撤销 what `said` makes of
 * the files it sent, which leave out those already on their way out, as 撤销 brings back only the ones sent. 撤销 takes
 * the step back while it is still the person's newest (`undoNotice`).
 */
async function removeResults(store: Store, id: string, assets: string[], said: (sent: string[]) => string): Promise<void> {
  const pending = removing.get(store) ?? new Set<string>()
  removing.set(store, pending)
  const key = (asset: string) => `${id} ${asset}`
  const sent = assets.filter((asset) => !pending.has(key(asset)))
  if (!sent.length) return
  for (const asset of sent) pending.add(key(asset))
  const gone = () => {
    for (const asset of sent) pending.delete(key(asset))
  }
  const outcome = await send('image.removeResults', { id, assets: sent })
  if (!outcome.ok) {
    gone()
    return
  }
  void store.caughtUp().then(gone)
  undoNotice(store, said(sent), outcome.rev)
}

/**
 * Deletes the cards `ids` as one undo step, and says so with 撤销, as a key or a menu leaves nothing in sight where
 * they were: 「已删除「name」」 for one card, 「已删除 N 张」 for more. 撤销 takes the step back while it is still the
 * person's newest (`undoNotice`).
 */
export async function removeCards(store: Store, ids: string[]): Promise<void> {
  const nodes = ids.flatMap((id) => store.state.doc.nodes[id] ?? [])
  if (!nodes.length) return
  const outcome = await remove(ids)
  if (!outcome.ok) return
  const name = nodes.length === 1 ? (nodes[0]!.params as { name?: unknown }).name : undefined
  undoNotice(store, typeof name === 'string' && name ? `已删除「${name}」` : `已删除 ${howMany(nodes)}`, outcome.rev)
}

/**
 * Whether result `index` of picture `p` can be removed on its own (删除这张): one of several. The last one goes with its
 * card (删除), so no card is left showing nothing.
 */
export const removable = (p: ImageParams, index: number): boolean => !!p.results[index] && p.results.length > 1

/**
 * Removes picture `id`'s result made as file `asset` (删除这张, or 这段 for a video), as one undo step with a notice
 * offering 撤销. By its file, not its place: a menu names the result it opened on, and its place can hold another by the
 * time it is picked; one the page's copy no longer has is gone already, and nothing is removed in its stead.
 */
export async function removeResult(store: Store, id: string, asset: string): Promise<void> {
  const r = readImage(store.state.doc.nodes[id])?.results.find((x) => x.asset === asset)
  if (r) await removeResults(store, id, [r.asset], () => `已删除这${r.kind === 'video' ? '段' : '张'}结果`)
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
  const unliked = p.results.flatMap((r) => (r.liked ? [] : [r.asset]))
  await removeResults(store, id, unliked, (sent) => `已删除 ${sent.length} ${isVideo(p) ? '段' : '张'}未喜欢的结果`)
}

/**
 * Replaces picture `id`'s edit steps: adding, changing, moving, turning off and removing one all come here. `visit` as
 * in `send`.
 */
export async function setSteps(store: Store, id: string, steps: Step[], visit?: string): Promise<void> {
  if (!readImage(store.state.doc.nodes[id])) return
  await sendSeen(store, 'image.setSteps', { id, steps }, visit)
}

/**
 * Puts what the tool in the hand of person `by` is set to into picture `id`, as their draft or, on, as the step it
 * becomes (`image.putStep`). `set` names the setting that changed, `visit` as in `send`.
 */
export const putStep = (id: string, args: Tool & { set?: string }, visit?: string) =>
  send('image.putStep', { id, ...args }, undefined, undefined, undefined, undefined, visit)

/** Changes `settings` of step `step` of picture `id`, of the settings' `version`, and keeps the rest; `visit` as in `send`. */
export const setStep = (id: string, step: string, version: number, settings: Step['settings'], visit?: string) =>
  send('image.setStep', { id, step, version, settings }, undefined, undefined, undefined, undefined, visit)

/** Chooses `result` of step `step` of picture `id`, and gives the step back what made it, as one undo step. */
export const chooseVariant = (id: string, step: string, { asset, made: { at } }: StepResult) =>
  send('image.chooseVariant', { id, step, asset, ...(at === undefined ? {} : { at }) })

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
  await send('edge.rewire', { id: edge, to: { node: to, port: role }, ...(replace && { replace }) })
}

/**
 * The description each picture was last sent with, until the page's copy of the document shows it: the kernel answers
 * a command before it broadcasts the change, so for a moment the document still holds the older text.
 */
const sentPrompts = new Map<string, string>()

/** The prompt picture `id` has of its own as last written. */
const latestOwn = (id: string, recipe: Recipe): string => sentPrompts.get(id) ?? recipe.prompt

/**
 * What picture `id` says as last written, by its own prompt or its shot's words (`promptOf`). A change that rewrites it,
 * such as adding a LoRA's trigger words, starts from this, so it builds on typing sent a moment before rather than
 * undoing it.
 */
export function latestPrompt(store: Store, id: string): string {
  const { doc } = store.state
  const recipe = readImage(doc.nodes[id])?.recipe
  return recipe ? promptOf(doc, id, { ...recipe, prompt: latestOwn(id, recipe) }).text : ''
}

/**
 * The name of grid cell `p` once `patch` is in its recipe `current`; undefined for a picture that is none, or whose name
 * stays. It follows the cell's values, so a cell changed in place never names what it no longer is, until the user names it.
 */
function cellRenamed({ backend }: Pick<State, 'backend'>, p: ImageParams, current: Recipe, patch: Partial<Recipe>): string | undefined {
  if (!p.recipe || !p.gridAxes) return undefined
  const names = gridNames(backend)
  const now = cellName({ ...current, ...patch }, p.gridAxes, backend, names)
  return now !== null && p.name === cellName(p.recipe, p.gridAxes, backend, names) ? now : undefined
}

export async function setRecipe(store: Store, id: string, patch: Partial<Recipe>): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return
  const current: Recipe = { ...p.recipe, prompt: latestOwn(id, p.recipe) }
  if (Object.entries(patch).every(([k, v]) => JSON.stringify(current[k as keyof Recipe]) === JSON.stringify(v))) return
  // Only the fields that changed go to main, which merges them into its own copy of the recipe.
  const args: { id: string; recipe: Partial<Recipe>; name?: string } = { id, recipe: patch }
  // The name follows the description until the user names the picture.
  const follows = patch.prompt !== undefined && p.name === nameFromPrompt(p.recipe.prompt)
  const name = follows ? nameFromPrompt(patch.prompt!) : cellRenamed(store.state, p, current, patch)
  if (name !== undefined) args.name = name
  const { prompt } = patch
  if (prompt !== undefined) sentPrompts.set(id, prompt)
  await send('image.setRecipe', args)
  if (prompt !== undefined)
    void store.caughtUp().then(() => {
      if (sentPrompts.get(id) === prompt) sentPrompts.delete(id)
    })
}

/**
 * Sets each picture of `changes` to its recipe there, as one undo step: an edit of several selected at once. Only the
 * fields that differ go to main, and a picture none differ in is left out. A grid's cell is named after its values, as
 * `setRecipe` does.
 */
export async function setRecipes(store: Store, changes: { id: string; recipe: Recipe }[]): Promise<void> {
  const items = changes.flatMap(({ id, recipe }) => {
    const p = readImage(store.state.doc.nodes[id])
    const current = p?.recipe
    if (!current) return []
    const changed = Object.entries(recipe).filter(([k, v]) => JSON.stringify(current[k as keyof Recipe]) !== JSON.stringify(v))
    if (!changed.length) return []
    const name = cellRenamed(store.state, p, current, recipe)
    return [{ id, recipe: Object.fromEntries(changed), ...(name === undefined ? {} : { name }) }]
  })
  if (items.length) await send('image.setRecipes', { items })
}

/**
 * Pastes copied pictures centred on `at`, or the nearest place there clear of the cards on the canvas, inside world box
 * `view` when there is room there (`placed`), as one undoable step; pictures copied from another project bring their
 * files over first. Returns the new pictures' ids.
 */
export async function paste(store: Store, copied: Copied, at: { x: number; y: number }, view?: Rect): Promise<string[]> {
  const missing = await api.adoptAssets(assetsOf(copied)).catch((error: unknown) => {
    failed(error)
    return null
  })
  if (missing === null) return []
  const pictures = missing.filter((id) => MEDIA_ID.test(id)).length
  if (pictures) toast(`有 ${pictures} 张图在原来的项目里找不到了，粘贴过来会是空的`)
  const { doc, backend, contributions } = store.state
  const there = settledIn(placed(withoutSources(copied, missing), at, cardRects(doc), view), doc)
  const nodes = namedHere(there, backend, stepFieldsOf(contributions.entries))
  const outcome = await send('canvas.paste', { nodes, edges: copied.edges })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids ?? []) : []
}

export const setCurrent = (id: string, index: number) => send('image.setCurrent', { id, index })
export const rename = (id: string, name: string) => send('node.setParams', { id, params: { name } })
export const move = (moves: { id: string; position: { x: number; y: number } }[]) => send('node.move', { moves })
export const remove = (ids: string[]) => send('node.delete', { ids })
/** Puts the cards of `ids` on top of the others or under them, keeping their order among themselves. */
export const reorder = (ids: string[], to: 'front' | 'back') => send('node.reorder', { ids, to })
/** Adds a node of `type` with its top left at `position`; the new node's id, or null when it was refused. */
export const createNode = async (type: string, position: { x: number; y: number }) =>
  createdId(await send('node.create', { type, position }))

/**
 * Has the canvas bring nodes `ids`, added or moved where the window may not show them, into sight, once this copy of
 * the document holds them where they are to be drawn: the canvas looks for what it is asked to show among what it draws.
 */
export async function bringIntoSight(store: Store, ids: readonly string[]): Promise<void> {
  await store.caughtUp()
  store.set({ bringIntoSight: { ids, clear: null } })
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
  if (!moves) refuseTidy(store, target)
  else if (!moves.length) toast('已经整齐')
  else if ((await move(moves)).ok) await showTidied(store, target, moves)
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
  if ((await send('canvas.arrange', grown)).ok) await showTidied(store, target, grown.moves)
}

/** Brings what a tidy of `target` laid out into sight, the cards it left where they were too. */
async function showTidied(store: Store, target: TidyTarget, moves: readonly Move[]): Promise<void> {
  const tidied = target === 'canvas' ? Object.keys(store.state.doc.nodes) : 'ids' in target ? target.ids : [target.frame]
  await bringIntoSight(store, [...new Set([...tidied, ...moves.map((m) => m.id)])])
}

/**
 * While a workspace of the film shows an episode and a cut that an undo or a redo, which brought the document to `rev`,
 * left as they were, opens the first it changed, as the person must see what changed.
 */
async function showChanged(store: Store, { nodes }: Undone, rev: number): Promise<void> {
  const { home, workspace, documentId, doc: before } = store.state
  if (home || workspace === 'canvas' || !(await store.received(documentId, rev))) return
  const { doc, opened } = store.state
  const film = openFilm(readFilm(doc.nodes).film, opened)
  const changed = nodes.flatMap((id) => {
    const place = filmPlace(id)
    const episode = film.episodes.find((e) => e.id === place?.episode)
    if (!place || !episode) return []
    // A comment or an export is of a cut too, which its record names.
    const cut = place.type === 'cut' ? place.item : (doc.nodes[id] ?? before.nodes[id])?.params['cutId']
    return { episode: episode.id, cut: episode.cuts.find((c) => c.id === cut)?.id }
  })
  const [first] = changed
  const { id, activeCut } = activeEpisode(film)
  if (!first || changed.some(({ episode, cut }) => episode === id && (cut ?? activeCut) === activeCut)) return
  store.set({ opened: { episode: first.episode, cuts: { ...opened.cuts, ...(first.cut ? { [first.episode]: first.cut } : {}) } } })
}

/**
 * Shows what an undo changed, and tells what it left alone: the later edits it kept, or why it did not happen.
 * Saying no to the kernel's question first is the person's own choice, so that needs no word. Resolves with whether it
 * undid a step.
 */
async function undone(store: Store, outcome: UndoOutcome | void): Promise<boolean> {
  if (!outcome) return false
  if (outcome.ok) {
    const result = outcome.result as Undone
    if (result.kept > 0) toast(`已撤销「${result.label}」，之后改过的 ${result.kept} 处保留`)
    await showChanged(store, result, outcome.rev)
  } else if (outcome.code !== 'nothing_to_undo' && outcome.code !== 'declined') toast(explain(outcome))
  return outcome.ok
}

/**
 * Saves what is still being typed, which is the newest step, before the person goes past it or elsewhere (`then`).
 * Whether all of it is saved: with something left, it says so, and that they did not go.
 */
export async function allSaved(then: '撤销' | '重做' | '切换' | '导出' | '清理'): Promise<boolean> {
  const [left] = await saveAll()
  if (left) toast(`${left}，未${then}`)
  return !left
}

/** Undoes the newest step. */
export async function undo(store: Store): Promise<void> {
  if (!(await allSaved('撤销'))) return
  await undone(store, await noteSending(api.undo().catch(failed)))
}

/** Undoes the agent's turn `turn` wherever it is in history, leaving later steps; resolves with whether it did. */
export async function undoTurn(store: Store, turn: string): Promise<boolean> {
  if (!(await allSaved('撤销'))) return false
  return undone(store, await noteSending(api.undoTurn(turn).catch(failed)))
}

export async function redo(store: Store): Promise<void> {
  if (!(await allSaved('重做'))) return
  const outcome = await noteSending(api.redo().catch(failed))
  if (outcome?.ok) await showChanged(store, outcome.result as Undone, outcome.rev)
  else if (outcome && outcome.code !== 'nothing_to_redo') toast(explain(outcome, '重做'))
}
