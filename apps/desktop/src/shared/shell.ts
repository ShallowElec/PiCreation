/**
 * What the Electron shell adds to the page, as `window.picreationShell`: native dialogs, the file manager, the system
 * clipboard and dragging files out, its own versions and updates, the model sites' windows, and turning on remote
 * access. A browser has no shell, and the page does without it. The shell always runs its own kernel on the same
 * machine, so the paths it picks are paths the kernel can open.
 */
import type { Preferences } from '@picreation/kernel/shared/api'
import type { McpLaunch, RemoteSettings, RemoteState, TokenRequest } from '@picreation/kernel/shared/admin'
import type { Scope } from '@picreation/kernel/shared/auth'

/** Where updating stands. A build run from source (development) does not update. */
export type UpdateState =
  | { state: 'unsupported' }
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'latest'; checkedAt: number }
  | { state: 'downloading'; version: string; percent: number }
  /** Downloaded, waiting for the user to restart into it; `rollback` when it is the older version being gone back to. */
  | { state: 'ready'; version: string; rollback: boolean }
  | { state: 'error'; message: string }
  /** Rolled back to `version`, which the app stays on, looking for nothing, until the user resumes updates. */
  | { state: 'pinned'; version: string }

export type UpdatePreferences = Pick<Preferences, 'updateChannel' | 'autoUpdate'>

/**
 * Who a pairing code lets in, a role's preset scopes or the scopes named (`['sites']` is the browser extension's), and
 * for how many days the device's token works; null for good.
 */
export type PairRequest = ({ role: 'editor' | 'viewer' } | { scopes: Scope[] }) & { ttlDays: number | null }

/**
 * The loopback port the shell starts the kernel on unless the user chose another: fixed, so the browser extension's
 * kept address and an agent's HTTP config keep working across launches. Apart from remote access's 47600, and from the
 * 47613 a development kernel takes.
 */
export const LOCAL_PORT = 47620

/**
 * The kernel's loopback port: `port` as set, which the next launch asks for; `asked`, what this launch asked for; and
 * `listening`, where the kernel listens, the next free port above `asked` when that was taken.
 */
export interface LocalPort {
  port: number
  asked: number
  listening: number
}

/** A token for an external agent, working for `ttlDays` days or, with null, for good. */
type AgentTokenRequest = Omit<TokenRequest, 'kind' | 'ttlMs'> & { kind: 'agent'; ttlDays: number | null }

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
  /** The version run before this one, which the app could roll back to; null when there is none. */
  previous(): Promise<{ version: string } | null>
  /**
   * Rolls back to the previous version after the user confirms natively by downloading it, which ends ready to restart
   * into. Only `installUpdate` installs it, after taking the projects down to its format and pinning the app to it.
   */
  rollback(): Promise<void>
  /** Forgets the pin, or gives up a rollback waiting to restart, and updates again on the user's channel. */
  resumeUpdates(): Promise<void>
  onUpdates(listener: (state: UpdateState) => void): () => void
  /**
   * Opens model site `site`, one a plugin turned on describes, in a window of its own, or brings it to the front; a
   * model's page there offers to download it into the library.
   */
  openSite(site: string): Promise<void>
  /** Signs the app out of model site `site`: forgets its window's cookies, storage and cache. */
  clearSiteSession(site: string): Promise<void>
  localPort(): Promise<LocalPort>
  /** Sets the loopback port the kernel listens on from the next launch; refused outside 1024 to 65535. */
  setLocalPort(port: number): Promise<LocalPort>
  /**
   * Who may reach the kernel and which installed plugins run, through its admin channel, which no page can call. Each
   * call that lets more in first asks the user in a native dialog, which no script can answer; cancelled, it changes
   * nothing.
   */
  security: {
    remote(): Promise<RemoteState>
    /** Changes what is given and opens, moves or closes the network listener; cancelled, answers the state unchanged. */
    setRemote(change: Partial<RemoteSettings>): Promise<RemoteState>
    /** A one-time code a device types at one of `urls`; null when the user cancels. */
    pair(request: PairRequest): Promise<{ code: string; expiresAt: number; urls: string[] } | null>
    /**
     * A token for an external agent, shown in this answer only, with how its MCP client reaches the kernel; null when
     * the user cancels.
     */
    createToken(request: AgentTokenRequest): Promise<{ token: string; mcp?: McpLaunch } | null>
  }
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
  previous: 'updates:previous',
  rollback: 'updates:rollback',
  resumeUpdates: 'updates:resume',
  updateState: 'updates:state',
  openSite: 'site:open',
  clearSiteSession: 'site:clear',
  localPort: 'kernel:local-port',
  setLocalPort: 'kernel:set-local-port',
  remote: 'security:remote',
  setRemote: 'security:set-remote',
  pair: 'security:pair',
  createToken: 'security:create-token',
} as const
