/**
 * Updating the installed app from GitHub releases, on one of two channels: stable (tagged releases) or nightly (the
 * build CI makes from main every night, a pre-release). A found update downloads in the background and waits; the user
 * restarts into it when they choose, or it installs when the app quits.
 *
 * Rolling back installs the version run before this one from its own release, after taking the library's projects down
 * to the format it reads, and pins the app there (`userData/update-pin.json`) until the user resumes updates.
 */
import { readFileSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import electronUpdater from 'electron-updater'
import type { Install } from '@picreation/kernel/shared/api'
import type { UpdatePreferences, UpdateState } from '../shared/shell'
import { feedFor, REPOSITORY } from './updateFeed'

const { autoUpdater } = electronUpdater

/** How often, in ms, an app left running looks for updates when it may do so by itself. */
const EVERY_MS = 6 * 60 * 60 * 1000

/** What rolling back asks of the kernel. */
export interface RollbackKernel {
  /** The version run before this one, with the project format it reads; null when no other ran here. */
  previous(): Promise<Install | null>
  /** The admin channel's `projects.downgrade`: every project it takes down to format `to`, with what each drops. */
  downgrade(to: number, force: boolean): Promise<{ name: string; lost: string[] }[]>
}

/** The version the app is pinned to, from `file`; null when it is not pinned. */
function readPin(file: string): string | null {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export class Updates {
  #state: UpdateState
  readonly #changed: (state: UpdateState) => void
  readonly #kernel: RollbackKernel
  readonly #window: () => BrowserWindow | null
  readonly #pinFile = join(app.getPath('userData'), 'update-pin.json')
  #pin: string | null = null
  /** The version this session is rolling back to, until it installs. */
  #rollback: Install | null = null
  // Until the page passes the user's preferences, the app does not look by itself.
  #preferences: UpdatePreferences = { updateChannel: 'stable', autoUpdate: false }
  #timer: NodeJS.Timeout | undefined

  constructor(changed: (state: UpdateState) => void, kernel: RollbackKernel, window: () => BrowserWindow | null) {
    this.#changed = changed
    this.#kernel = kernel
    this.#window = window
    // Only an installed app can replace itself; one run from source has nothing to update.
    if (!app.isPackaged) {
      this.#state = { state: 'unsupported' }
      return
    }
    this.#pin = readPin(this.#pinFile)
    this.#state = this.#resting()
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.#set({ state: 'checking' }))
    autoUpdater.on('update-not-available', () => this.#set(this.#pin ? this.#resting() : { state: 'latest', checkedAt: Date.now() }))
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
    this.#preferences = preferences
    this.#follow()
  }

  async check(): Promise<void> {
    if (this.#state.state === 'unsupported' || this.#state.state === 'downloading' || this.#state.state === 'ready') return
    await this.#look()
  }

  async install(): Promise<void> {
    if (this.#state.state !== 'ready') return
    // A project opened since the rollback began was written in the newer format again, which the older app refuses.
    if (this.#rollback && !(await this.#takeProjectsDown(this.#rollback))) return
    autoUpdater.quitAndInstall()
  }

  /** The version run before this one, when the app could go back to it. */
  async previous(): Promise<{ version: string } | null> {
    if (this.#state.state === 'unsupported') return null
    const previous = await this.#kernel.previous()
    return previous && { version: previous.version }
  }

  /**
   * Goes back to the version run before this one: asks the user natively, since the page and plugin code in it can call
   * this, takes the projects down to its format, pins the app to it and downloads it, ready to restart into.
   */
  async rollback(): Promise<void> {
    if (this.#state.state === 'unsupported') return
    if (this.#state.state === 'checking' || this.#state.state === 'downloading') throw new Error('正在检查或下载更新，请等它结束后再回退。')
    const previous = await this.#kernel.previous()
    if (!previous) throw new Error('没有可以回退到的版本。')
    const asked = await this.#ask(
      'question',
      `回退到 PiCreation ${previous.version}？`,
      '项目会转换成这个版本能打开的格式。回退后不再自动更新，直到在设置里恢复自动更新。',
    )
    if (!asked || !(await this.#takeProjectsDown(previous))) return
    const written = `${this.#pinFile}.${process.pid}`
    await writeFile(written, JSON.stringify({ version: previous.version }))
    await rename(written, this.#pinFile)
    this.#pin = previous.version
    this.#rollback = previous
    this.#follow()
    await this.#look()
  }

  /** Forgets the pin and follows the user's channel again. */
  async resume(): Promise<void> {
    if (this.#state.state === 'unsupported') return
    await rm(this.#pinFile, { force: true })
    this.#pin = null
    this.#rollback = null
    this.#set({ state: 'idle' })
    this.#follow()
  }

  /** Points electron-updater at the feed for the channel or the pin, and looks by itself only when not pinned. */
  #follow(): void {
    const feed = feedFor({ channel: this.#preferences.updateChannel, current: app.getVersion(), pin: this.#pin })
    autoUpdater.setFeedURL(feed.feed === 'github' ? { provider: 'github', ...REPOSITORY } : { provider: 'generic', url: feed.feed.generic })
    autoUpdater.channel = feed.channel
    autoUpdater.allowPrerelease = feed.allowPrerelease
    // After the channel, whose setter allows a downgrade by itself.
    autoUpdater.allowDowngrade = feed.allowDowngrade
    clearInterval(this.#timer)
    this.#timer = undefined
    if (this.#preferences.autoUpdate && this.#pin === null) {
      void this.check()
      this.#timer = setInterval(() => void this.check(), EVERY_MS)
    }
  }

  /**
   * Takes the library's projects down to the format of `to`. When that drops anything, nothing is touched until the
   * user has seen what each project loses and goes on; false when they do not.
   */
  async #takeProjectsDown({ version, format }: Install): Promise<boolean> {
    const lossy = (await this.#kernel.downgrade(format, false)).filter((p) => p.lost.length > 0)
    if (lossy.length === 0) return true
    const asked = await this.#ask(
      'warning',
      `回退到 ${version} 会让这些项目丢掉一些内容`,
      `${lossy.map((p) => `${p.name}：${p.lost.join('、')}`).join('\n')}\n\n转换前的项目文件会留在各自的项目文件夹里。`,
    )
    if (asked) await this.#kernel.downgrade(format, true)
    return asked
  }

  /** Whether the user goes on in a native dialog, which cancels by default. */
  async #ask(type: MessageBoxOptions['type'], message: string, detail: string): Promise<boolean> {
    const box: MessageBoxOptions = { type, message, detail, buttons: ['继续回退', '取消'], defaultId: 1, cancelId: 1 }
    const window = this.#window()
    const { response } = window ? await dialog.showMessageBox(window, box) : await dialog.showMessageBox(box)
    return response === 0
  }

  async #look(): Promise<void> {
    // Failures arrive as the 'error' event, which sets the state the user sees.
    await autoUpdater.checkForUpdates().catch(() => undefined)
  }

  /** Where updating stands with nothing going on. */
  #resting(): UpdateState {
    return this.#pin ? { state: 'pinned', version: this.#pin } : { state: 'idle' }
  }

  #set(state: UpdateState): void {
    this.#state = state
    this.#changed(state)
  }
}
