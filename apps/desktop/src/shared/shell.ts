/**
 * What the Electron shell adds to the page, as `window.picreationShell`: native dialogs, the file manager, the system
 * clipboard and dragging files out, its own versions and updates. A browser has no shell, and the page does without it. The shell always runs its own kernel
 * on the same machine, so the paths it picks are paths the kernel can open.
 */
import type { Preferences } from '@picreation/kernel/shared/api'

/** Where updating stands. A build run from source (development) does not update. */
export type UpdateState =
  | { state: 'unsupported' }
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'latest'; checkedAt: number }
  | { state: 'downloading'; version: string; percent: number }
  | { state: 'ready'; version: string }
  | { state: 'error'; message: string }

export type UpdatePreferences = Pick<Preferences, 'updateChannel' | 'autoUpdate'>

/** The model sites the shell opens, each in a window of its own whose login is kept apart from the others'. */
export const MODEL_SITES = [
  { id: 'huggingface', name: 'Hugging Face' },
  { id: 'civitai', name: 'Civitai' },
] as const
export type SiteId = (typeof MODEL_SITES)[number]['id']

export interface Shell {
  versions: { electron: string; chromium: string }
  /** Asks the user for a file or a folder; null when they cancel. `extensions` limits the files offered. */
  pickPath(kind: 'file' | 'folder', title: string, extensions?: string[]): Promise<string | null>
  /** Asks the user for any number of files, or of folders; empty when they cancel. */
  pickPaths(kind: 'file' | 'folder', title: string): Promise<string[]>
  /** Opens a folder in the file manager; a file is shown selected in its folder, never opened. */
  reveal(path: string): Promise<void>
  /** Puts a PNG on the system clipboard as a picture, with `text` beside it for what pastes text. */
  copyImage(png: Uint8Array, text: string): Promise<void>
  /**
   * Drags picture `asset` of the project in folder `project` out of the window as a file named `name`. Called from a
   * `dragstart` the page has cancelled; the system's drag takes over from there.
   */
  dragOut(project: string, asset: string, name: string): Promise<void>
  updates(): Promise<UpdateState>
  /** Follows the user's channel and whether to look by itself; looks now when it may. */
  configureUpdates(preferences: UpdatePreferences): Promise<void>
  checkUpdates(): Promise<void>
  /** Quits, installs the downloaded update and starts the new version. */
  installUpdate(): Promise<void>
  onUpdates(listener: (state: UpdateState) => void): () => void
  /** Opens a model site, or brings its window to the front; a model's page there offers to download it into the library. */
  openSite(site: SiteId): Promise<void>
}

export const shellChannels = {
  pickPath: 'shell:pick',
  pickPaths: 'shell:pick-many',
  reveal: 'shell:reveal',
  copyImage: 'shell:copy-image',
  dragOut: 'shell:drag-out',
  updates: 'updates:get',
  configureUpdates: 'updates:configure',
  checkUpdates: 'updates:check',
  installUpdate: 'updates:install',
  updateState: 'updates:state',
  openSite: 'site:open',
} as const
