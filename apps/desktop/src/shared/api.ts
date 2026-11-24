/** What the preload bridge offers the renderer, and the IPC channels behind it. */
import type { Broadcast, Invocation, Outcome, ProjectDocument } from '@picreation/core'
import type { Recipe } from './image'

interface ModelInfo {
  id: string
  name: string
  tiers: string[]
}

export interface BackendInfo {
  id: string
  name: string
  /** One sentence on what this backend can and cannot do, shown in the models panel. */
  note: string
  models: ModelInfo[]
  loras: { id: string; name: string }[]
  samplers: string[]
  schedulers: string[]
  vaes: { id: string; name: string }[]
}

export type RunState =
  | { node: string; state: 'queued' }
  | { node: string; state: 'running'; progress: number }
  | { node: string; state: 'failed'; message: string }

/** Defaults for a new picture. */
export type Settings = Pick<Recipe, 'model' | 'tier' | 'width' | 'height' | 'count'>

export interface History {
  undo?: string
  redo?: string
}

export interface Session {
  project: { name: string; dir: string }
  document: ProjectDocument
  rev: number
  history: History
  backend: BackendInfo
  runs: RunState[]
  settings: Settings
  /** Something to tell the user once, when the page loads. */
  notice?: string
}

/** A change to the document, with the labels of the steps undo and redo would take next. */
export interface Update {
  broadcast: Broadcast
  history: History
}

/** The renderer is always the person at the keyboard; main fills in the actor. */
export type Request = Omit<Invocation, 'actor' | 'turn'>

export interface Api {
  session(): Promise<Session>
  execute(request: Request): Promise<Outcome>
  undo(baseRev?: number): Promise<Outcome>
  redo(baseRev?: number): Promise<Outcome>
  onUpdate(listener: (update: Update) => void): () => void
  run(nodes: string[]): Promise<void>
  cancel(node: string): Promise<void>
  onRuns(listener: (runs: RunState[]) => void): () => void
  /** Problems main hit on its own, such as a failed save, in words for the user. */
  onError(listener: (message: string) => void): () => void
  /** Stores a picture's bytes in the project and returns its asset id. */
  importImage(bytes: Uint8Array): Promise<string>
  saveSettings(settings: Settings): Promise<void>
  newProject(): Promise<void>
  openProject(): Promise<void>
  renameProject(name: string): Promise<void>
  revealProject(): Promise<void>
}

export const channels = {
  session: 'session:get',
  execute: 'doc:execute',
  undo: 'doc:undo',
  redo: 'doc:redo',
  update: 'doc:update',
  run: 'runs:start',
  cancel: 'runs:cancel',
  runs: 'runs:update',
  error: 'project:error',
  importImage: 'assets:import',
  saveSettings: 'settings:save',
  newProject: 'project:new',
  openProject: 'project:open',
  renameProject: 'project:rename',
  revealProject: 'project:reveal',
} as const

/** Asset files are served to the page under this scheme, so the sandboxed page never sees a file path. */
export const ASSET_SCHEME = 'pic-asset'
export const assetUrl = (asset: string): string => `${ASSET_SCHEME}://asset/${asset}`
