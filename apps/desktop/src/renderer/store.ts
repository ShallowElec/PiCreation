/**
 * The page's copy of the session. Main owns the document; this mirror only applies the changes main broadcasts, so the
 * page never shows an edit main did not make.
 */
import type { Broadcast, ProjectDocument } from '@picreation/core'
import { useSyncExternalStore } from 'react'
import type { BackendInfo, History, RunState, Session, Settings, Update } from '../shared/api'
import { api } from './bridge'
import { toast } from './toast'

export interface State {
  project: { name: string; dir: string }
  doc: ProjectDocument
  rev: number
  history: History
  backend: BackendInfo
  runs: ReadonlyMap<string, RunState>
  settings: Settings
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

export class Store {
  #state: State
  readonly #listeners = new Set<() => void>()

  constructor(session: Session) {
    this.#state = { ...session, doc: session.document, runs: runMap(session.runs) }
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

  update({ broadcast, history }: Update): void {
    if (broadcast.rev <= this.#state.rev) return
    this.set({ doc: applyBroadcast(this.#state.doc, broadcast), rev: broadcast.rev, history })
  }
}

/**
 * Connects to main: listens first and asks for the session second, so no change made in between is lost; changes the
 * session already contains are skipped by revision.
 */
export async function connect(): Promise<Store> {
  const early: Update[] = []
  let earlyRuns: RunState[] | null = null
  let store: Store | null = null
  api.onUpdate((update) => (store ? store.update(update) : early.push(update)))
  api.onRuns((runs) => (store ? store.set({ runs: runMap(runs) }) : (earlyRuns = runs)))
  api.onError(toast)
  const session = await api.session()
  if (session.notice) toast(session.notice, 8000)
  const ready = new Store(session)
  for (const update of early) ready.update(update)
  if (earlyRuns) ready.set({ runs: runMap(earlyRuns) })
  store = ready
  return ready
}

export function useStore<T>(store: Store, select: (state: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.state))
}
