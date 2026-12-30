/**
 * Making a token for an agent: the form, the installs into the coding agents of this computer, and the token shown once
 * with the config that carries it. How far a page may go there is said before anything is typed (`bounded`).
 */
import type { McpLaunch } from '@picreation/kernel/shared/admin'
import type { Scope } from '@picreation/kernel/shared/auth'
import { PAGE_TOKEN_DAYS, type AgentMcp, type MemberInfo } from '@picreation/kernel/shared/gateway'
import { useEffect, useState } from 'react'
import {
  AGENT_CLIENTS,
  AGENT_SKILLS,
  SERVER_TOKENS_VERSION,
  tokenSpending,
  type AgentClient,
  type AgentConnectionState,
  type AgentInstallRequest,
  type AgentRemoval,
  type AgentTokenRequest,
  type LocalPort,
  type Shell,
} from '../../../shared/shell'
import * as act from '../../actions'
import { useMarked } from '../../agent/marked'
import { Choice, Chip as MenuChip, MenuItem } from '../../canvas/controls'
import { gateway, pageProject, selfSigned } from '../../gateway'
import { isEnter } from '../../keys'
import { useStay } from '../../modal'
import { useBackTo } from '../../places/stepIn'
import { serverShell, shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Chip } from '../../ui/labels'
import { loopback } from '../LanShare'
import { Grant, keptSkills, STOPPED, TIERS, type ListedToken, type Tier } from './agentTokens'
import { PortTaken, useLocalPort } from './LocalConnection'
import { httpConfig, mcpConfig, projectServer, type HttpClient, type McpClient } from './mcpConfig'
import { Group, Row, typedAmount } from './primitives'
import { SCOPE_LABELS } from './Remote'
import { SettingsText } from './sections'

type TierChoice = Tier | { value: 'custom'; label: string; scopes: Scope[]; note: string }

/** The terms a token made on a server's page may hold for, the longest the gateway takes first. */
const PAGE_EXPIRIES = [PAGE_TOKEN_DAYS, 7, 1].map((days) => ({ value: String(days), label: `${days} 天` }))
const DAY_MS = 24 * 60 * 60 * 1000

const CURRENCIES = [
  { value: 'CNY', label: 'CNY' },
  { value: 'USD', label: 'USD' },
]

/** How what a token just made reaches PiCreation: this machine's kernel as launched, or the person's projects on a server. */
type Reach = { local: McpLaunch } | { server: AgentMcp }

/** A token just made, shown this once; `id` is the list's for it, where a server's gateway keeps it. */
interface Made {
  id?: string
  token: string
  reach?: Reach
}

/** A token the page asks a server's gateway for itself, once the person confirmed it in the page. */
async function fromPage({ ttlDays, ...request }: AgentTokenRequest): Promise<Made> {
  const answer = await gateway['agentTokens.create']({ ...request, ttlMs: ttlDays === null ? null : ttlDays * DAY_MS })
  return { id: answer.info.id, token: answer.token, reach: { server: answer.mcp } }
}

export type Connections = Record<AgentClient, AgentConnectionState> | 'loading' | 'failed'
type Installation = { security: Shell['security']; connections?: Connections }

/**
 * Making a token where the page is: through the shell of the desktop app's window, on this machine's kernel or on a
 * server, after its native confirmation; on a server with no such shell, from the page after a confirmation in it; in a
 * browser on this machine's kernel, the CLI's command.
 */
export function Making({
  store,
  onServer,
  tokens,
  made,
  connections,
}: {
  store: Store
  onServer: boolean
  tokens: readonly ListedToken[]
  made(): void
  connections?: Connections
}) {
  const marked = useMarked()
  if (onServer) {
    // A server's page may be newer than the desktop app it opens in, whose shell then cannot make one.
    if (!serverShell || serverShell.version < SERVER_TOKENS_VERSION)
      return <NewToken store={store} create={fromPage} tokens={tokens} made={made} bounded="browser" />
    const { createToken } = serverShell
    const create = async (request: AgentTokenRequest): Promise<Made | null> => {
      const answer = await createToken(request)
      return answer && { id: answer.info.id, token: answer.token, reach: { server: answer.mcp } }
    }
    return <NewToken store={store} create={create} tokens={tokens} made={made} bounded={marked ? undefined : 'desktop'} />
  }
  if (!shell) return <FromTheCommandLine />
  const { createToken, installAgent } = shell.security
  const create = async (request: AgentTokenRequest): Promise<Made | null> => {
    const answer = await createToken(request)
    return answer && { token: answer.token, ...(answer.mcp && { reach: { local: answer.mcp } }) }
  }
  const install = typeof installAgent === 'function' ? { security: shell.security, connections } : undefined
  return <NewToken store={store} create={create} install={install} tokens={tokens} made={made} />
}

function FromTheCommandLine() {
  return (
    <Group title="新建访问令牌">
      <p className="settings-text">
        访问令牌只能在运行 PiCreation 的电脑上创建：在那台电脑上打开 PiCreation，或在终端运行{' '}
        <code>
          picreation-kernel tokens create --data &lt;数据文件夹&gt; --name &lt;名字&gt; --kind agent --scopes view,edit,run,own,admin
          --expires never
        </code>
        。仅查看用 <code>--scopes view</code>，可编辑用 <code>--scopes view,edit</code>，可生成用 <code>--scopes view,edit,run</code>，可加{' '}
        <code>--allowance 5CNY</code> 设每个项目的额度。客户端在那台电脑上用 HTTP 连接 PiCreation 的 <code>/mcp</code>，请求头带{' '}
        <code>Authorization: Bearer &lt;令牌&gt;</code>
        ；只能启动程序的客户端运行 <code>picreation-kernel mcp --data &lt;数据文件夹&gt;</code>，令牌放在环境变量{' '}
        <code>PICREATION_MCP_TOKEN</code> 中。
      </p>
    </Group>
  )
}

/**
 * The form a token is made with: what it may do, then `install` for a coding agent on this computer, which gets one of
 * its own, or a name for one to set a client up with by hand. `bounded`, as in a browser and in a desktop app the server
 * has not marked, the gateway takes a token for `PAGE_TOKEN_DAYS` at most and one that may run only with an allowance; in
 * a browser the page confirms it itself too.
 */
function NewToken({
  store,
  create: make,
  install,
  tokens,
  made,
  bounded,
}: {
  store: Store
  create(request: AgentTokenRequest): Promise<Made | null>
  install?: Installation
  tokens: readonly ListedToken[]
  made(): void
  bounded?: 'browser' | 'desktop' | undefined
}) {
  const [name, setName] = useState('')
  const [tier, setTier] = useState<TierChoice>(TIERS[3])
  const [custom, setCustom] = useState<TierChoice>()
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState('CNY')
  const [term, setTerm] = useState('')
  const [asking, setAsking] = useState<AgentTokenRequest | null>(null)
  const [created, setCreated] = useState<(Made & { name: string }) | null>(null)
  const role = store.state.server?.role ?? 'owner'
  const draft = useStore(store, (s) => s.place.form)
  useEffect(() => {
    if (draft?.kind !== 'token') return
    const { form, ...place } = store.state.place
    if (form !== draft) return
    store.set({ place })
    // A custom grant must never become the form's default 全部, nor a short term become permanent.
    const own = store.state.principal.scopes
    const scopes = [...new Set(draft.scopes)]
    const preset = TIERS.find((t) => {
      const granted = t.scopes.filter((s) => own.includes(s))
      return granted.length === scopes.length && granted.every((s) => scopes.includes(s))
    })
    const choice: TierChoice = preset ?? { value: 'custom', label: '自定义', scopes, note: scopes.map((s) => SCOPE_LABELS[s]).join('、') }
    setCustom(preset ? undefined : choice)
    setTier(choice)
    setName(draft.name)
    const cap = draft.limits?.allowance
    setAmount(cap ? String(cap.amount) : '')
    setCurrency(cap ? (CURRENCIES.find((c) => c.value === cap.currency)?.value ?? '') : 'CNY')
    const days = draft.ttlMs === null ? null : draft.ttlMs / DAY_MS
    setTerm(days === null ? '' : Number.isInteger(days) ? String(days) : 'choose')
  }, [draft, store])

  // Kept in this component only, so the token is gone once the person is done or leaves the section.
  if (created) return <Created store={store} {...created} tokens={tokens} onDone={() => setCreated(null)} />

  const finish = async (request: AgentTokenRequest) => {
    const answer = await make(request)
    if (!answer) return
    made()
    setName('')
    setCreated({ name: request.name, ...answer })
  }
  if (asking)
    return (
      <ConfirmToken
        request={asking}
        role={role}
        onCreate={() => finish(asking).then(() => setAsking(null))}
        onCancel={() => setAsking(null)}
      />
    )

  // Null when left empty, undefined when typed but not above 0.
  const runs = (tier.scopes as readonly Scope[]).includes('run')
  const allowance = runs ? typedAmount(amount) : null
  /** What the form lets a token do; undefined, said in a toast, while the allowance typed is none. */
  const granted = (): Grants | undefined => {
    if (allowance === undefined) return void toast('额度需大于 0，或留空')
    const own = store.state.principal.scopes
    return {
      scopes: tier.scopes.filter((scope) => own.includes(scope)),
      ...(allowance !== null && { limits: { allowance: { amount: allowance, currency } } }),
    }
  }
  // The server's mark can arrive after the form opens. Keep the requested term separate from the current limit.
  const days = bounded && (!term || Number(term) > PAGE_TOKEN_DAYS) ? String(PAGE_TOKEN_DAYS) : term
  const create = async () => {
    const grants = granted()
    if (!grants) return
    const request: AgentTokenRequest = { name: name.trim(), kind: 'agent', ttlDays: days ? Number(days) : null, ...grants }
    if (bounded === 'browser') return setAsking(request)
    await finish(request)
  }
  // The kernel refuses a token without a name, which would only be said after the native confirmation, and the gateway
  // a bounded token that may run without an allowance, so there one not above 0 is no more left empty than a blank one.
  // Greyed with a tip rather than `disabled`, which would keep the tip that says why from the pointer and the keyboard.
  const unfunded = bounded && runs && !allowance ? (allowance === null ? '先填写额度' : '额度需大于 0') : undefined
  const blocked = !name.trim() ? '先填写名称' : days === 'choose' ? '请选择有效期' : allowance && !currency ? '请选择币种' : unfunded
  const tiers = custom ? [...TIERS, custom] : [...TIERS]
  const terms =
    days && days !== 'choose' && !PAGE_EXPIRIES.some((t) => t.value === days)
      ? [...PAGE_EXPIRIES, { value: days, label: `${days} 天` }]
      : PAGE_EXPIRIES
  const submit = () => {
    if (!blocked) void create().catch(act.failed)
  }

  return (
    <Group
      title={install ? '本机一键接入与新建访问令牌' : '新建访问令牌'}
      note={
        install
          ? `一键安装会添加 MCP 连接和 ${AGENT_SKILLS.length} 个 Skill，使用时需保持 PiCreation 运行。手动创建的令牌需单独撤销。`
          : '每个 Agent 客户端用一个访问令牌，便于分别撤销。创建前会再次确认。'
      }
    >
      <Row label="权限" note={tier.value === 'all' && role === 'member' ? '还可以改个人设置，管理自己的项目和密钥。' : tier.note}>
        <Choice value={tier.value} options={tiers} onChange={(v) => setTier(tiers.find((t) => t.value === v) ?? tier)} />
      </Row>
      {runs && (
        <Row
          label="每个项目额度"
          note={`${bounded ? '必填。' : ''}${tokenSpending(bounded ? '超出额度再问' : '超出额度再问，留空则每个任务首次花钱先问你')}`}
        >
          <input
            className="pref-input budget"
            value={amount}
            inputMode="decimal"
            placeholder={bounded ? '例如 20' : '无'}
            aria-label="每个项目额度"
            aria-invalid={unfunded ? true : undefined}
            onChange={(e) => setAmount(e.currentTarget.value)}
          />
          <Choice value={currency} options={CURRENCIES} onChange={setCurrency} />
        </Row>
      )}
      {days && (
        <Row
          label="有效期"
          note={
            days === 'choose'
              ? '请按天选择有效期。'
              : bounded === 'browser'
                ? `在浏览器里创建的访问令牌最长 ${PAGE_TOKEN_DAYS} 天有效，到期后需新建。`
                : bounded === 'desktop'
                  ? `这台电脑加入时没有经桌面应用允许，创建的访问令牌最长 ${PAGE_TOKEN_DAYS} 天有效。移除这台设备后重新配对，可解除限制。`
                  : undefined
          }
        >
          <Choice value={days} options={terms} onChange={setTerm} />
        </Row>
      )}
      {install && <Install {...install} granted={granted} made={made} />}
      <Row label="名称" note="列表里用它区分访问令牌，例如客户端的名称。">
        <input
          className="pref-input"
          value={name}
          maxLength={64}
          placeholder="例如 Cursor"
          aria-label="令牌名称"
          onChange={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => isEnter(e) && submit()}
        />
      </Row>
      <Row label="访问令牌" note="创建后只显示一次。">
        <button
          className={blocked ? 'link unavailable' : 'link'}
          aria-disabled={blocked ? 'true' : undefined}
          aria-description={blocked}
          data-tip={blocked}
          onClick={submit}
        >
          创建访问令牌
        </button>
      </Row>
    </Group>
  )
}

/** What a token may do, as the form gives it. */
type Grants = Omit<AgentInstallRequest, 'client'>

const CONNECTION: Record<AgentConnectionState, string> = {
  connected: '已发出一键接入令牌。断开只撤销此令牌。',
  disconnected: '配置仍在，没有一键接入的令牌。',
  unrevoked: '撤销未保存。重启 PiCreation 后令牌可能仍可用，请重试断开。',
  absent: '未接入',
  conflict: '无法确认本机连接，请检查客户端配置。',
}

const OPERATIONS = { install: '安装', disconnect: '断开', remove: '移除' }
type Report = { text: string; bad?: boolean; backup?: string; state?: AgentConnectionState }

/** Only an install uses the form's grants. A native confirmation is the last step for all three operations. */
function Install({ security, connections, granted, made }: Installation & { granted(): Grants | undefined; made(): void }) {
  const [reports, setReports] = useState<Partial<Record<AgentClient, Report>>>({})
  const [removing, setRemoving] = useState<AgentRemoval>()
  const [busy, setBusy] = useState(false)
  const [local] = useLocalPort()
  const start = async (client: AgentClient, action: keyof typeof OPERATIONS) => {
    if (busy) return
    const agent = AGENT_CLIENTS[client]
    const say = (report: Report) => setReports((last) => ({ ...last, [client]: report }))
    setBusy(true)
    try {
      if (action === 'disconnect') {
        if (!(await security.disconnectAgent(client))) return
        say({ text: '已撤销一键接入的令牌，保留了配置和 Skill。', state: 'disconnected' })
      } else if (action === 'install') {
        const grants = granted()
        if (!grants) return
        const result = await security.installAgent({ client, ...grants })
        if (result.state === 'cancelled') return
        if (result.state === 'conflict') say({ text: STOPPED[result.kind](result.path, agent), bad: true })
        else {
          const kept = result.kept.length > 0 ? `。${keptSkills(result.kept, '安装')}` : ''
          const old = result.unrevoked ? '。旧访问令牌撤销失败，请在「已发出的令牌」中撤销' : ''
          say({ text: `已安装，重启 ${agent} 后生效${kept}${old}`, bad: result.unrevoked, state: 'connected' })
        }
      } else if (removing?.client === client) {
        const result = await security.removeAgent(removing)
        if (result.state === 'cancelled') return
        if (result.state === 'conflict') {
          const text =
            result.kind === 'taken' || result.kind === 'manual'
              ? `无法确认 ${result.path} 中的连接属于本机，未改动。请检查配置。`
              : result.kind === 'link'
                ? `无法安全修改链接 ${result.path}，未改动。${removing.skills ? '请保留 Skill 后重试。' : '请检查链接后重试。'}`
                : STOPPED[result.kind](result.path, agent)
          say({ text, bad: true })
        } else {
          const kept = result.kept.length ? `已保留 Skill「${result.kept.join('」「')}」。` : removing.skills ? '' : '已保留 Skill。'
          const pending = result.unrevoked ? '访问令牌撤销失败，请在「已发出的令牌」中撤销。' : ''
          say({ text: `已移除连接，重启 ${agent} 后生效。${kept}${pending}`, bad: result.unrevoked, backup: result.backup })
        }
      }
    } catch {
      // Never echo an IPC error that may include the client's configuration.
      say({ text: `${OPERATIONS[action]}未完成，请检查本机配置和访问令牌后重试。`, bad: true })
    } finally {
      setBusy(false)
      if (action === 'remove') setRemoving(undefined)
    }
    made()
  }
  return (
    <>
      {connections === 'loading' && <Row label="正在读取本机连接…" />}
      {connections === 'failed' && (
        <Row label="无法读取本机连接">
          <button className="link" aria-label="重新读取本机连接" onClick={made}>
            重新读取
          </button>
        </Row>
      )}
      {(Object.keys(AGENT_CLIENTS) as AgentClient[]).map((client) => {
        const agent = AGENT_CLIENTS[client]
        const last = reports[client]
        const unavailable = typeof connections === 'string'
        if (unavailable && !last) return null
        const state = unavailable ? undefined : connections?.[client]
        const issued = state === 'connected' || state === 'unrevoked'
        const installed = issued || state === 'disconnected'
        const choosing = installed && removing?.client === client
        const install = state === 'connected' ? '重新安装' : installed ? '重新接入' : '接入'
        const disconnect = state === 'unrevoked' ? '重试断开' : '断开'
        const report = !choosing && last && (last.bad || !state || !last.state || state === last.state) ? last : undefined
        const status = state === 'unrevoked' ? <span className="bad">{CONNECTION[state]}</span> : state && CONNECTION[state]
        const note = report && !report.bad && (state === 'absent' || state === 'disconnected') ? undefined : status
        return (
          <Row
            key={client}
            label={agent}
            note={choosing ? '移除本机 MCP 连接，保留备份和改过的 Skill。' : note}
            detail={
              report && (
                <div className="agent-feedback" role="status">
                  <small className={report.bad ? 'bad' : undefined}>{report.text}</small>
                  {report.backup && <small>备份：{report.backup}</small>}
                </div>
              )
            }
          >
            {!unavailable && !choosing && (
              <button
                className="link"
                disabled={busy}
                aria-label={state ? `${install} ${agent}` : `安装到 ${agent}`}
                onClick={() => void start(client, 'install')}
              >
                {state ? install : '安装'}
              </button>
            )}
            {issued && !choosing && (
              <button
                className="link"
                disabled={busy}
                aria-label={`${disconnect} ${agent}`}
                onClick={() => void start(client, 'disconnect')}
              >
                {disconnect}
              </button>
            )}
            {installed && (
              <button
                className="link quiet-link"
                disabled={busy}
                aria-expanded={choosing}
                aria-label={choosing ? `取消移除 ${agent}` : `移除 ${agent} 连接`}
                onClick={() => setRemoving(choosing ? undefined : { client, skills: false })}
              >
                {choosing ? '取消' : '移除…'}
              </button>
            )}
            {choosing && (
              <>
                <label className="agent-skill-switch">
                  <Switch
                    checked={removing.skills}
                    label="同时移除 Skill"
                    disabled={busy}
                    onChange={(skills) => setRemoving({ client, skills })}
                  />
                  同时移除 Skill
                </label>
                <button className="link bad" disabled={busy} aria-label={`继续移除 ${agent}`} onClick={() => void start(client, 'remove')}>
                  继续移除
                </button>
              </>
            )}
          </Row>
        )
      })}
      <ConfigPort local={local} />
    </>
  )
}

/**
 * A token the page is about to ask the gateway for, said back as it will be made: what it may do, for how long, and
 * that the person's other devices will hear of it. Only 创建 makes it.
 */
function ConfirmToken({
  request,
  role,
  onCreate,
  onCancel,
}: {
  request: AgentTokenRequest
  role: MemberInfo['role']
  onCreate(): Promise<void>
  onCancel(): void
}) {
  // A second click while the first is answered would make a second token.
  const [sending, setSending] = useState(false)
  const create = () => {
    if (sending) return
    setSending(true)
    void onCreate()
      .catch(act.failed)
      .finally(() => setSending(false))
  }
  return (
    <Group
      title={`创建访问令牌「${request.name}」`}
      note="持有它的 Agent 能以你的身份连接你在这台服务器上的项目，到期或撤销前一直有效；你的其他设备会收到通知。"
    >
      <Row label="权限">
        <Grant token={request} role={role} />
        {request.ttlDays !== null && <Chip>{request.ttlDays} 天有效</Chip>}
      </Row>
      <Row label="访问令牌" note="创建后只显示一次。">
        <span className="links">
          <button className="link" aria-disabled={sending ? 'true' : undefined} onClick={create}>
            创建
          </button>
          <button className="link quiet-link" onClick={onCancel}>
            取消
          </button>
        </span>
      </Row>
    </Group>
  )
}

/** Each client's config, in the form it reads; stdio last, for clients that only start programs. */
const HTTP_CLIENTS = [
  {
    value: 'claude-code',
    label: 'Claude Code',
    config: 'Claude Code 命令',
    note: '在终端运行这条命令，在任何文件夹打开 Claude Code 都能使用。',
  },
  { value: 'cursor', label: 'Cursor', config: 'Cursor 配置', note: '合并进 ~/.cursor/mcp.json。' },
  { value: 'codex', label: 'Codex', config: 'Codex 配置', note: '加入 ~/.codex/config.toml。' },
] as const satisfies readonly { value: HttpClient; label: string; config: string; note: string }[]

const CLIENTS = [
  ...HTTP_CLIENTS,
  {
    value: 'stdio',
    label: '高级',
    config: 'stdio 配置',
    note: '供只能启动程序的客户端和多人共用的电脑使用，不经过本机端口。macOS 应用未移入「应用程序」时路径会变，配置随之失效。',
  },
] as const satisfies readonly { value: McpClient; label: string; config: string; note: string }[]

type Client = (typeof CLIENTS)[number]
type HttpClientDef = (typeof HTTP_CLIENTS)[number]

/** The Claude Code command on a server adds the one project picked, under a name of its own, for every folder. */
const PROJECT_COMMAND = '在终端运行这条命令，在任何文件夹打开 Claude Code 都能连接这个项目。'

/**
 * The token just made, shown this once, and the config that carries it for the client picked; once the list has named
 * it and named it no more, revoked from another device or by the owner, that it is.
 */
function Created({ id, tokens, ...shown }: Made & { store: Store; name: string; tokens: readonly ListedToken[]; onDone(): void }) {
  const listed = id !== undefined && tokens.some((t) => t.id === id)
  // The list read before the token was made does not name it yet.
  const [seen, setSeen] = useState(false)
  if (listed && !seen) setSeen(true)
  if (!seen || listed) return <Shown {...shown} />
  return (
    <Group title={`「${shown.name}」的访问令牌`}>
      <Row label="已在其他设备撤销" note="这个访问令牌已失效，用它的配置无法再连接。">
        <button className="link" onClick={shown.onDone}>
          完成
        </button>
      </Row>
    </Group>
  )
}

function Shown({ store, name, token, reach, onDone }: Omit<Made, 'id'> & { store: Store; name: string; onDone(): void }) {
  // Leaving would throw away a token shown this once, which stays valid: only 完成 leaves it, not Escape, the place's
  // 返回, 设置's section list and search, or the sidebar.
  const keep = () => toast('访问令牌只显示这一次，复制后点「完成」')
  useBackTo('token-shown', keep)
  useStay(keep)
  return (
    <Group title={`「${name}」的访问令牌`} note="访问令牌只显示这一次，点完成或离开这一页后无法再查看；遗失后撤销它，再新建一个。">
      <Copyable label="访问令牌" text={token} />
      {reach &&
        ('server' in reach ? (
          <ServerConfig mcp={reach.server} token={token} />
        ) : (
          <LocalConfig store={store} mcp={reach.local} token={token} />
        ))}
      <Row label="已复制到客户端" note="点完成后，访问令牌不再显示。">
        <button className="link" onClick={onDone}>
          完成
        </button>
      </Row>
    </Group>
  )
}

/** The config for this machine's kernel, through its loopback port or, for 高级, its stdio proxy. */
function LocalConfig({ store, mcp, token }: { store: Store; mcp: McpLaunch; token: string }) {
  const [client, setClient] = useState<Client>(CLIENTS[0])
  const [local] = useLocalPort()
  return (
    <>
      <Row
        label="客户端"
        note={
          <SettingsText
            store={store}
            text="客户端经「设置 › 通用」中的本机端口连接，需保持 PiCreation 运行；多人共用的电脑上请用「高级」。"
          />
        }
      >
        <Choice value={client.value} options={[...CLIENTS]} onChange={(v) => setClient(CLIENTS.find((c) => c.value === v) ?? client)} />
      </Row>
      <Copyable label={client.config} note={client.note} text={mcpConfig(client.value, mcp, token)} />
      {client.value !== 'stdio' && <ConfigPort local={local} />}
    </>
  )
}

/**
 * The config for one of the person's own projects on the server, the one this page is of when it is theirs: an agent
 * token reaches each at its own address, over HTTP alone. A certificate the server made itself is named, as the client
 * must be told to trust it. A gateway on its machine's loopback (`--tls none`) is reached through SSH alone, and the
 * desktop app's own tunnel ends on another port and closes with the window, so the client's computer needs a tunnel of
 * its own on the gateway's port; without it the address is nothing, or another program that would get the token.
 */
function ServerConfig({ mcp, token }: { mcp: AgentMcp; token: string }) {
  const [client, setClient] = useState<HttpClientDef>(HTTP_CLIENTS[0])
  const [project, setProject] = useState(() => (mcp.projects.find((p) => p.id === pageProject()) ?? mcp.projects[0])?.id)
  const [fingerprint, setFingerprint] = useState<string | null>(null)
  useEffect(() => void selfSigned().then((shown) => setFingerprint(shown?.certificate ?? null), act.failed), [])
  const picked = mcp.projects.find((p) => p.id === project)
  if (!picked) return <Row label="项目" note="这台服务器上还没有你自己的项目；Agent 只能连接你自己的项目。" />
  const url = new URL(picked.path, mcp.origin ?? location.origin)
  return (
    <>
      <Row label="项目" note="Agent 只能连接你自己的项目，每个项目一个地址。">
        <MenuChip label={picked.name} title="Agent 连接的项目">
          {(close) =>
            mcp.projects.map((p) => (
              <MenuItem
                key={p.id}
                picked={p.id === picked.id}
                onPick={() => {
                  setProject(p.id)
                  close()
                }}
              >
                {p.name}
              </MenuItem>
            ))
          }
        </MenuChip>
      </Row>
      <Row
        label="客户端"
        note={fingerprint ? `服务器用的是自签证书（SHA-256 指纹 ${fingerprint}），客户端要先信任这张证书才能连接。` : undefined}
      >
        <Choice
          value={client.value}
          options={[...HTTP_CLIENTS]}
          onChange={(v) => setClient(HTTP_CLIENTS.find((c) => c.value === v) ?? client)}
        />
      </Row>
      <Copyable
        label={client.config}
        note={client.value === 'claude-code' ? PROJECT_COMMAND : client.note}
        text={httpConfig(client.value, { name: projectServer(picked), url: url.href }, token)}
      />
      {loopback(url.hostname) && (
        <Copyable
          label="SSH 隧道"
          note="这台服务器只能经 SSH 访问：先在 Agent 客户端所在的电脑上运行这条命令并保持连接，配置里的地址才连得上。"
          text={`ssh -N -L ${url.port}:127.0.0.1:${url.port} <服务器的 SSH 地址>`}
        />
      )}
    </>
  )
}

/**
 * Shown under an HTTP config, and where one is installed, while it carries a port of this launch alone: the next free one,
 * as the port set was taken, or the one before the person set another, which the next launch moves to.
 */
export function ConfigPort({ local }: { local: LocalPort | null }) {
  if (!local || local.listening === local.port) return null
  const { port, asked, listening } = local
  return (
    <Row
      label="端口"
      note={
        port === asked
          ? `配置里是临时端口 ${listening}，应用恢复 ${port} 后需重新安装或改回。`
          : `配置里是当前端口 ${listening}。重新打开应用后改用 ${port}，需重新安装或改成新端口。`
      }
      detail={<PortTaken local={local} />}
    />
  )
}

function Copyable({ label, note, text }: { label: string; note?: string; text: string }) {
  const copy = () => void navigator.clipboard.writeText(text).then(() => toast(`已复制 ${label}`), act.failed)
  return (
    <Row
      label={label}
      note={note}
      detail={
        <div className="copyable">
          <pre className="mcp-config">{text}</pre>
          <button className="link" onClick={copy}>
            复制
          </button>
        </div>
      }
    />
  )
}
