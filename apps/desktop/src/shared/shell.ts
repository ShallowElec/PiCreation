/**
 * What the Electron shell adds to the page, as `window.picreationShell`: native dialogs, the file manager, the system
 * clipboard and dragging files out, its own versions and updates, the model sites' windows, turning on remote access,
 * and the servers the window can move to. A browser has no shell, and the page does without it. On this machine's own
 * kernel (`kernel: 'local'`) the paths the shell picks are paths the kernel can open. A window on a server gets the
 * narrower `ServerShell` instead: the server's page, and the plugins its owner installed, are not the user's own code.
 */
import type { Said } from '@picreation/core'
import type { Preferences } from '@picreation/kernel/shared/api'
import type { LanShareState, LetLoose, McpLaunch, RemoteSettings, RemoteState, TokenRequest } from '@picreation/kernel/shared/admin'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { AgentMcp, AgentTokenInfo, InviteInfo, MemberInfo } from '@picreation/kernel/shared/gateway'

/** Where updating stands. A build run from source (development) does not update. */
export type UpdateState =
  | { state: 'unsupported' }
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'latest'; checkedAt: number }
  | { state: 'downloading'; version: string; percent: number }
  /** Downloaded, waiting for the user to restart into it; `rollback` when it is the older version being gone back to. */
  | { state: 'ready'; version: string; rollback: boolean }
  /** `message` says what failed, a check, a download or an install, and `detail` is what the system said of it. */
  | { state: 'error'; message: string; detail?: string }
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
export type AgentTokenRequest = Omit<TokenRequest, 'kind' | 'ttlMs'> & { kind: 'agent'; ttlDays: number | null }

/** Spending by mode, both before the person makes a token and in the system's confirmation. */
export const tokenSpending = (automatic: string) => `「全部审核」下先问你；「自动」下${automatic}；「全部放行」下不询问，也不限额。`

/** The coding agents the desktop app installs PiCreation into, each by its own name. */
export const AGENT_CLIENTS = { codex: 'Codex', 'claude-code': 'Claude Code' } as const

export type AgentClient = keyof typeof AGENT_CLIENTS

/** The skills the app ships to agents, by the names of their folders. */
export const AGENT_SKILLS = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity'] as const

export type AgentSkill = (typeof AGENT_SKILLS)[number]

/**
 * What the token an install makes for `client` may do. The token takes the agent's name and works until it is revoked;
 * the page never sees it.
 */
export type AgentInstallRequest = { client: AgentClient } & Pick<AgentTokenRequest, 'scopes' | 'limits'>

/**
 * Why an install stopped at a file or folder: `taken`, another server has PiCreation's name there; `manual`, its servers
 * are written so that only the person can add one; `occupied`, something else has a skill's name there; `unreadable`, it
 * is not what the agent reads; `link`, it leads nowhere; `busy`, it kept changing; `denied`, the app cannot write it.
 */
export type AgentConflict = 'taken' | 'manual' | 'occupied' | 'unreadable' | 'link' | 'busy' | 'denied'

/**
 * How an install ended, of a skill alone too: in place, `kept` naming the skills that are not as the app put them, which
 * stay as they are, and `unrevoked` when the token it had before could not be revoked; or with nothing changed, `path`
 * being what stopped it, from the home folder's `~` on when it is in there.
 */
export type AgentInstallResult =
  | { state: 'installed'; kept: string[]; unrevoked?: true }
  | { state: 'cancelled' }
  | { state: 'conflict'; kind: AgentConflict; path: string }

/** What the shell's API is at, which a page compares before it calls what a later shell added. */
export const SHELL_VERSION = 6

/** The version from which the shell of a server's page has `raiseToken`, `letLoose`, `approveJoin`, `invite` and `reinvite`. */
export const SERVER_RAISE_VERSION = 6

/** The largest raster file a device-only canvas background may keep. */
export const DEVICE_BACKGROUND_IMAGE_LIMIT = 10 * 1024 * 1024

/** The shell version that added `ServerShell.createToken`: a server's page may be newer than the desktop app it opens in. */
export const SERVER_TOKENS_VERSION = 2

/** The shell version that added `ServerShell.saveDownload` and `hasSaveFolder`. */
export const SERVER_SAVES_VERSION = 3

/** The shell version that added `onLeave`. */
export const LEAVE_VERSION = 5

/**
 * Has the app call `save` before the page goes, as the app quits or its window closes or moves. It saves what the page
 * holds and resolves with what it could not, each with why, which the person is then asked about natively. They are asked
 * too about a page that fails to, or does not answer within 5 s, but not what it holds (`main/leaveGuard.ts`).
 */
type OnLeave = (save: () => Promise<string[]>) => void

/**
 * Why the window is on 本机 although a server was chosen: its certificate changed, it could not be reached, it speaks
 * another protocol than this app, `message` saying which of the two is older, or it no longer signs this desktop in.
 */
export type ServerProblem =
  | { kind: 'certificate'; pinned: string; presented: string }
  | { kind: 'unreachable'; message: string; detail?: string }
  | { kind: 'protocol'; message: string }
  | { kind: 'signed-out'; message: string }

/** A server this desktop is signed in to, as the 服务器 place lists it. */
export interface ServerView {
  id: string
  /** What its `/hello` named it when it was added. */
  name: string
  /** Its origin. */
  url: string
  /** The account this desktop is signed in as there. */
  account: { name: string; role: 'owner' | 'member' }
  /** The SSH login it is reached through, for one reached over SSH. */
  ssh?: { host: string; port: number; user: string }
  problem?: ServerProblem
}

export interface ServersState {
  /** The server the window is on, or null for 本机. */
  current: string | null
  servers: ServerView[]
}

/** How a server answers now: `changed` when it presents another certificate than the one pinned. */
export type ServerStatus = 'online' | 'offline' | 'changed'

/**
 * An invite's link, `https://<server>/i/<32 hex>`, and its parts; pasted text without one pairs a person's own new
 * device by the server's address and a code instead (`Servers.add`).
 */
export const INVITE_LINK = /\b(https?:\/\/[^\s/]+)\/i\/([0-9a-f]{32})\b/

/** What adding a server came to. Fingerprints are the SPKI's, as `spkiPin` writes them. */
export type ServerAdded =
  | { state: 'added'; id: string }
  /** The invite names no fingerprint and no public authority vouches for the certificate: the user compares it first. */
  | { state: 'trust'; presented: string }
  /** The certificate is not the one the invite names; nothing was sent. */
  | { state: 'mismatch'; expected: string; presented: string }

/** An SSH login to a server, its host keys pinned under `alias`. */
export interface SshLogin {
  alias: string
  host: string
  port: number
  user: string
}

/** The servers, as the window on this machine's kernel manages them. */
export interface Servers {
  list(): Promise<ServersState>
  status(id: string): Promise<ServerStatus>
  /**
   * Moves the window to server `id`, or with null to 本机; the next start opens there too. Asks first while a task of
   * Google Colab holds a GPU, which a server's pages do not show, and leaves the window where it is when the person stays.
   */
  choose(id: string | null): Promise<void>
  /**
   * Signs this desktop in with a pasted invite: its link, code and fingerprint, or for pairing a person's own new
   * device, the server's address and a code from a signed-in device; `trust` is a presented fingerprint accepted.
   */
  add(invite: string, trust?: string): Promise<ServerAdded>
  /**
   * Signs this desktop in with a pasted invite to a server reached over SSH as `login`, whose host keys the user
   * compared and trusted under draft `login.alias` (`machineScan`, `machineTrust`); its gateway listens on the port of
   * the invite's link on the server's own loopback.
   */
  addSsh(invite: string, login: SshLogin): Promise<string>
  /**
   * The id of the server on remote machine `machine`, which this desktop signed in to as its owner when it was opened to
   * several people: by the SSH login its tunnel takes, or at `address`, where people reach it; null when it did not.
   */
  onMachine(machine: string, address?: string): Promise<string | null>
  /** Signs this desktop out of server `id` and forgets it; false when the server could not be told. */
  remove(id: string): Promise<boolean>
  /** Pins the certificate server `id` presents now, once `typed` is its first group. */
  trust(id: string, typed: string): Promise<void>
}

/** The shell of a window on a server. */
export interface ServerShell {
  version: number
  kernel: 'server'
  versions: { electron: string; chromium: string }
  copyImage(png: Uint8Array, text: string, html: string): Promise<void>
  /** Opens an `https:` address in the user's browser. */
  openExternal(url: string): Promise<void>
  /**
   * Asks for files and uploads each, as it is read, to `target`, a project's `<base>assets` or `<base>projects/import`
   * on the server: any number of pictures, one project file. The server's answers, none when the user cancels.
   */
  pickAndUpload(target: string, title: string, extensions?: string[]): Promise<unknown[]>
  /**
   * Pastes this computer's clipboard into the page as ⌘V does, in a paste event, for 粘贴 picked from a menu: the page
   * may not read the clipboard itself. Only once for each click or key press of the person's and within seconds of it
   * (`main/pasteGate.ts`); refused otherwise.
   */
  paste(): Promise<void>
  /** Fetches picture `path` (a project's `<base>assets/<id>`) to a file named `name`, so its `dragOut` starts at once. */
  prefetch(path: string, name: string): Promise<void>
  /** Drags the picture `prefetch` fetched out of the window; called as `Shell.dragOut` is. */
  dragOut(path: string): Promise<void>
  /**
   * Fetches download `path` (a project's `<base>export/<id>/<name>`, as `prepareDownload` answers, of a type an export
   * makes) from the server and saves it on this computer under the last part of its name there, made safe for the
   * system. Each save uses up a click or key press of the person's in the window, as `paste` does (`main/pasteGate.ts`):
   * with `again` and within seconds of it, into the folder one was saved into last from this server, never over a file
   * there (「名字 (2).png」); else, within minutes of it, where the user chooses in the system's save dialog, which starts
   * in that folder and whose folder becomes the one saved into last; refused otherwise. The name it went under; null
   * when cancelled.
   */
  saveDownload(path: string, again: boolean): Promise<string | null>
  /** Whether a download from this server was saved on this computer before; the folder stays on this computer. */
  hasSaveFolder(): Promise<boolean>
  /**
   * Moves the window back to 本机, which the next start opens too. With `signOut`, it is all a server's page reaches of
   * the servers: which others there are, and who the user is on them, is none of its business.
   */
  backToLocal(): Promise<void>
  /**
   * Signs this desktop out at the server the window shows and forgets the server, as 移除 in the 服务器 place does, and
   * moves the window back to 本机. Kept in the list, the server would hold a token it has revoked, which signs in nowhere.
   */
  signOut(): Promise<void>
  /**
   * Makes an agent token of the person's at the server, for their own projects there, after the user confirms natively:
   * the server takes the call from the desktop app's main process alone (`SHELL_HEADER`), so neither the server's page
   * nor its owner's plugins can make one. Shown in this answer only, with where its MCP client reaches each of those
   * projects; null when the user cancels.
   */
  createToken(request: AgentTokenRequest): Promise<{ token: string; info: AgentTokenInfo; mcp: AgentMcp } | null>
  /** Has agent token `id` of the person's reach all they may, confirmed and sent as `createToken` is; false when cancelled. */
  raiseToken(id: string): Promise<boolean>
  /** Has an agent of the person's go by 全部放行, confirmed and sent as `createToken` is; false when cancelled. */
  letLoose(request: LetLoose): Promise<boolean>
  /**
   * Lets the desktop app asking as join `id` into the person's account, confirmed and sent as `createToken` is, so that it
   * may do what is confirmed so itself; false when cancelled.
   */
  approveJoin(id: string): Promise<boolean>
  /**
   * Makes a member called `name` and an invite for them, confirmed and sent as `createToken` is, so that a desktop app
   * that joins with it may do what is confirmed so itself; null when cancelled.
   */
  invite(name: string): Promise<{ member: MemberInfo; invite: InviteInfo } | null>
  /** Makes a new invite for member `id`, voiding the one before, as `invite` does; null when cancelled. */
  reinvite(id: string): Promise<InviteInfo | null>
  onLeave: OnLeave
}

export interface Shell {
  version: number
  kernel: 'local'
  versions: { electron: string; chromium: string }
  /** Asks the user for a file or a folder; null when they cancel. `extensions` limits the files offered. */
  pickPath(kind: 'file' | 'folder', title: string, extensions?: string[]): Promise<string | null>
  /** Asks the user for any number of files, or of folders; empty when they cancel. */
  pickPaths(kind: 'file' | 'folder', title: string): Promise<string[]>
  /** Opens a folder in the file manager; a file is shown selected in its folder, never opened. */
  reveal(path: string): Promise<void>
  /** Saves the whole folder of `skill` into a folder the user picks, for an agent they set up by hand. */
  saveSkill(skill: AgentSkill): Promise<AgentInstallResult>
  /** Puts a PNG on the system clipboard as a picture, with `text` and `html` beside it for what pastes words. */
  copyImage(png: Uint8Array, text: string, html: string): Promise<void>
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
  /** The current device's per-account canvas background, kept outside the local kernel's origin-scoped browser storage. */
  deviceBackground(account: string): Promise<DeviceBackground | null>
  /** Replaces this device's per-account canvas background; an omitted image keeps its remembered file. */
  saveDeviceBackground(account: string, background: DeviceBackground): Promise<void>
  onLeave: OnLeave
  /**
   * Who may reach the kernel and which installed plugins run, through its admin channel, which no page can call. Each
   * call that lets more in first asks the user in a native dialog, which no script can answer; cancelled, it changes
   * nothing.
   */
  security: {
    remote(): Promise<RemoteState>
    /** Changes what is given and opens, moves or closes the network listener; cancelled, answers the state unchanged. */
    setRemote(change: Partial<RemoteSettings>): Promise<RemoteState>
    lanShare(): Promise<LanShareState>
    /** Opens or closes the listener that serves share links alone to the local network; cancelled, changes nothing. */
    setLanShare(enabled: boolean): Promise<LanShareState>
    /** A one-time code a device types at one of `urls`; null when the user cancels. */
    pair(request: PairRequest): Promise<{ code: string; expiresAt: number; urls: string[] } | null>
    /**
     * A token for an external agent, shown in this answer only, with how its MCP client reaches the kernel; null when
     * the user cancels.
     */
    createToken(request: AgentTokenRequest): Promise<{ token: string; mcp?: McpLaunch } | null>
    /** Has agent token `id` reach all there is for one; false when the user cancels. */
    raiseToken(id: string): Promise<boolean>
    /** Has an agent go by 全部放行, which no page may set by itself; false when the user cancels. */
    letLoose(request: LetLoose): Promise<boolean>
    /**
     * Installs PiCreation into a coding agent on this computer: its skills, and its MCP connection with a token made for
     * it, in place of the one installed there before. Never starts the agent.
     */
    installAgent(request: AgentInstallRequest): Promise<AgentInstallResult>
  }
  servers: Servers
}

/** Settings and an optional image for one device's canvas, which never enter a project or server preference. */
export interface DeviceBackground {
  kind: 'solid' | 'image' | 'sky'
  color: string
  brightness: number
  /** Undefined preserves the native image; null removes it. */
  image?: { type: string; bytes: Uint8Array } | null
}

export const shellChannels = {
  pickPath: 'shell:pick',
  pickPaths: 'shell:pick-many',
  reveal: 'shell:reveal',
  saveSkill: 'shell:save-skill',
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
  deviceBackground: 'device-background:get',
  saveDeviceBackground: 'device-background:save',
  remote: 'security:remote',
  setRemote: 'security:set-remote',
  lanShare: 'security:lan-share',
  setLanShare: 'security:set-lan-share',
  pair: 'security:pair',
  createToken: 'security:create-token',
  raiseToken: 'security:raise-token',
  letLoose: 'security:let-loose',
  installAgent: 'security:install-agent',
  servers: 'servers:list',
  serverStatus: 'servers:status',
  chooseServer: 'servers:choose',
  addServer: 'servers:add',
  addSshServer: 'servers:add-ssh',
  serverOnMachine: 'servers:on-machine',
  removeServer: 'servers:remove',
  trustServer: 'servers:trust',
  openExternal: 'server:open-external',
  pickAndUpload: 'server:pick-upload',
  paste: 'server:paste',
  prefetch: 'server:prefetch',
  dragOutFetched: 'server:drag-out',
  saveDownload: 'server:save-download',
  hasSaveFolder: 'server:has-save-folder',
  backToLocal: 'server:back-to-local',
  signOut: 'server:sign-out',
  createServerToken: 'server:create-token',
  raiseServerToken: 'server:raise-token',
  letLooseOnServer: 'server:let-loose',
  approveJoin: 'server:approve-join',
  invite: 'server:invite',
  reinvite: 'server:reinvite',
  save: 'page:save',
} as const

/** What each ability of the shell is to the person, for the catalogue of actions; one left out fails to compile. */
export const SHELL_ACTIONS: Record<keyof typeof shellChannels, Said> = {
  pickPath: { plumbing: 'Asks for a path another action takes' },
  pickPaths: { plumbing: 'Asks for paths another action takes' },
  reveal: { title: '在文件夹中显示', at: 'projects', risks: [], undo: 'look' },
  saveSkill: { title: '保存 Skill', at: 'settings', risks: [], undo: 'none', note: '存到所选文件夹，不会换掉已有的文件' },
  copyImage: { title: '复制图片', at: 'canvas', risks: [], undo: 'look' },
  dragOut: { title: '拖出到其他应用', at: 'canvas', risks: [], undo: 'look' },
  updates: { plumbing: 'What the page draws 软件更新 from' },
  configureUpdates: { plumbing: 'Tells the shell what the preferences say', of: 'savePreferences' },
  checkUpdates: { title: '检查更新', at: 'settings', risks: ['code'], undo: 'none', note: '有新版本时会下载，退出应用后安装' },
  installUpdate: {
    title: '重启并更新',
    at: 'settings',
    risks: ['code', 'interrupt', 'overwrite'],
    undo: 'none',
    note: '应用会退出再打开；回退时先把项目转换成旧版本的格式，旧版本没有的内容会丢失，丢失前会再问一次',
  },
  previous: { plumbing: 'Names the version 回退 goes to', of: 'shell.rollback' },
  rollback: {
    title: '回退到上一版本',
    at: 'settings',
    risks: ['code'],
    undo: { by: 'shell.resumeUpdates' },
    note: '只下载，重启后才安装；之后不再自动更新',
  },
  resumeUpdates: { title: '恢复自动更新', at: 'settings', risks: ['code'], undo: 'none' },
  updateState: { plumbing: 'Tells the page how an update goes' },
  openSite: { title: '打开网站', at: 'models', risks: [], undo: 'look' },
  clearSiteSession: { of: 'clearSiteLogin' },
  localPort: { plumbing: 'What the page draws 本机连接 from' },
  setLocalPort: {
    title: '更改本机端口',
    at: 'settings',
    risks: ['interrupt'],
    undo: 'again',
    note: '重启应用后生效；浏览器扩展和外部 Agent 要改用新端口',
  },
  deviceBackground: { plumbing: 'What the page draws the canvas on' },
  saveDeviceBackground: {
    title: '更改画布背景',
    at: 'settings',
    risks: ['overwrite'],
    undo: 'again',
    note: '只存在这台设备上；换掉的图片不保留',
  },
  remote: { plumbing: 'What the page draws 远程访问 from' },
  setRemote: { of: 'remote.set' },
  lanShare: { plumbing: 'What the page draws the share card from' },
  setLanShare: { of: 'lanShare.set' },
  pair: { of: 'pair.start' },
  createToken: { of: 'tokens.create' },
  raiseToken: { of: 'tokens.raise' },
  letLoose: { of: 'setAgentMode' },
  installAgent: {
    title: '一键安装到外部 Agent',
    at: 'settings',
    risks: ['rights'],
    undo: 'none',
    note: '把 Skill 和带新令牌的 MCP 连接写进 Codex 或 Claude Code 的配置，换掉上次装的那个；令牌可在「已发出的令牌」里撤销',
  },
  servers: { plumbing: 'What the page draws 服务器 from' },
  serverStatus: { plumbing: 'Whether a server of the list answers' },
  chooseServer: {
    title: '切换服务器',
    at: 'servers',
    risks: ['interrupt'],
    undo: 'again',
    note: '窗口离开当前项目，移到所选的服务器或本机',
  },
  addServer: {
    title: '连接服务器',
    at: 'servers',
    risks: ['rights'],
    undo: { by: 'shell.removeServer' },
    note: '用邀请或配对码登录；证书没有随邀请给出时，先核对指纹',
  },
  addSshServer: { of: 'shell.addServer' },
  serverOnMachine: { plumbing: 'Finds the server on a remote machine' },
  removeServer: {
    title: '移除服务器',
    at: 'servers',
    risks: ['rights', 'interrupt'],
    undo: 'none',
    note: '这台电脑在服务器上登出，要新的邀请或配对码才能再连接',
  },
  trustServer: { title: '信任新证书', at: 'servers', risks: ['rights'], undo: 'none', note: '先向服务器的所有者核对新指纹' },
  openExternal: { title: '在浏览器中打开网页', at: 'settings', risks: ['send'], undo: 'look', note: '网址里写的内容会发给那个网站' },
  pickAndUpload: { plumbing: 'Asks for files another action takes' },
  paste: { plumbing: 'Lets the page read the clipboard for a paste of the person’s', of: 'canvas.paste' },
  prefetch: { plumbing: 'Readies a drag', of: 'shell.dragOut' },
  dragOutFetched: { of: 'shell.dragOut' },
  saveDownload: { of: 'exportPictures' },
  hasSaveFolder: { plumbing: 'Whether 保存到上次的文件夹 is offered' },
  backToLocal: { of: 'shell.chooseServer' },
  signOut: { of: 'shell.removeServer' },
  createServerToken: { of: 'agentTokens.create' },
  raiseServerToken: { of: 'agentTokens.raise' },
  letLooseOnServer: { of: 'setAgentMode' },
  approveJoin: { of: 'devices.approve' },
  invite: { of: 'members.invite' },
  reinvite: { of: 'members.reinvite' },
  save: { plumbing: 'The app asks the page to save before it goes' },
}
