/**
 * The shell's `security` calls: remote access, share links on the local network, pairing, agent tokens and installing
 * into a coding agent, each answered through the kernel's admin channel. The page asks for them, and plugin code runs in
 * the page, so every call that lets more in first asks the user in a native dialog, which no script can answer. Turning
 * remote access or share links on the network off, which only takes access away, asks nothing. Each request is checked
 * as the kernel checks it before anything is asked, so the user never allows one the kernel then refuses.
 */
import { homedir } from 'node:os'
import { sep } from 'node:path'
import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { ADMIN_CALLS, remoteSettingsSchema, type LetLoose, type RemoteSettings, type TokenRequest } from '@picreation/kernel/shared/admin'
import { BUILTIN } from '@picreation/kernel/shared/agentMode'
import { ROLES, type Scope } from '@picreation/kernel/shared/auth'
import { GATEWAY_CALLS, type JoinInfo } from '@picreation/kernel/shared/gateway'
import { call, parseArgs, type ClientCalls } from '@picreation/kernel/shared/rpc'
import {
  AGENT_CLIENTS,
  tokenSpending,
  type AgentClient,
  type AgentConnectionState,
  type AgentTokenRequest,
  type PairRequest,
  type Shell,
} from '../shared/shell'
import { Conflict } from './agentConfig'
import { agentConfigPath, inspectAgent, installAgent, removeAgent, type AgentInstallation } from './agentInstall'

export type AdminCalls = ClientCalls<typeof ADMIN_CALLS>

/** Calls the admin channel of the kernel this shell started. */
type Admin = <N extends keyof AdminCalls>(name: N, ...args: Parameters<AdminCalls[N]>) => ReturnType<AdminCalls[N]>

const DAY_MS = 24 * 60 * 60 * 1000

function clientName(client: AgentClient) {
  if (typeof client !== 'string' || !Object.hasOwn(AGENT_CLIENTS, client)) throw new Error('请选择受支持的外部 Agent')
  return AGENT_CLIENTS[client]
}

/** The longest agent name put in a dialog; a longer one could push what is granted out of sight. */
const NAME_MAX = 64

/** Control, format and line-separator characters, which could break the dialog's lines or reorder its text. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** A currency's code. The kernel takes any text for one, and the dialog says it as the app's own words. */
const CURRENCY = /^[A-Z]{3}$/

const SCOPE_WORDS: Record<Scope, string> = {
  view: '查看画布',
  edit: '修改画布',
  run: '生成图片（可能产生费用）',
  own: '打开其他项目、改设置、分享和登录 Agent',
  admin: '管理插件、引擎、模型、下载和这台电脑上的文件',
  sites: '从模型网站发送下载',
}

const ROLE_WORDS = { editor: '可编辑', viewer: '仅查看' } as const

/** Remote access settings in full, as the kernel checks them. */
const SETTINGS = call('admin', remoteSettingsSchema).returns({ plumbing: 'Checks a change before the person is asked', of: 'remote.set' })

/** The days a token works, as ms; a count that is not a whole number of days is refused before anything is asked. */
function ttlMs(days: number | null): number | null {
  if (days === null) return null
  if (!Number.isInteger(days) || days <= 0) throw new Error('有效期需为正整数天，或永久')
  return days * DAY_MS
}

const lasting = (days: number | null) => (days === null ? '永久有效，直到撤销' : `${days} 天内有效`)

const allowed = (scopes: readonly Scope[]) => scopes.map((s) => SCOPE_WORDS[s]).join('、')

/** Whether `next` lets more in than `now`: turning remote access on, or moving it or changing its certificate while on. */
function widens(now: RemoteSettings, next: RemoteSettings): boolean {
  if (!next.enabled) return false
  return (
    !now.enabled || next.host !== now.host || next.port !== now.port || next.tls?.cert !== now.tls?.cert || next.tls?.key !== now.tls?.key
  )
}

/** Where the network is served, in words. */
const where = ({ host, port }: RemoteSettings) =>
  host === '0.0.0.0' || host === '::' ? `这台电脑所有网络地址的 ${port} 端口` : `${host} 的 ${port} 端口`

/** Asks `message` natively in `parent`; the button that goes ahead says what it does, `action`, so it reads without the question. */
async function confirmIn(parent: BrowserWindow | null, message: string, detail: string, action: string): Promise<boolean> {
  const box: MessageBoxOptions = { type: 'warning', message, detail, buttons: [action, '取消'], defaultId: 1, cancelId: 1, noLink: true }
  const { response } = parent ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
  return response === 0
}

/**
 * Agent token `request`, lasting `ttlDays`, checked as `made` checks it where it is made, before anything is asked: the
 * kernel's `tokens.create`, or a server's `agentTokens.create`.
 */
export function agentTokenRequest(
  made: (typeof ADMIN_CALLS)['tokens.create'] | (typeof GATEWAY_CALLS)['agentTokens.create'],
  { ttlDays, ...rest }: AgentTokenRequest,
): TokenRequest {
  const [request] = parseArgs(made, [{ ...rest, kind: 'agent', ttlMs: ttlMs(ttlDays) }])
  if (request.name.length > NAME_MAX || UNPRINTABLE.test(request.name)) {
    throw new Error(`访问令牌的名称最多 ${NAME_MAX} 个字符，且不能含换行或控制字符`)
  }
  const allowance = request.limits?.allowance
  if (allowance && !CURRENCY.test(allowance.currency)) throw new Error('额度的币种需为三个大写字母，例如 CNY')
  return request
}

/** What a device gets that joins by an app without the mark. */
const LIMITED = '这台电脑的权限和浏览器一样，经它加入的设备也是：访问令牌有期限，全部放行只能限时'

/** What agent token `request` lets its holder do, which `holder` begins to say, in the dialog's paragraphs. */
function grants(request: TokenRequest, holder: string): string[] {
  const allowance = request.limits?.allowance
  const days = request.ttlMs === null ? null : request.ttlMs / DAY_MS
  const automatic = allowance
    ? `每个项目额度为 ${allowance.amount} ${allowance.currency}，超出再问`
    : '每个任务首次花钱先问你，超出同意的上限再问'
  return [
    `${holder}可以${allowed(request.scopes)}，${lasting(days)}。`,
    ...(request.scopes.includes('run') ? [tokenSpending(automatic)] : []),
  ]
}

/**
 * Asks natively in `parent` whether to make agent token `request`, naming every grant it holds; `server`, the name of
 * the server it is made on, for one that reaches the person's own projects there and spends as them.
 */
export function confirmAgentToken(parent: BrowserWindow | null, request: TokenRequest, server?: string): Promise<boolean> {
  const detail = [
    `名称：${request.name}`,
    ...(server === undefined ? [] : [`只能操作你在服务器「${server}」上自己的项目，花费记在你的账号上。`]),
    ...grants(request, '持有访问令牌的程序'),
    '访问令牌只显示这一次。',
  ].join('\n\n')
  return confirmIn(parent, '创建 Agent 访问令牌？', detail, '创建')
}

/** Asks natively in `parent` whether agent token `token` is to reach all there is for one, of the person's on `server` if named. */
export function confirmRaise(parent: BrowserWindow | null, token: { name: string; scopes: Scope[] }, server?: string): Promise<boolean> {
  const bounds = server === undefined ? '' : `，以你自己在服务器「${server}」上的权限为限`
  const detail = `「${token.name}」现在可以${allowed(token.scopes)}。改为「全部」后可以${allowed(ROLES.owner)}${bounds}。它的模式、额度和有效期不变。`
  return confirmIn(parent, '把访问令牌的权限改为「全部」？', detail, '改为「全部」')
}

/** How long 全部放行 lasts for, in words. */
function lengthOf(forMs: number | undefined): string {
  if (forMs === undefined) return '直到你改回其他模式'
  const hours = forMs / (60 * 60_000)
  return `持续约 ${hours < 48 ? `${Math.max(1, Math.round(hours))} 小时` : `${Math.round(hours / 24)} 天`}`
}

/** Asks natively in `parent` whether agent `name`, of the person's on `server` if named, is to do all `request` lets it unasked. */
export function confirmLetLoose(parent: BrowserWindow | null, name: string, { here, forMs }: LetLoose, server?: string): Promise<boolean> {
  const where = `${server === undefined ? '' : `服务器「${server}」上`}${here ? '当前项目里' : '你的所有项目里'}`
  const detail = [
    `它在${where}做任何事都不再问你：花钱、删除、安装插件、更改设置、使用密钥和访问令牌，也不受预算和额度限制。`,
    `${lengthOf(forMs)}。${here ? '' : '其他项目的单独设置不变。'}`,
  ].join('\n\n')
  return confirmIn(parent, `让「${name}」全部放行？`, detail, '全部放行')
}

/**
 * Asks natively in `parent` whether the desktop app asking as `join` is to be let into the person's account on `server`,
 * by this one, `marked` where that then may do what this one may (`Servers.marked`).
 */
export function confirmJoin(parent: BrowserWindow | null, { name, address }: JoinInfo, server: string, marked: boolean): Promise<boolean> {
  const detail = [
    `「${name}」从 ${address} 请求用你的账号登录服务器「${server}」。`,
    `它能打开你的全部项目${marked ? '，也能和这台电脑一样创建长期有效的访问令牌、让 Agent 一直全部放行' : `。${LIMITED}`}。只允许你自己的设备。`,
  ].join('\n\n')
  return confirmIn(parent, '允许这台设备加入？', detail, '允许')
}

/** The name of a member to invite, checked as `members.invite` checks it before anything is asked. */
export function inviteName(name: unknown): string {
  const [given] = parseArgs(GATEWAY_CALLS['members.invite'], [name])
  if (UNPRINTABLE.test(given)) throw new Error('成员的名字不能含换行或控制字符')
  return given
}

/** Asks natively in `parent` whether to invite `name` to `server`, `marked` as for `confirmJoin`, `again` where that voids the invite before. */
export function confirmInvite(
  parent: BrowserWindow | null,
  name: string,
  server: string,
  { marked, again = false }: { marked: boolean; again?: boolean },
): Promise<boolean> {
  const detail = [
    `拿到邀请的人能以「${name}」的身份登录服务器「${server}」，用服务器的显卡生成。邀请 24 小时内有效，只能用一次。`,
    marked ? '用邀请加入的桌面应用能为自己的项目创建长期有效的访问令牌、让 Agent 一直全部放行。' : `${LIMITED}。`,
    ...(again ? ['之前的邀请随即失效。'] : []),
  ].join('\n\n')
  return confirmIn(parent, `${again ? '重新邀请' : '邀请'}「${name}」？`, detail, again ? '重新邀请' : '邀请')
}

/** What agent `agent` of `tokens` is called, the built-in one or that of a token. */
export function agentName(agent: string, tokens: readonly { id: string; name: string }[]): string {
  const name = agent === BUILTIN ? '内置 Agent' : tokens.find(({ id }) => id === agent)?.name
  if (name === undefined) throw new Error('没有这个 Agent')
  return name
}

/**
 * The AppImage this app runs from, if any. An AppImage's runtime sets APPIMAGE and APPDIR, and every process started from
 * it inherits them, so they are this app's only while its own executable is inside APPDIR: run from a terminal in
 * another AppImage, such as Cursor's, they name that one.
 */
export function ownAppImage(env: Record<string, string | undefined>, execPath: string): string | undefined {
  const { APPIMAGE: image, APPDIR: dir } = env
  return image && dir && execPath.startsWith(`${dir.replace(/\/+$/, '')}/`) ? image : undefined
}

/**
 * The shell's `security` calls, answered through `admin`; the native dialogs belong to `window` while it is open, and
 * agents are installed into on `computer`. With `appImage`, the file the app runs from, an agent's stdio config runs
 * that file's `mcp`, as the kernel's own Node and file are inside a mount whose path changes at every launch.
 */
export function security(
  admin: Admin,
  window: () => BrowserWindow | null,
  computer: Pick<AgentInstallation, 'home' | 'env' | 'skillSource'>,
  appImage?: string,
): Shell['security'] {
  const confirm = (message: string, detail: string, action: string) => confirmIn(window(), message, detail, action)
  // The person's own home alone: with PICREATION_HOME, `computer.home` is another folder, where no agent of theirs looks.
  const shown = (path: string) => (path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path)

  const setRemote = async (change: Partial<RemoteSettings>) => {
    const now = await admin('remote.get')
    const [next] = parseArgs(SETTINGS, [{ enabled: now.enabled, host: now.host, port: now.port, tls: now.tls, ...change }])
    if (widens(now, next)) {
      const detail = [
        `将在${where(next)}上提供访问${next.tls ? '（HTTPS）' : ''}。你自己的其他设备输入在这里生成的配对码才能进入，用的是你的账号和密钥。`,
        ...(next.tls ? [] : ['连接未加密，同一网络中的其他人可能看到传输的内容。可以添加证书，或通过 Tailscale 访问。']),
      ].join('\n\n')
      if (!(await confirm('允许其他设备访问 PiCreation？', detail, now.enabled ? '更改' : '开启'))) return now
    }
    // All of `next` goes, not only the change: the kernel merges onto its settings as they are when this arrives, and
    // what it applies must be what the dialog described. That includes `enabled`: a listener that failed to open
    // shows as off, and the kernel would open it again on any other change without the user having been asked.
    return admin('remote.set', next)
  }
  const setLanShare = async (enabled: boolean) => {
    const [change] = parseArgs(ADMIN_CALLS['lanShare.set'], [{ enabled }])
    const now = await admin('lanShare.get')
    if (change.enabled && !now.enabled) {
      const detail = [
        // No port: the stored one may be taken, and the listener then opens on the next free one, which the card shows.
        '同一网络中的设备可以通过局域网打开分享链接。打开链接的人只能看到链接里的图片并标记喜欢，无法访问画布和项目的其他内容。',
        '连接未加密，同一网络中的其他人可能看到分享的图片。撤销链接或关闭此项后立即失效。',
      ].join('\n\n')
      if (!(await confirm('允许局域网打开分享链接？', detail, '开启'))) return now
    }
    return admin('lanShare.set', change)
  }
  // One change at a time, so none lands while a confirmation is open and the one confirmed is applied as described.
  let changing: Promise<unknown> = Promise.resolve()

  /** Runs `change` after the change before it; that change's failure goes to its own caller. */
  const queued = <T>(change: () => Promise<T>) => {
    const changed = changing.then(change)
    changing = changed.catch(() => undefined)
    return changed
  }

  const connection = async (client: AgentClient): Promise<AgentConnectionState> => {
    try {
      const location = { client, ...computer }
      const tokens = await admin('tokens.forConfig', await agentConfigPath(location))
      // A broken or missing configuration need not keep the person from revoking its token.
      if (tokens.length) return tokens.some(({ active }) => active) ? 'connected' : 'unrevoked'
      return (await inspectAgent(location)).found ? 'disconnected' : 'absent'
    } catch (error) {
      if (error instanceof Conflict) return 'conflict'
      throw error
    }
  }
  const revoke = async (config: string) => {
    for (const { id } of await admin('tokens.forConfig', config)) await admin('tokens.revoke', { id })
  }

  return {
    remote: () => admin('remote.get'),
    setRemote: (change) => queued(() => setRemote(change)),
    lanShare: () => admin('lanShare.get'),
    setLanShare: (enabled) => queued(() => setLanShare(enabled)),
    async pair({ ttlDays, ...who }: PairRequest) {
      const [request] = parseArgs(ADMIN_CALLS['pair.start'], [{ ...who, ttlMs: ttlMs(ttlDays) }])
      const what = 'role' in request ? `${ROLE_WORDS[request.role]}，可以${allowed(ROLES[request.role])}` : `可以${allowed(request.scopes)}`
      const detail = `配对码 5 分钟内有效，仅限一次。用它连接的设备${what}，${lasting(ttlDays)}。`
      if (!(await confirm('允许一台新设备连接？', detail, '生成配对码'))) return null
      return admin('pair.start', request)
    },
    async createToken(asked) {
      const request = agentTokenRequest(ADMIN_CALLS['tokens.create'], asked)
      if (!(await confirmAgentToken(window(), request))) return null
      // The principal stays here: the page lists tokens with `devices`, and needs only what it shows this once.
      const { token, mcp } = await admin('tokens.create', request)
      return { token, ...(mcp && { mcp: appImage ? { ...mcp, command: appImage, args: [] } : mcp }) }
    },
    async raiseToken(id) {
      const token = (await admin('tokens.list')).find((t) => t.id === id && t.kind === 'agent')
      if (!token) throw new Error('没有这个访问令牌')
      if (!(await confirmRaise(window(), token))) return false
      await admin('tokens.raise', { id })
      return true
    },
    async letLoose(asked) {
      const [request] = parseArgs(ADMIN_CALLS['agents.letLoose'], [asked])
      const agents = (await admin('tokens.list')).filter(({ kind }) => kind === 'agent')
      if (!(await confirmLetLoose(window(), agentName(request.agent, agents), request))) return false
      await admin('agents.letLoose', request)
      return true
    },
    agentConnections: () => queued(async () => ({ codex: await connection('codex'), 'claude-code': await connection('claude-code') })),
    disconnectAgent: (client) =>
      queued(async () => {
        const agent = clientName(client)
        const config = await agentConfigPath({ client, ...computer })
        if (!(await confirm(`断开 ${agent}？`, `撤销为 ${shown(config)} 接入时发出的访问令牌。配置和 Skill 会保留。`, '断开'))) return false
        await revoke(config)
        return true
      }),
    removeAgent: ({ client, skills }) =>
      queued(async () => {
        const agent = clientName(client)
        if (typeof skills !== 'boolean') throw new Error('请选择是否同时移除 Skill')
        const result = await removeAgent({
          ...computer,
          client,
          skills,
          revoke,
          confirm(plan) {
            const detail = [
              plan.found
                ? `从 ${shown(plan.config)} 移除 PiCreation 的 MCP 连接。`
                : `在 ${shown(plan.config)} 中没有找到 PiCreation 连接。`,
              '撤销为这个配置接入时发出的访问令牌。',
              skills ? `同时移除 ${shown(plan.skills)} 中未修改的 PiCreation Skill，保留你改过的。` : '保留所有 Skill。',
              ...(plan.backup ? [`保留备份：${shown(plan.backup)}`] : []),
            ]
            return confirm(`移除 ${agent} 的 PiCreation 连接？`, detail.join('\n\n'), '移除')
          },
        })
        if (result.state === 'conflict') return { ...result, path: shown(result.path) }
        if (result.state === 'removed' && result.backup) return { ...result, backup: shown(result.backup) }
        return result
      }),
    installAgent: ({ client, ...grant }) =>
      queued(async () => {
        const agent = clientName(client)
        const asked = { ...grant, name: agent, kind: 'agent', ttlDays: null } as const
        const request = agentTokenRequest(ADMIN_CALLS['tokens.create'], asked)
        const result = await installAgent({
          client,
          ...computer,
          confirm({ config, found, copy, skills, count }) {
            const kept = copy?.since
              ? `已有备份 ${shown(copy.path)}（${copy.since.toLocaleDateString('zh-CN')}），不会覆盖。`
              : copy
                ? `原文件先备份到 ${shown(copy.path)}。`
                : ''
            const detail = [
              found
                ? `写入 ${shown(config)}：添加 PiCreation 的 MCP 连接，已有的 PiCreation 连接会更新。${kept}`
                : `没有找到 ${agent} 的配置，将新建 ${shown(config)}，写入 PiCreation 的 MCP 连接。`,
              `安装 ${count} 个 Skill 到 ${shown(skills)}，你改过的 Skill 会保留。`,
              ...grants(request, `${agent} 会得到一个访问令牌，`),
            ].join('\n\n')
            return confirm(`安装到 ${agent}？`, detail, '安装')
          },
          async connect(config) {
            const { principal, token, mcp } = await admin('tokens.create', request, config)
            return {
              // The CLI serves the kernel this shell starts, and then the answer always says where.
              url: mcp!.url,
              token,
              undo: () => admin('tokens.revoke', { id: principal.id }),
              done: (replaced) => admin('tokens.installed', { id: principal.id, replaced }),
            }
          },
        })
        return result.state === 'conflict' ? { ...result, path: shown(result.path) } : result
      }),
  }
}
