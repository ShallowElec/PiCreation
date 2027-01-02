/** One observable page. The kernel supplies the session; the film writer overlays edits not yet saved on its document. */
import type { HistoryNews, Session, Update } from '@picreation/kernel/shared/api'
import type { DiskInfo, JoinInfo } from '@picreation/kernel/shared/gateway'
import { PAUSED } from '@picreation/kernel/shared/rpc'
import type { Cost, Json } from '@picreation/plugin-api'
import { useSyncExternalStore } from 'react'
import type { UpdateState } from '../shared/shell'
import { savedReadings } from './ask/readings'
import { restoreBackground } from './background'
import { api, client, onConnection, standStill, start, type SignedOutFor } from './bridge'
import { followGateway } from './gateway'
import { shouldStartOnHome } from './home/home'
import { openPlace } from './places/places'
import { loadPage } from './reload'
import { shell } from './shell'
import { DocumentCommands, withSaving, type Saving } from './state/pending'
import { bindStorage, browserStorage, keepPage, lastPage, personOf, projectKey } from './state/persistence'
import { fromSession, holds, keepSlices, projectUpdate, type SessionState } from './state/session'
import { followStarter, personalWorkspace, workspaceState, type ToRemove, type WorkspaceState } from './state/workspace'
import { keep as keepToast, toast } from './toast'
import { giveUp, leaveField, leaving, saveToOpen } from './unsaved'

export {
  drafterOf,
  dropStart,
  keepBoardPicks,
  keepFolds,
  keepInspector,
  keepOpened,
  keepPage,
  keepPanels,
  keepShot,
  keepShotEnglish,
  keepStart,
  keepUnsent,
  lastPage,
  personOf,
  projectKey,
  startWritten,
} from './state/persistence'
export { holds, lostJob, lostStep, orderedBy, ordersAgain, quietSample, writerName, wroteLast } from './state/session'
export {
  chooseShot,
  NO_FOCUS,
  PAGES,
  shotAmong,
  type AwaitedStart,
  type Focus,
  type Panels,
  type PictureAsked,
  type SentPrompt,
  type StartDraft,
  type ToRemove,
  type Workspace,
} from './state/workspace'

/** The shell and gateway have their own streams, independent of the project's session snapshots. */
interface ConnectionState {
  updates: UpdateState
  /** False while the connection to the kernel is lost and the page tries again, and once it is paused. */
  online: boolean
  /** True once a server said the project's kernel has stopped, or the page stands still (`standStill`): it must be opened again. */
  paused: boolean
  /** Why, once the kernel or server no longer signs the page's device in: only signing in again lets it back. */
  signedOut: SignedOutFor | null
  /** The devices asking to join the person's account on a server, oldest first, until answered or given up. */
  joins: JoinInfo[]
  /** The server's disk, once its gateway told; null on a single-user kernel. */
  serverDisk: DiskInfo | null
}

export type State = SessionState & WorkspaceState & ConnectionState

/** Whether picture `id` is queued or being made: a run that failed stays listed after it ended. */
const underWay = (runs: SessionState['runs'], id: string): boolean => (runs.get(id)?.state ?? 'failed') !== 'failed'

export class Store {
  #state: State
  #commands = new DocumentCommands()
  #visit = 0
  readonly #saving = new Set<Saving>()
  readonly #listeners = new Set<() => void>()
  /** A drop invalidates a pending snapshot even if the page was still offline from the previous drop. */
  #session = 0
  /** Keep changes until the snapshot identifies the document. A lost stream leaves only the wait for a fresh one. */
  #held: { updates: (Update | HistoryNews)[]; slices: Partial<SessionState> } | 'waiting' | null = null
  readonly #leaving = new Set<() => void>()
  /** How often the page lost its connection: others may have changed anything since, which it hears of only once back. */
  cuts = 0
  /**
   * The revision of the newest change this copy was told of that is no one else's: the person's, or the app's own, as it
   * names a model anew or stores what a run made that no one else started.
   */
  ownRev: number | null = null

  constructor(session: Session, updates: UpdateState) {
    this.#state = {
      ...fromSession(session),
      ...workspaceState(),
      updates,
      clients: [],
      online: true,
      paused: false,
      signedOut: null,
      joins: [],
      serverDisk: null,
      closed: null,
      agent: null,
    }
  }

  /**
   * A command belongs to one opening of a document by one person. Its result may still be valid after a change of
   * page, but only the original visit may move the camera, change the selection or open another page.
   */
  operation() {
    const commands = this.#commands
    const visit = this.#visit
    const current = () => commands === this.#commands
    return {
      store: this,
      documentId: this.#state.documentId,
      baseRev: this.#state.rev,
      doc: this.#state.doc,
      current,
      here: () => current() && visit === this.#visit,
    }
  }

  noteSending<T extends { rev: number } | void>(answer: Promise<T>): Promise<T> {
    return this.#commands.track(answer)
  }

  /** Unlike waiting for a fresh session or a broadcast, these changes have no answer from the project yet. */
  get hasPendingCommands(): boolean {
    return this.#commands.pending
  }

  /** Roll back only this person's outstanding change, not changes they made after it or someone else's settings. */
  async noteSaving(change: Saving, answer: Promise<unknown>): Promise<void> {
    this.#saving.add(change)
    try {
      await answer
    } catch (error) {
      if (!this.#saving.delete(change)) return
      this.set({ told: this.#state.told })
      throw error
    }
    this.#saving.delete(change)
  }

  get state(): State {
    return this.#state
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Calls `leave` before the page goes to someone else signed in here: what only a part of the page holds yet it puts
   * into the state, which is kept for the person it is of.
   */
  beforeHandover(leave: () => void): () => void {
    this.#leaving.add(leave)
    return () => this.#leaving.delete(leave)
  }

  set(patch: Partial<State>): void {
    if (patch.online === false) {
      this.#session += 1
      if (this.#held) this.#held = 'waiting'
      if (this.#state.online) this.cuts += 1
    }
    const handover = patch.principal && personOf({ principal: patch.principal }) !== personOf(this.#state)
    const otherProject =
      patch.project &&
      (!this.#state.project || projectKey('shotEnglish', { project: patch.project }) !== projectKey('shotEnglish', this.#state))
    const pending = this.#state.translating
    if (patch.workspace !== undefined || patch.home !== undefined || patch.opened || patch.place) this.#visit++
    const replaced =
      handover ||
      otherProject ||
      (patch.documentId !== undefined && patch.documentId !== this.#state.documentId) ||
      (patch.paused && !this.#state.paused) ||
      patch.signedOut ||
      patch.closed
    if (replaced) {
      this.#commands.replace()
      this.#commands = new DocumentCommands()
      this.ownRev = null
    }
    this.#state = { ...this.#state, ...patch }
    // Keep the stop even if the picture is off screen and the queue history is later cleared.
    if ((patch.downloads || patch.awaitingStart) && this.#state.awaitingStart?.plan && this.#state.downloads)
      this.#state.awaitingStart = followStarter(this.#state.awaitingStart, this.#state.downloads.downloads)
    // A restarted kernel may never acknowledge the old prompt. Its edits cannot follow the person into the new document.
    const resetAgent = replaced || ((patch.principal || patch.agent) && !holds(this.#state, 'edit'))
    // The old orders' finally blocks must not release a new order for the same shot after a restart.
    if (replaced && this.#state.starting.size) this.#state.starting = new Map()
    // Pausing or restarting the kernel keeps the same storage key. Writing an empty cache would erase this person's work.
    if (handover || otherProject || patch.signedOut === 'removed' || patch.signedOut === 'alone' || patch.signedOut === 'deleted') {
      this.#state.settingEnglish = new Map()
      this.#state.shotEnglish = {}
    }
    if (resetAgent) {
      if (pending.size) {
        this.#state.translating = new Map()
        for (const job of new Set(pending.values())) job.finish()
      }
      this.#state.agent = patch.agent && holds(this.#state, 'edit') ? patch.agent : null
      this.#state.agentSending = null
      this.#state.openAgent = false
      this.#state.agentLine = false
      this.#state.agentAside = null
      this.#state.followPrompt = null
      this.#state.agentEdit = null
    }
    if (patch.told) Object.assign(this.#state, withSaving(patch.told, this.#saving))
    if (patch.place?.place === 'canvas') this.#state.settingsQuery = ''
    for (const listener of this.#listeners) listener()
  }

  /** Each kept channel replaces its whole slice, so only its last push can be newer than the session. */
  pushed(patch: Partial<SessionState>): void {
    if (this.#state.paused || this.#state.signedOut || this.#held === 'waiting') return
    if (this.#held) {
      Object.assign(this.#held.slices, patch)
      return
    }
    const { runs: before, ordered } = this.#state
    const { runs } = patch
    if (!runs || !ordered.length) return this.set(patch)
    // A refusal can be the first and last news of a run. Absence alone says nothing until it was in the queue.
    const isOver = (id: string) => {
      const run = runs.get(id)
      return run ? run.state === 'failed' : underWay(before, id)
    }
    this.set(ordered.some(isOver) ? { ...patch, ordered: ordered.filter((id) => !isOver(id)) } : patch)
  }

  update(update: Update | HistoryNews): void {
    // Paused, the page hears of another project if of any.
    if (this.#state.paused || this.#state.signedOut || this.#held === 'waiting') return
    if (this.#held) {
      this.#held.updates.push(update)
      return
    }
    if (!('broadcast' in update)) {
      if (update.rev === this.#state.rev) this.set({ history: update.history })
      return
    }
    const next = projectUpdate(this.#state, update)
    if (!next) return
    if (next.own) this.ownRev = update.broadcast.rev
    this.set(next.patch)
  }

  /**
   * Asks the kernel what the agent does, which the session leaves out. A state pushed on the channel meanwhile is newer
   * and stays. A token that may not edit hears nothing of the agent.
   */
  async takeAgent(): Promise<void> {
    if (!this.#state.principal.scopes.includes('edit')) return
    const session = this.#session
    const { current } = this.operation()
    const before = this.#state.agent
    const agent = await api.agentState()
    if (current() && session === this.#session && this.#state.agent === before) this.set({ agent })
  }

  /** This copy lacks a change the page's own commands made, or may: the session asked for again is not in yet. */
  get #behind(): boolean {
    return this.#held !== null || this.#commands.behind(this.#state.rev)
  }

  /**
   * Resolves once this copy shows every change the page's own commands made: the kernel answers a command and
   * broadcasts its change separately, so the answer can come first.
   */
  caughtUp(): Promise<void> {
    return this.until(() => !this.#behind)
  }

  /**
   * Resolves once the page's own commands sent so far are answered and this copy shows what they changed; null when it
   * already does. A command refused or failed counts as answered, and leaves the document as it is.
   */
  settled(): Promise<void> | null {
    const answered = this.#commands.answered()
    if (answered) return answered.then(() => this.caughtUp())
    return this.#behind ? this.caughtUp() : null
  }

  /** Stop waiting if a disconnect loses the broadcast or a new document takes over its revision numbers. */
  async received(documentId: string, rev: number): Promise<boolean> {
    if (this.#state.documentId !== documentId) return false
    const commands = this.#commands
    await this.until(() => this.#state.rev >= rev || !this.#state.online || commands !== this.#commands)
    return commands === this.#commands && this.#state.rev >= rev
  }

  /** Resolves once `done` holds, which is looked at as anything here changes. */
  until(done: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const look = () => {
        if (!done()) return
        stop()
        resolve()
      }
      const stop = this.subscribe(look)
      look()
    })
  }

  /**
   * Takes the whole session again, after the page may have missed changes; changes made meanwhile still count. With
   * another project open by now, the page loads anew with that one instead.
   */
  async reload(): Promise<void> {
    const nth = ++this.#session
    this.#held = { updates: [], slices: {} }
    const session = await api.session().catch((error: unknown) => {
      if (nth === this.#session) this.#held = 'waiting'
      throw error
    })
    if (nth !== this.#session) return
    if (session.project.dir !== this.#state.project.dir) {
      this.#held = 'waiting'
      return loadNext('', this.#state.home, this)
    }
    const held = this.#held
    try {
      const changedPerson = personOf(session) !== personOf(this.#state)
      if (changedPerson) {
        for (const leave of this.#leaving) leave()
        this.#saving.clear()
      }
      this.ownRev = null
      this.set({
        ...fromSession(session),
        ...(changedPerson && { ...personalWorkspace(), agent: null, joins: [] }),
        ...held.slices,
      })
      // Whichever ended, or never began, went unheard.
      this.set({ ordered: this.#state.ordered.filter((id) => underWay(this.#state.runs, id)) })
      tellOnce(this, session)
      if (changedPerson)
        void restoreBackground(this).catch((error: unknown) => console.warn('[background] could not restore device background:', error))
      if (!held.slices.agent) void this.takeAgent().catch((error: unknown) => console.error('[agent] could not read its state:', error))
    } finally {
      if (nth === this.#session) {
        this.#held = null
        for (const update of held.updates) this.update(update)
        // What waits for this copy to catch up looks again.
        this.set({})
      }
    }
  }
}

/** Where a page keeps, over the reload, who opened the project it reloads into; per tab, as the reload is. */
const SWITCHED_BY = 'picreation.switchedBy'
/** Where it keeps with that whether the page it reloads into starts on the project page. */
const ON_HOME = 'picreation.onHome'
/** Where a page keeps, over the reload, what the next one is to remove (`State.toRemove`). */
const TO_REMOVE = 'picreation.toRemove'

/**
 * Tells what `session` says only once. That tasks of the project are lost stays until it is closed, with the way to the
 * platforms where one may still charge, as nothing else tells of them.
 */
function tellOnce(store: Store, { notice, lostTasks }: Session): void {
  if (notice) toast(notice, 8000)
  if (!lostTasks) return
  const said = `「${lostTasks.project}」的部分任务记录已损坏`
  const go = { label: '去引擎与平台', run: () => openPlace(store, 'engines') }
  keepToast(lostTasks.mayBill ? toast(`${said}，云端任务可能仍在计费`, 8000, go) : toast(said, 8000))
}

/** Has the page that loads next, with another project open, remove `project`. */
export function removeNext(project: ToRemove): void {
  try {
    sessionStorage.setItem(TO_REMOVE, JSON.stringify(project))
  } catch (error) {
    // The kernel already switched. A toast would disappear as soon as this page reloads.
    console.warn('[store] could not hand over the project removal:', error)
    window.alert(`浏览器未能保存移除请求，「${project.name}」仍保留在首页，请从首页重新移除。`)
  }
}

/** Only a confirmed reload may leave an import report or a removal for the next page. */
let opening: Promise<(() => void) | undefined> = Promise.resolve(undefined)

/**
 * Holds the reload on `project` until `call` settles: the kernel tells pages about the project it opened before it
 * answers the call that opened it, and the reload would cut that answer off. Its failure is the caller's to show.
 */
export function reloadAfter<T>(call: Promise<T>, prepare?: (answer: T) => void): void {
  opening = call.then(
    (answer) => prepare && (() => prepare(answer)),
    () => undefined,
  )
}

/**
 * Loads the page anew with the project the kernel has open now, which then says that `by` opened it, if anyone, and shows
 * its canvas, or the project page if `home`. Even a switch started here can leave edits made while the project opened.
 * They can no longer be saved to the old project.
 */
async function loadNext(by: string, home: boolean, store: Store | null, prepare?: () => void): Promise<void> {
  if (store) {
    leaveField()
    if (leaving().length) {
      standStill()
      if (!(await giveUp(leaving(), '打开'))) return
    }
  }
  prepare?.()
  // An empty mark still tells the next load it switched projects.
  try {
    sessionStorage.setItem(SWITCHED_BY, by)
    sessionStorage.setItem(ON_HOME, String(home))
  } catch (error) {
    // The kernel already switched. The old window must reload even without the navigation hint.
    console.warn('[store] could not keep the page across a project switch:', error)
  }
  loadPage()
}

/**
 * Connects to the kernel: listens first and asks for the session second, so no change made in between is lost; changes
 * the session already contains are skipped by revision. When the connection comes back after a loss, the session is
 * taken again before the page is online; when another project opens, or was opened meanwhile, the page loads anew.
 */
export async function connect(options: { imported?: boolean } = {}): Promise<Store> {
  const early: (Update | HistoryNews)[] = []
  /** What the kept channels pushed before the store existed, merged, to apply once it does. */
  let earlySlices: Partial<SessionState> = {}
  let store: Store | null = null
  for (const channel of ['update', 'history'] as const) api.on(channel, (news) => (store ? store.update(news) : early.push(news)))
  keepSlices((patch) => (store ? store.pushed(patch) : Object.assign(earlySlices, patch)))
  api.on('error', toast)
  // What the kernel runs of the plugins is set as it starts; the gateway starts it again once no one is at it.
  api.on('pluginsChanged', () =>
    toast('管理员更新了插件，重新进入后生效', 60_000, {
      label: '重新进入',
      run: () => void saveToOpen('重新进入').then((goes) => goes && loadPage()),
    }),
  )
  // Someone else's switch is told once the page has loaded, and leaves the project page showing: only a project opened
  // from there goes to its canvas.
  api.on('project', ({ by, client: from }) => {
    const own = from === client
    // The next broadcast and any new commands already belong to a different project, even on a clean page.
    if (store) standStill(own ? opening : undefined)
    void opening.then((prepare) => loadNext(own ? '' : by, !own && store?.state.home === true, store, own ? prepare : undefined))
    opening = Promise.resolve(undefined)
  })
  let earlyUpdates: UpdateState | null = null
  shell?.onUpdates((updates) => (store ? store.set({ updates }) : (earlyUpdates = updates)))
  let changes = 0
  let first: PromiseWithResolvers<[Session, UpdateState]> | null = Promise.withResolvers()
  const begin = async (nth: number) => {
    const snapshot = await Promise.all([api.session(), shell ? shell.updates() : ({ state: 'unsupported' } as const)])
    if (nth === changes) first?.resolve(snapshot)
  }
  onConnection(async (connection, why) => {
    const nth = ++changes
    const online = connection === 'online'
    if (!store) {
      // A stream can drop even before the first session arrives. Its updates may have another revision counter.
      if (online) return begin(nth)
      early.length = 0
      earlySlices = {}
      if (connection !== 'offline') first?.reject(new Error(connection === 'paused' ? PAUSED : '此设备已退出登录'))
      return
    }
    // Back only once the page has the project as it is by now: what waited to be saved would else go by the one before,
    // which a kernel started again refuses.
    if (online) await store.reload()
    if (nth === changes) store.set({ online, paused: connection === 'paused', signedOut: connection === 'signedOut' ? why : null })
  })
  void start()
    .then(() => (changes === 0 ? begin(0) : undefined))
    .catch((error: unknown) => {
      if (changes === 0) first?.reject(error)
    })
  const [session, updates] = await first.promise
  first = null
  const visit = browserStorage('sessionStorage')
  const device = browserStorage('localStorage')
  const switchedBy = visit?.getItem(SWITCHED_BY) ?? null
  if (switchedBy !== null) {
    visit?.removeItem(SWITCHED_BY)
    if (switchedBy) toast(`${switchedBy} 打开了另一个项目`)
  }
  const ready = new Store(session, updates)
  tellOnce(ready, session)
  if (visit) {
    const removal = visit.getItem(TO_REMOVE)
    visit.removeItem(TO_REMOVE)
    ready.set({ toRemove: JSON.parse(removal ?? 'null') as ToRemove | null, readings: savedReadings() })
  }
  if (!visit || !device) toast('浏览器限制了存储，刷新后部分草稿和页面设置可能丢失')
  bindStorage(ready, device, visit)
  void restoreBackground(ready).catch((error: unknown) => console.warn('[background] could not restore device background:', error))
  for (const update of early) ready.update(update)
  ready.set(earlySlices)
  if (earlyUpdates) ready.set({ updates: earlyUpdates })
  if (
    shouldStartOnHome(ready.state, {
      pathname: location.pathname ?? '',
      imported: options.imported === true,
      switched: switchedBy !== null && visit?.getItem(ON_HOME) !== 'true',
    })
  )
    ready.set({ home: true })
  // One just imported may be in the folder of an earlier project.
  else if (!options.imported) ready.set({ workspace: lastPage(ready.state) ?? 'canvas' })
  // Only now, as until here a page bound for the project page is on the canvas too.
  keepPage(ready)
  // Files come and go in other tools' folders while the app is in the background; coming back is when to look.
  // The library's folders are its machine's owner's to scan.
  if (holds(ready.state, 'admin'))
    window.addEventListener(
      'focus',
      () => void api.rescanModels().catch((error: unknown) => console.error('[models] could not rescan:', error)),
    )
  store = ready
  if (session.server) followGateway(ready)
  if (!earlySlices.agent) void ready.takeAgent().catch((error: unknown) => console.error('[agent] could not read its state:', error))
  return ready
}

/**
 * Listens to the events plugin `plugin` emits under `topic` (`context.events.emit`), and to no other plugin's; returns
 * a function that stops listening. Events are not kept: a listener hears those that arrive while it listens.
 */
export function onPluginEvent(plugin: string, topic: string, listener: (payload: Json) => void): () => void {
  return api.on('plugin', (event) => {
    if (event.plugin === plugin && event.topic === topic) listener(event.payload)
  })
}

export function useStore<T>(store: Store, select: (state: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.state))
}

/**
 * What the open project has spent, per currency, as the kernel's budget gate weighs it: what its ledger has, which
 * deleting or pasting a picture does not change.
 */
export function useProjectSpent(store: Store): Cost[] {
  return useStore(store, (s) => s.spent)
}
