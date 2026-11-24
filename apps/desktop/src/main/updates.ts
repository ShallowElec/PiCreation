/**
 * Updating the installed app from GitHub releases, on one of two channels: stable (tagged releases) or nightly (the
 * build CI makes from main every night, a pre-release). A found update downloads in the background and waits; the user
 * restarts into it when they choose, or it installs when the app quits.
 */
import { app } from 'electron'
import electronUpdater from 'electron-updater'
import type { UpdatePreferences, UpdateState } from '../shared/shell'

const { autoUpdater } = electronUpdater

/** How often, in ms, an app left running looks for updates when it may do so by itself. */
const EVERY_MS = 6 * 60 * 60 * 1000

export class Updates {
  #state: UpdateState
  readonly #changed: (state: UpdateState) => void
  #timer: NodeJS.Timeout | undefined

  constructor(changed: (state: UpdateState) => void) {
    this.#changed = changed
    // Only an installed app can replace itself; one run from source has nothing to update.
    this.#state = app.isPackaged ? { state: 'idle' } : { state: 'unsupported' }
    if (!app.isPackaged) return
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.#set({ state: 'checking' }))
    autoUpdater.on('update-not-available', () => this.#set({ state: 'latest', checkedAt: Date.now() }))
    autoUpdater.on('update-available', (info) => this.#set({ state: 'downloading', version: info.version, percent: 0 }))
    autoUpdater.on('download-progress', (p) =>
      this.#set({ state: 'downloading', version: this.#state.state === 'downloading' ? this.#state.version : '', percent: p.percent }),
    )
    autoUpdater.on('update-downloaded', (info) => this.#set({ state: 'ready', version: info.version }))
    autoUpdater.on('error', (error) => this.#set({ state: 'error', message: error.message }))
  }

  get state(): UpdateState {
    return this.#state
  }

  /** Follows the user's channel and whether to look by itself; looks now when it may. */
  configure(preferences: UpdatePreferences): void {
    if (this.#state.state === 'unsupported') return
    const nightly = preferences.updateChannel === 'nightly'
    autoUpdater.channel = nightly ? 'nightly' : 'latest'
    autoUpdater.allowPrerelease = nightly
    clearInterval(this.#timer)
    this.#timer = undefined
    if (preferences.autoUpdate) {
      void this.check()
      this.#timer = setInterval(() => void this.check(), EVERY_MS)
    }
  }

  async check(): Promise<void> {
    if (this.#state.state === 'unsupported' || this.#state.state === 'downloading' || this.#state.state === 'ready') return
    // Failures arrive as the 'error' event, which sets the state the user sees.
    await autoUpdater.checkForUpdates().catch(() => undefined)
  }

  install(): void {
    if (this.#state.state === 'ready') autoUpdater.quitAndInstall()
  }

  #set(state: UpdateState): void {
    this.#state = state
    this.#changed(state)
  }
}
