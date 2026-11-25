/**
 * The page's copy of the session. The kernel owns the document; this mirror only applies the changes the kernel
 * broadcasts, so the page never shows an edit the kernel did not make.
 */
import type { Broadcast, ProjectDocument } from '@picreation/core'
import { useSyncExternalStore } from 'react'
import type {
  AppInfo,
  BackendInfo,
  ComponentInfo,
  History,
  Plugins,
  Preferences,
  RunState,
  Session,
  Settings,
  Update,
} from '@picreation/kernel/shared/api'
import type { DownloadsState, ModelsState } from '@picreation/kernel/shared/models'
import type { UpdateState } from '../shared/shell'
import { api, onConnection, start } from './bridge'
import type { Section } from './chrome/SettingsCard'
import { shell } from './shell'
import { toast } from './toast'

export interface State {
  project: { name: string; dir: string }
  doc: ProjectDocument
  rev: number
  history: History
  backend: BackendInfo
  runs: ReadonlyMap<string, RunState>
  settings: Settings
  preferences: Preferences
  app: AppInfo
  updates: UpdateState
  plugins: Plugins
  /** The runtimes the app provides to plugins (uv, Python, CUDA libraries). */
  components: ComponentInfo[]
  /** The app's model library: every model file and folder it downloaded or was pointed at. */
  models: ModelsState
  downloads: DownloadsState
  /** Warnings and errors in the log the user has not seen. */
  unseenLogs: number
  /** False while the connection to the kernel is lost and the page tries again. */
  online: boolean
  /** The canvas shows only liked pictures in full; the rest step back. A view setting, not saved. */
  onlyLiked: boolean
  /** Settings to open from elsewhere on the page, unfolded at a plugin's settings; null once open. */
  settingsAt: { section: Section; plugin?: string } | null
}

const runMap = (runs: RunState[]): ReadonlyMap<string, RunState> => new Map(runs.map((r) => [r.node, r]))

/** The document after one broadcast: each changed record takes its new value or goes. */
function applyBroadcast(doc: ProjectDocument, broadcast: Broadcast): ProjectDocument {
  const tables = { nodes: { ...doc.nodes }, edges: { ...doc.edges } } as { nodes: Record<string, unknown>; edges: Record<string, unknown> }
  for (const change of broadcast.changes) {
    if (change.after) tables[change.table][change.id] = change.after
    else delete tables[change.table][change.id]
  }
  return tables as unknown as ProjectDocument
}

const fromSession = (session: Session) => ({ ...session, doc: session.document, runs: runMap(session.runs) })

/** The newest revision the page's own commands brought the document to, since the session was last taken. */
let sent = 0

/** Notes that a command of the page brought the document to `rev`. */
export function noteSent(rev: number): void {
  sent = Math.max(sent, rev)
}

export class Store {
  #state: State
  readonly #listeners = new Set<() => void>()
  /** Updates that arrive while the session is asked for again, applied once it is in. */
  #held: Update[] | null = null

  constructor(session: Session, updates: UpdateState) {
    this.#state = { ...fromSession(session), updates, online: true, onlyLiked: false, settingsAt: null }
  }

  get state(): State {
    return this.#state
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  set(patch: Partial<State>): void {
    this.#state = { ...this.#state, ...patch }
    for (const listener of this.#listeners) listener()
  }

  update(update: Update): void {
    if (this.#held) {
      this.#held.push(update)
      return
    }
    const { broadcast, history } = update
    if (broadcast.rev <= this.#state.rev) return
    this.set({ doc: applyBroadcast(this.#state.doc, broadcast), rev: broadcast.rev, history })
  }

  /**
   * Resolves once this copy shows every change the page's own commands made: the kernel answers a command and
   * broadcasts its change separately, so the answer can come first.
   */
  caughtUp(): Promise<void> {
    return new Promise((resolve) => {
      const look = () => {
        if (this.#state.rev < sent) return
        stop()
        resolve()
      }
      const stop = this.subscribe(look)
      look()
    })
  }

  /** Takes the whole session again, after the page may have missed changes; changes made meanwhile still count. */
  async reload(): Promise<void> {
    this.#held = []
    // The kernel may have restarted, its revisions counting from 0 again; the session taken now has whatever the page's
    // commands made before, and commands from here on count anew.
    sent = 0
    try {
      this.set(fromSession(await api.session()))
    } finally {
      const held = this.#held
      this.#held = null
      for (const update of held) this.update(update)
    }
  }
}

/**
 * Connects to the kernel: listens first and asks for the session second, so no change made in between is lost; changes
 * the session already contains are skipped by revision. When the connection comes back after a loss, the session is
 * taken again; when another project opens, the page loads anew.
 */
export async function connect(): Promise<Store> {
  const early: Update[] = []
  let earlyRuns: RunState[] | null = null
  let store: Store | null = null
  api.on('update', (update) => (store ? store.update(update) : early.push(update)))
  api.on('runs', (runs) => (store ? store.set({ runs: runMap(runs) }) : (earlyRuns = runs)))
  api.on('error', toast)
  api.on('project', () => location.reload())
  let earlyUpdates: UpdateState | null = null
  shell?.onUpdates((updates) => (store ? store.set({ updates }) : (earlyUpdates = updates)))
  let earlyBackend: State['backend'] | null = null
  api.on('backend', (backend) => (store ? store.set({ backend }) : (earlyBackend = backend)))
  let earlyPlugins: State['plugins'] | null = null
  api.on('plugins', (plugins) => (store ? store.set({ plugins }) : (earlyPlugins = plugins)))
  let earlyComponents: State['components'] | null = null
  api.on('components', (components) => (store ? store.set({ components }) : (earlyComponents = components)))
  let earlyModels: ModelsState | null = null
  api.on('models', (models) => (store ? store.set({ models }) : (earlyModels = models)))
  let earlyDownloads: DownloadsState | null = null
  api.on('downloads', (downloads) => (store ? store.set({ downloads }) : (earlyDownloads = downloads)))
  let earlyUnseen: number | null = null
  api.on('log', ({ unseen }) => (store ? store.set({ unseenLogs: unseen }) : (earlyUnseen = unseen)))
  onConnection((online) => {
    store?.set({ online })
    if (online) void store?.reload().catch((error: unknown) => console.error('[session] could not reload:', error))
  })
  await start()
  const [session, updates] = await Promise.all([api.session(), shell ? shell.updates() : ({ state: 'unsupported' } as const)])
  if (session.notice) toast(session.notice, 8000)
  const ready = new Store(session, updates)
  for (const update of early) ready.update(update)
  if (earlyRuns) ready.set({ runs: runMap(earlyRuns) })
  if (earlyBackend) ready.set({ backend: earlyBackend })
  if (earlyUpdates) ready.set({ updates: earlyUpdates })
  if (earlyPlugins) ready.set({ plugins: earlyPlugins })
  if (earlyComponents) ready.set({ components: earlyComponents })
  if (earlyUnseen !== null) ready.set({ unseenLogs: earlyUnseen })
  if (earlyModels) ready.set({ models: earlyModels })
  if (earlyDownloads) ready.set({ downloads: earlyDownloads })
  // Files come and go in other tools' folders while the app is in the background; coming back is when to look.
  window.addEventListener(
    'focus',
    () => void api.rescanModels().catch((error: unknown) => console.error('[models] could not rescan:', error)),
  )
  store = ready
  return ready
}

export function useStore<T>(store: Store, select: (state: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.state))
}
