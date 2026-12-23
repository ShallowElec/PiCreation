/**
 * Updating the installed app from GitHub releases, on one of two channels: stable (tagged releases) or nightly (the
 * build CI makes from main every night, a pre-release). A found update downloads in the background and waits; the user
 * restarts into it when they choose, or it installs when the app quits.
 *
 * Rolling back downloads the version run before this one from its own release. Only restarting into it installs it,
 * never quitting: that restart first takes the library's projects down to the format it reads and pins the app there
 * (`userData/update-pin.json`) until the user resumes updates.
 */
import { readFileSync, rmSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import electronUpdater from 'electron-updater'
import type { Install } from '@picreation/kernel/shared/api'
import { because, worded, type Worded } from '@picreation/kernel/shared/reason'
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

/** How the app ends before an installer starts, as that closes, or starts a new version beside, what still runs of it. */
export interface AppEnd {
  /** Asks what quitting asks; false when the app stays. */
  ask(): Promise<boolean>
  /** Hides the windows and stops the kernel; resolves after its last save, once it exited. */
  stop(): Promise<void>
  /** Lets another start of the app open, as the updated one may before this one has ended. */
  makeWay(): void
  /** Starts the kernel again, with the window. */
  reopen(): void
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
  readonly #end: AppEnd
  readonly #pinFile = join(app.getPath('userData'), 'update-pin.json')
  #pin: string | null = null
  /** The version this session is rolling back to, from the user's confirmation until it installs or is given up. */
  #rollback: Install | null = null
  // Until the page passes the user's preferences, the app does not look by itself.
  #preferences: UpdatePreferences = { updateChannel: 'stable', autoUpdate: false }
  #timer: NodeJS.Timeout | undefined
  #installing = false

  constructor(changed: (state: UpdateState) => void, kernel: RollbackKernel, window: () => BrowserWindow | null, end: AppEnd) {
    this.#changed = changed
    this.#kernel = kernel
    this.#window = window
    this.#end = end
    // Only an installed app can replace itself; one run from source has nothing to update.
    if (!app.isPackaged) {
      this.#state = { state: 'unsupported' }
      return
    }
    const pin = readPin(this.#pinFile)
    // A pin naming another version is a rollback whose install did not happen: this is still the newer app.
    if (pin !== null && pin !== app.getVersion()) rmSync(this.#pinFile, { force: true })
    else this.#pin = pin
    this.#state = this.#resting()
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('checking-for-update', () => this.#set({ state: 'checking' }))
    autoUpdater.on('update-not-available', () => {
      if (this.#rollback) this.#giveUpRollback({ message: `找不到 ${this.#rollback.version} 的安装文件` })
      else this.#set(this.#pin ? this.#resting() : { state: 'latest', checkedAt: Date.now() })
    })
    autoUpdater.on('update-available', (info) => this.#set({ state: 'downloading', version: info.version, percent: 0 }))
    autoUpdater.on('download-progress', (p) =>
      this.#set({ state: 'downloading', version: this.#state.state === 'downloading' ? this.#state.version : '', percent: p.percent }),
    )
    autoUpdater.on('update-downloaded', (info) => {
      // Once a newer version is the one waiting, quitting may install it again.
      if (!this.#rollback) autoUpdater.autoInstallOnAppQuit = true
      this.#set({ state: 'ready', version: info.version, rollback: this.#rollback !== null })
    })
    autoUpdater.on('error', (error) => {
      const what = this.#installing ? '安装更新失败' : this.#state.state === 'downloading' ? '下载更新失败' : '检查更新失败'
      const failure = worded(because(what, error))
      if (this.#rollback && this.#state.state !== 'ready') this.#giveUpRollback(failure)
      else this.#set({ state: 'error', ...failure })
    })
  }

  get state(): UpdateState {
    return this.#state
  }

  /** Whether the app is ending for the installer, its windows hidden: a start in that time is not to be answered. */
  get installing(): boolean {
    return this.#installing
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

  /**
   * Restarts into the downloaded version once the app may end and its kernel is gone; into an older one only once the
   * projects are in its format and the pin is written.
   */
  async install(): Promise<void> {
    if (this.#state.state !== 'ready') return
    const rollback = this.#rollback
    // Before the projects are taken down: that closes the open one, and with it the export this asks about.
    if (!(await this.#end.ask())) return
    if (rollback) {
      if (!(await this.#takeProjectsDown(rollback))) return
      const written = `${this.#pinFile}.${process.pid}`
      await writeFile(written, JSON.stringify({ version: rollback.version }))
      await rename(written, this.#pinFile)
      this.#pin = rollback.version
    }
    // An installer that cannot start does not quit the app.
    autoUpdater.once('error', () => {
      this.#installing = false
      this.#end.reopen()
    })
    this.#installing = true
    await this.#end.stop()
    // Not sooner: a start while the kernel stops would wait for it and open this version as the installer runs.
    this.#end.makeWay()
    autoUpdater.quitAndInstall()
  }

  /** The version run before this one, when the app could go back to it. */
  async previous(): Promise<{ version: string } | null> {
    if (this.#state.state === 'unsupported') return null
    const previous = await this.#kernel.previous()
    return previous && { version: previous.version }
  }

  /**
   * Starts going back to the version run before this one: asks the user natively, since the page and plugin code in it
   * can call this, and downloads it, ready to restart into. Nothing is changed before that restart, so a download that
   * fails leaves the projects and the app as they were.
   */
  async rollback(): Promise<void> {
    if (this.#state.state === 'unsupported') return
    if (this.#state.state === 'checking' || this.#state.state === 'downloading') throw new Error('正在检查或下载更新，完成后再回退。')
    const previous = await this.#kernel.previous()
    if (!previous) throw new Error('没有可以回退到的版本。')
    const asked = await this.#ask(
      'question',
      `回退到 PiCreation ${previous.version}？`,
      '先下载这个版本。重新启动安装时，项目会转换成它能打开的格式。回退后不再自动更新，直到在设置里恢复自动更新。',
    )
    if (!asked) return
    this.#rollback = previous
    // Quitting would install the older version without taking the projects down; only install() may.
    autoUpdater.autoInstallOnAppQuit = false
    this.#follow()
    await this.#look()
  }

  /**
   * Forgets the pin, or the rollback still waiting to restart, and follows the user's channel again. A downloaded older
   * version stays where electron-updater keeps it, so quitting still installs nothing until a newer one is downloaded.
   */
  async resume(): Promise<void> {
    if (this.#state.state === 'unsupported') return
    // A download under way would still finish and wait as if it were a newer version.
    if (this.#state.state === 'checking' || this.#state.state === 'downloading') throw new Error('正在检查或下载更新，完成后再试。')
    await rm(this.#pinFile, { force: true })
    this.#pin = null
    this.#rollback = null
    this.#set({ state: 'idle' })
    this.#follow()
  }

  /**
   * Points electron-updater at the feed for the channel, the pin or the rollback under way, and looks by itself, now
   * unless `lookNow` is false and then every few hours, only when it is on the channel.
   */
  #follow(lookNow = true): void {
    const pin = this.#pin ?? this.#rollback?.version ?? null
    const feed = feedFor({ channel: this.#preferences.updateChannel, current: app.getVersion(), pin })
    autoUpdater.setFeedURL(feed.feed === 'github' ? { provider: 'github', ...REPOSITORY } : { provider: 'generic', url: feed.feed.generic })
    autoUpdater.channel = feed.channel
    autoUpdater.allowPrerelease = feed.allowPrerelease
    // After the channel, whose setter allows a downgrade by itself.
    autoUpdater.allowDowngrade = feed.allowDowngrade
    clearInterval(this.#timer)
    this.#timer = undefined
    if (this.#preferences.autoUpdate && pin === null) {
      if (lookNow) void this.check()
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

  /** Ends a rollback whose release could not be found or downloaded, back on the user's channel with `message` shown. */
  #giveUpRollback(failure: Worded): void {
    this.#rollback = null
    // Looking now would replace the failure before the user has seen it.
    this.#follow(false)
    this.#set({ state: 'error', ...failure })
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
