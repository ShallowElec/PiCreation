/**
 * 外部 Agent: the tokens MCP clients such as Claude Code act on the canvas with, what each may do, and the configs to
 * paste into a client. The page lists and revokes them; on this machine only the shell makes one, after a native
 * confirmation no script can answer, so page code cannot hand itself a token, or installs into a coding agent with one
 * the page never sees; in a browser the section gives the CLI's command instead. On a server the tokens are the
 * person's own, kept by the gateway, and reach their own projects there; most people reach it from a browser alone, so
 * a page with no shell that makes one asks the gateway itself, after a confirmation in the page, for a token the gateway
 * bounds (`PAGE_TOKEN_DAYS`, an allowance) and tells the person's other devices of.
 */
import { useCallback, useEffect, useState } from 'react'
import type { McpLaunch } from '@picreation/kernel/shared/admin'
import type { Principal, Scope } from '@picreation/kernel/shared/auth'
import { PAGE_TOKEN_DAYS, type AgentMcp, type AgentTokenInfo } from '@picreation/kernel/shared/gateway'
import { money } from '@picreation/kernel/shared/image'
import {
  AGENT_CLIENTS,
  AGENT_SKILLS,
  SERVER_TOKENS_VERSION,
  type AgentClient,
  type AgentConflict,
  type AgentInstallRequest,
  type AgentSkill,
  type AgentTokenRequest,
  type LocalPort,
  type Shell,
} from '../../../shared/shell'
import * as act from '../../actions'
import { download } from '../../actions/files'
import { api } from '../../bridge'
import { Choice, Chip as MenuChip, MenuItem } from '../../canvas/controls'
import { gateway, onGateway, onGatewayOpen, pageProject, selfSigned } from '../../gateway'
import { IconButton, Revoke } from '../../icons'
import { loopback } from '../LanShare'
import { isEnter } from '../../keys'
import { useStay } from '../../modal'
import { useBackTo } from '../../places/stepIn'
import { serverShell, shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip } from '../../ui/labels'
import { PortTaken, useLocalPort } from './LocalConnection'
import { httpConfig, mcpConfig, projectServer, type HttpClient, type McpClient } from './mcpConfig'
import { Group, Row, typedAmount } from './primitives'
import { SCOPE_LABELS, When } from './Remote'
import { SettingsText } from './sections'
import type { SettingId } from './settingsIndex'

/** How far a token reaches, each a set of scopes; what it does there it is held to by its mode. */
const TIERS = [
  { value: 'view', label: '仅查看', scopes: ['view'], note: '只能查看画布和图片。' },
  { value: 'edit', label: '可编辑', scopes: ['view', 'edit'], note: '可以查看和修改画布。' },
  { value: 'run', label: '可生成', scopes: ['view', 'edit', 'run'], note: '还可以生成图片和运行编辑步骤，可能产生费用。' },
  { value: 'all', label: '全部', scopes: ['view', 'edit', 'run', 'own', 'admin'], note: '还可以改设置，管理插件、引擎、模型和机器。' },
] as const satisfies readonly { value: string; label: string; scopes: readonly Scope[]; note: string }[]

type Tier = (typeof TIERS)[number] | { value: 'custom'; label: string; scopes: Scope[]; note: string }

/** The terms a token made on a server's page may hold for, the longest the gateway takes first. */
const PAGE_EXPIRIES = [PAGE_TOKEN_DAYS, 7, 1].map((days) => ({ value: String(days), label: `${days} 天` }))
const DAY_MS = 24 * 60 * 60 * 1000

const CURRENCIES = [
  { value: 'CNY', label: 'CNY' },
  { value: 'USD', label: 'USD' },
]

const SKILL_TITLES: Record<AgentSkill, string> = {
  picreation: 'PiCreation 基础操作',
  'picreation-scene-draft': '场景起草',
  'picreation-shot-list': '文字分镜',
  'picreation-continuity': '连续性检查',
}

/** A token as the list shows it: the kernel's own (`Principal`) or, on a server, one the gateway keeps (`AgentTokenInfo`). */
export type ListedToken = Pick<Principal, 'id' | 'name' | 'scopes' | 'limits' | 'lastUsedAt' | 'expiresAt'>

/** A server's agent token as the list shows it. */
export const listedToken = ({ lastSeen, ...token }: AgentTokenInfo): ListedToken => ({
  ...token,
  ...(lastSeen !== undefined && { lastUsedAt: lastSeen }),
})

/** What a token may do, a chip each: its tier and its allowance. */
function Grant({ token: { scopes, limits } }: { token: Pick<ListedToken, 'scopes' | 'limits'> }) {
  return (
    <>
      <Chip>{agentAccessLabel(scopes)}</Chip>
      {limits?.allowance && <Chip>每个项目额度 {money(limits.allowance)}</Chip>}
    </>
  )
}

/** Where the section's tokens are kept: by this machine's kernel, or on a server by its gateway. */
const KEPT = {
  local: {
    list: () => api.devices().then((all): ListedToken[] => all.filter((p) => p.kind === 'agent')),
    revoke: (id: string) => api.revokeDevice(id),
  },
  server: {
    list: () => gateway['agentTokens.list'](null).then((tokens) => tokens.map(listedToken)),
    revoke: (id: string) => gateway['agentTokens.revoke'](id),
  },
}

/** The current-account Agent principals the settings page lists. MCP has no online session state. */
export const listAgentTokens = (onServer: boolean): Promise<ListedToken[]> => KEPT[onServer ? 'server' : 'local'].list()

/** The short permission name used in both settings and creative-project summaries. */
export const agentAccessLabel = (scopes: readonly Scope[]): string => {
  // A member's 全部 is what a member may, which is not the machine's.
  const held = scopes.includes('own') ? [...new Set<Scope>([...scopes, 'admin'])] : scopes
  const tier = TIERS.find((item) => item.scopes.length === held.length && item.scopes.every((scope) => held.includes(scope)))
  return tier?.label ?? '自定义权限'
}

export function ExternalAgents({ store }: { store: Store }) {
  const kept = KEPT[useStore(store, (s) => (s.server ? 'server' : 'local'))]
  const [tokens, setTokens] = useState<ListedToken[]>([])
  const own = useStore(store, (s) => s.principal.account)
  const refresh = useCallback(() => void listAgentTokens(kept === KEPT.server).then(setTokens, act.failed), [kept])
  // A token is used from another window, the agent client's, so the list reads again as the person comes back to this
  // one, and says when each was last used; the section shown again reads anew as it mounts.
  useEffect(() => {
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  // On a server, tokens are made, revoked and used from the person's other devices and the owner's page too: the
  // gateway tells of each, and what it told while its stream was down is read again when it is back.
  useEffect(() => {
    if (kept !== KEPT.server) return
    const stops = [
      onGateway('agentTokens', (news) => news.account === own && setTokens(news.tokens.map(listedToken))),
      onGatewayOpen(refresh),
    ]
    return () => stops.forEach((stop) => stop())
  }, [kept, own, refresh])
  return (
    <>
      {/* Where the settings search leads to the making of a token and to those given out (settingsIndex.ts). */}
      <div data-setting={'agentTokenNew' satisfies SettingId}>
        <Making store={store} onServer={kept === KEPT.server} tokens={tokens} made={refresh} />
      </div>
      <div data-setting={'agentTokens' satisfies SettingId}>
        <Group title="已发出的令牌" note="撤销后，Agent 的下一次调用即被拒绝，进行中的调用也会停止。">
          {tokens.length === 0 ? (
            <Row label="尚无访问令牌" note="创建的访问令牌列在这里，可以随时撤销。" />
          ) : (
            <TokenList tokens={tokens} revoke={(id) => void kept.revoke(id).catch(act.failed).then(refresh)} />
          )}
        </Group>
      </div>
      <Skills />
    </>
  )
}

/** The skills the app ships, for an agent set up by hand: each its whole folder, or in a browser a zip of it. */
function Skills() {
  const save = async (skill: AgentSkill) => {
    if (!shell) return download(`skills/${skill}.zip`, `${skill}.zip`)
    const result = await shell.saveSkill(skill)
    if (result.state === 'conflict') toast(STOPPED[result.kind](result.path))
    if (result.state === 'installed') toast(result.kept.length > 0 ? keptSkills(result.kept, '保存') : '已保存 Skill')
  }
  const [into, action] = shell ? ['放进', '保存'] : ['解压到', '下载']
  return (
    <Group title="Skill" note={`${into} Agent 的 skills 文件夹即可使用；支持 MCP Skills 扩展的客户端无需安装。`}>
      {AGENT_SKILLS.map((skill) => (
        <Row key={skill} label={SKILL_TITLES[skill]} detail={skill}>
          <button aria-label={`${action}「${SKILL_TITLES[skill]}」`} className="link" onClick={() => void save(skill).catch(act.failed)}>
            {shell ? `${action}…` : action}
          </button>
        </Row>
      ))}
    </Group>
  )
}

/** Tokens given out, each with what it may do, when it was last used and until when it holds, and 撤销, asked again in its row. */
export function TokenList({ tokens, revoke }: { tokens: ListedToken[]; revoke(id: string): void }) {
  const [revoking, setRevoking] = useState<string | null>(null)
  return (
    <ul className="library">
      {tokens.map((t) => (
        <li key={t.id} className="library-item">
          <div className="library-text">
            <span className="library-name">
              {t.name}
              <Grant token={t} />
            </span>
            <When principal={t} now={Date.now()} />
          </div>
          {revoking === t.id ? (
            <span className="links">
              <button
                className="link bad"
                onClick={() => {
                  setRevoking(null)
                  revoke(t.id)
                }}
              >
                确认撤销
              </button>
              <button className="link quiet-link" onClick={() => setRevoking(null)}>
                取消
              </button>
            </span>
          ) : (
            <IconButton label="撤销" small onClick={() => setRevoking(t.id)}>
              <Revoke />
            </IconButton>
          )}
        </li>
      ))}
    </ul>
  )
}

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

/**
 * Making a token where the page is: through the shell of the desktop app's window, on this machine's kernel or on a
 * server, after its native confirmation; on a server with no such shell, from the page after a confirmation in it; in a
 * browser on this machine's kernel, the CLI's command.
 */
function Making({ store, onServer, tokens, made }: { store: Store; onServer: boolean; tokens: readonly ListedToken[]; made(): void }) {
  if (onServer) {
    // A server's page may be newer than the desktop app it opens in, whose shell then cannot make one.
    if (!serverShell || serverShell.version < SERVER_TOKENS_VERSION)
      return <NewToken store={store} create={fromPage} tokens={tokens} made={made} inPage />
    const { createToken } = serverShell
    const create = async (request: AgentTokenRequest): Promise<Made | null> => {
      const answer = await createToken(request)
      return answer && { id: answer.info.id, token: answer.token, reach: { server: answer.mcp } }
    }
    return <NewToken store={store} create={create} tokens={tokens} made={made} />
  }
  if (!shell) return <FromTheCommandLine />
  const { createToken, installAgent } = shell.security
  const create = async (request: AgentTokenRequest): Promise<Made | null> => {
    const answer = await createToken(request)
    return answer && { token: answer.token, ...(answer.mcp && { reach: { local: answer.mcp } }) }
  }
  return <NewToken store={store} create={create} install={installAgent} tokens={tokens} made={made} />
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
 * its own, or a name for one to set a client up with by hand. `inPage`, the page confirms it itself, as the gateway that
 * makes it takes it from a page only for `PAGE_TOKEN_DAYS` at most, when it may run with an allowance, and never one
 * that asks its client.
 */
function NewToken({
  store,
  create: make,
  install,
  tokens,
  made,
  inPage = false,
}: {
  store: Store
  create(request: AgentTokenRequest): Promise<Made | null>
  install?: Shell['security']['installAgent']
  tokens: readonly ListedToken[]
  made(): void
  inPage?: boolean
}) {
  const [name, setName] = useState('')
  const [tier, setTier] = useState<Tier>(TIERS[3])
  const [custom, setCustom] = useState<Tier>()
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState('CNY')
  const [days, setDays] = useState(inPage ? String(PAGE_TOKEN_DAYS) : '')
  const [asking, setAsking] = useState<AgentTokenRequest | null>(null)
  const [created, setCreated] = useState<(Made & { name: string }) | null>(null)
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
    const choice: Tier = preset ?? { value: 'custom', label: '自定义', scopes, note: scopes.map((s) => SCOPE_LABELS[s]).join('、') }
    setCustom(preset ? undefined : choice)
    setTier(choice)
    setName(draft.name)
    const cap = draft.limits?.allowance
    setAmount(cap ? String(cap.amount) : '')
    setCurrency(cap ? (CURRENCIES.find((c) => c.value === cap.currency)?.value ?? '') : 'CNY')
    const term = draft.ttlMs === null ? null : draft.ttlMs / DAY_MS
    if (term === null) setDays(inPage ? String(PAGE_TOKEN_DAYS) : '')
    else if (!Number.isInteger(term)) setDays('choose')
    else setDays(String(inPage ? Math.min(term, PAGE_TOKEN_DAYS) : term))
  }, [draft, inPage, store])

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
    return <ConfirmToken request={asking} onCreate={() => finish(asking).then(() => setAsking(null))} onCancel={() => setAsking(null)} />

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
  const create = async () => {
    const grants = granted()
    if (!grants) return
    const request: AgentTokenRequest = { name: name.trim(), kind: 'agent', ttlDays: days ? Number(days) : null, ...grants }
    if (inPage) return setAsking(request)
    await finish(request)
  }
  // The kernel refuses a token without a name, which would only be said after the native confirmation, and the gateway
  // a page's token that may run without an allowance, so there one not above 0 is no more left empty than a blank one.
  // Greyed with a tip rather than `disabled`, which would keep the tip that says why from the pointer and the keyboard.
  const unfunded = inPage && runs && !allowance ? (allowance === null ? '先填写额度' : '额度需大于 0') : undefined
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
    <Group title="新建访问令牌" note="每个 Agent 客户端用一个访问令牌，便于分别撤销。创建前会再次确认。">
      <Row label="权限" note={tier.note}>
        <Choice value={tier.value} options={tiers} onChange={(v) => setTier(tiers.find((t) => t.value === v) ?? tier)} />
      </Row>
      {runs && (
        <Row
          label="每个项目额度"
          note={inPage ? '额度内的花费直接执行，超出先询问；在浏览器里创建时必填。' : '额度内的花费直接执行，超出先询问；留空则每次询问。'}
        >
          <input
            className="pref-input budget"
            value={amount}
            inputMode="decimal"
            placeholder="无"
            aria-label="每个项目额度"
            aria-invalid={unfunded ? true : undefined}
            onChange={(e) => setAmount(e.currentTarget.value)}
          />
          <Choice value={currency} options={CURRENCIES} onChange={setCurrency} />
        </Row>
      )}
      {(inPage || days) && (
        <Row
          label="有效期"
          note={
            days === 'choose'
              ? '请按天选择有效期。'
              : inPage
                ? `在浏览器里创建的访问令牌最长 ${PAGE_TOKEN_DAYS} 天有效，到期后需新建。`
                : undefined
          }
        >
          <Choice value={days} options={terms} onChange={setDays} />
        </Row>
      )}
      {install && <Install install={install} granted={granted} made={made} />}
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

/** What stopped an install into `agent`, or a skill being saved by hand, with nothing changed, and the one thing that helps. */
const STOPPED: Record<AgentConflict, (path: string, agent?: string) => string> = {
  taken: (path) => `${path} 里已有名为 picreation 的连接，未改动。删除它后重试`,
  manual: (path) => `无法在 ${path} 里自动添加连接，未改动。新建访问令牌后手动添加`,
  // By hand it may be anything of the person's, such as the folder of their projects, which is not to be moved.
  occupied: (path, agent) => `${path} 已存在，但不是 Skill，未改动。${agent ? '移走它后重试' : '换个位置保存'}`,
  unreadable: (path) => `无法解析 ${path}，未改动。修正格式后重试`,
  link: (path) => `${path} 是失效的链接，未改动。修复链接后重试`,
  busy: (path, agent = 'Agent') => `${path} 一直在变化，未改动。退出 ${agent} 后重试`,
  denied: (path) => `无法写入 ${path}，未改动。检查路径和权限后重试`,
}

/** Not that the person changed them: they may have put an older version there by hand. */
const keptSkills = (kept: string[], action: '安装' | '保存') =>
  `Skill「${kept.join('」「')}」与应用版本不同，已保留。删除后重新${action}可更新`

/** Installs into a coding agent on this computer with what the form grants, and says how it went and what comes next. */
function Install({ install, granted, made }: { install: Shell['security']['installAgent']; granted(): Grants | undefined; made(): void }) {
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null)
  // The native dialog takes a moment to come up, and a second press would only wait behind it.
  const [installing, setInstalling] = useState(false)
  const [local] = useLocalPort()
  const start = async (client: AgentClient) => {
    const grants = granted()
    if (!grants || installing) return
    setInstalling(true)
    setSaid(null)
    try {
      const result = await install({ client, ...grants })
      const agent = AGENT_CLIENTS[client]
      if (result.state === 'conflict') setSaid({ text: STOPPED[result.kind](result.path, agent), bad: true })
      if (result.state !== 'installed') return
      const kept = result.kept.length > 0 ? `。${keptSkills(result.kept, '安装')}` : ''
      const old = result.unrevoked ? '。旧访问令牌撤销失败，请在「已发出的令牌」中撤销' : ''
      setSaid({ text: `已安装，重启 ${agent} 后生效${kept}${old}`, bad: result.unrevoked })
      made()
    } finally {
      setInstalling(false)
    }
  }
  return (
    <>
      <Row
        label="一键安装"
        note={`添加 MCP 连接和 ${AGENT_SKILLS.length} 个 Skill，使用时需保持 PiCreation 运行。`}
        detail={
          said && (
            <small role="status" className={said.bad ? 'bad' : undefined}>
              {said.text}
            </small>
          )
        }
      >
        {(Object.keys(AGENT_CLIENTS) as AgentClient[]).map((client) => (
          <button
            key={client}
            className={installing ? 'link unavailable' : 'link'}
            aria-disabled={installing ? 'true' : undefined}
            onClick={() => void start(client).catch(act.failed)}
          >
            {`安装到 ${AGENT_CLIENTS[client]}`}
          </button>
        ))}
      </Row>
      <ConfigPort local={local} />
    </>
  )
}

/**
 * A token the page is about to ask the gateway for, said back as it will be made: what it may do, for how long, and
 * that the person's other devices will hear of it. Only 创建 makes it.
 */
function ConfirmToken({ request, onCreate, onCancel }: { request: AgentTokenRequest; onCreate(): Promise<void>; onCancel(): void }) {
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
        <Grant token={request} />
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
  // 返回, 设置's section list and search, or the ✦ row.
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
