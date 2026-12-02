/**
 * 外部 Agent: the tokens MCP clients such as Claude Code act on the canvas with, what each may do, and the configs to
 * paste into a client. The page lists and revokes them; only the shell makes one, after a native confirmation no script
 * can answer, so page code cannot hand itself a token. In a browser the section gives the CLI's command instead.
 */
import { useCallback, useEffect, useState } from 'react'
import type { McpLaunch } from '@picreation/kernel/shared/admin'
import type { Principal, Scope } from '@picreation/kernel/shared/auth'
import { money } from '@picreation/kernel/shared/image'
import type { LocalPort, Shell } from '../../../shared/shell'
import * as act from '../../actions'
import { download } from '../../actions/files'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Close, IconButton } from '../../icons'
import { isEnter } from '../../keys'
import { shell } from '../../shell'
import { toast } from '../../toast'
import { Chip } from '../../ui/labels'
import { PortTaken, useLocalPort } from './LocalConnection'
import { mcpConfig, type McpClient } from './mcpConfig'
import { Group, Row, typedAmount } from './primitives'
import { When } from './Remote'

/** The three tiers `/mcp` knows an agent's token by, each a set of scopes. */
const TIERS = [
  { value: 'view', label: '只看', scopes: ['view'], note: '只能查看画布和图片。' },
  { value: 'edit', label: '可以修改', scopes: ['view', 'edit'], note: '可以查看和修改画布；删除总要先问。' },
  { value: 'run', label: '可以花钱', scopes: ['view', 'edit', 'run'], note: '还可以生成图片和运行编辑步骤，可能产生费用。' },
] as const satisfies readonly { value: string; label: string; scopes: readonly Scope[]; note: string }[]

type Tier = (typeof TIERS)[number]

const CURRENCIES = [
  { value: 'CNY', label: 'CNY' },
  { value: 'USD', label: 'USD' },
]

const ALLOW = [
  { value: 'on', label: '允许' },
  { value: 'off', label: '不允许' },
]

/** What a token may do, a chip each: its tier, its allowance and whether its client may be asked. */
function Grant({ principal: { scopes, limits } }: { principal: Principal }) {
  const tier = TIERS.find((t) => t.scopes.length === scopes.length && t.scopes.every((s) => scopes.includes(s)))
  return (
    <>
      <Chip>{tier?.label ?? scopes.join('、')}</Chip>
      {limits?.allowance && <Chip>额度 {money(limits.allowance)}</Chip>}
      {limits?.elicit && <Chip>可在客户端确认</Chip>}
    </>
  )
}

export function ExternalAgents() {
  const [tokens, setTokens] = useState<Principal[]>([])
  const refresh = useCallback(() => void api.devices().then((all) => setTokens(all.filter((p) => p.kind === 'agent')), act.failed), [])
  useEffect(refresh, [refresh])
  return (
    <>
      {shell ? <NewToken security={shell.security} made={refresh} /> : <FromTheCommandLine />}
      <Group title="令牌" note="撤销后，Agent 的下一次调用即被拒绝，进行中的调用也会停止。">
        {tokens.length === 0 ? (
          <Row label="尚无令牌" note="创建的令牌列在这里，可以随时撤销。" />
        ) : (
          <ul className="library">
            {tokens.map((t) => (
              <li key={t.id} className="library-item">
                <div className="library-text">
                  <span className="library-name">
                    {t.name}
                    <Grant principal={t} />
                  </span>
                  <When principal={t} now={Date.now()} />
                </div>
                <IconButton label="撤销" small onClick={() => void api.revokeDevice(t.id).then(refresh, act.failed)}>
                  <Close size={16} />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </Group>
      <Group title="技能">
        <Row label="PiCreation 技能" note="通过 MCP 连接的客户端会自动读到它；把技能装成文件的客户端，下载后放进它的技能文件夹。">
          <button className="link" onClick={() => download('/skills/picreation/SKILL.md', 'SKILL.md')}>
            下载 SKILL.md
          </button>
        </Row>
      </Group>
    </>
  )
}

function FromTheCommandLine() {
  return (
    <Group title="新建令牌">
      <p className="settings-text">
        令牌只能在运行内核的电脑上创建：在那台电脑上打开 PiCreation，或在终端运行{' '}
        <code>
          picreation-kernel tokens create --data &lt;数据文件夹&gt; --name &lt;名字&gt; --kind agent --scopes view,edit --expires never
        </code>
        。只看用 <code>--scopes view</code>；可以花钱用 <code>--scopes view,edit,run</code>，可加 <code>--allowance 5CNY</code>
        。客户端在那台电脑上用 HTTP 连接内核的 <code>/mcp</code>，请求头带 <code>Authorization: Bearer &lt;令牌&gt;</code>
        ；只能启动程序的客户端运行 <code>picreation-kernel mcp --data &lt;数据文件夹&gt;</code>，令牌放在环境变量{' '}
        <code>PICREATION_MCP_TOKEN</code> 中。
      </p>
    </Group>
  )
}

function NewToken({ security, made }: { security: Shell['security']; made(): void }) {
  const [name, setName] = useState('')
  const [tier, setTier] = useState<Tier>(TIERS[1])
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState('CNY')
  const [elicit, setElicit] = useState(false)
  const [created, setCreated] = useState<{ name: string; token: string; mcp?: McpLaunch } | null>(null)

  // Kept in this component only, so the token is gone once the person is done or leaves the section.
  if (created) return <Created {...created} onDone={() => setCreated(null)} />

  const create = async () => {
    const allowance = tier.value === 'run' ? typedAmount(amount) : null
    if (allowance === undefined) return toast('额度需为大于 0 的数；留空则每次花钱都先问')
    const limits = { ...(allowance !== null && { allowance: { amount: allowance, currency } }), ...(elicit && { elicit }) }
    const answer = await security.createToken({
      name: name.trim(),
      kind: 'agent',
      scopes: [...tier.scopes],
      ttlDays: null,
      ...(Object.keys(limits).length > 0 && { limits }),
    })
    if (!answer) return
    made()
    setName('')
    setCreated({ name: name.trim(), ...answer })
  }
  const submit = () => void create().catch(act.failed)

  return (
    <Group title="新建令牌" note="每个 Agent 客户端用一个令牌，便于分别撤销。创建前会再次确认。">
      <Row label="名字" note="列表里用它区分令牌，例如客户端的名字。">
        <input
          className="pref-input"
          value={name}
          maxLength={64}
          placeholder="Claude Code"
          aria-label="令牌名字"
          onChange={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => isEnter(e) && submit()}
        />
      </Row>
      <Row label="权限" note={tier.note}>
        <Choice value={tier.value} options={[...TIERS]} onChange={(v) => setTier(TIERS.find((t) => t.value === v) ?? tier)} />
      </Row>
      {tier.value === 'run' && (
        <Row label="额度" note="额度内的花费不必先问，超出后每次都先问；留空则每次花钱都先问。只计入同币种的花费。">
          <input
            className="pref-input budget"
            value={amount}
            inputMode="decimal"
            placeholder="无"
            aria-label="额度"
            onChange={(e) => setAmount(e.currentTarget.value)}
          />
          <Choice value={currency} options={CURRENCIES} onChange={setCurrency} />
        </Row>
      )}
      <Row
        label="允许在 Agent 客户端里确认"
        note="没有打开 PiCreation 的页面时，要你确认的事改在 Agent 客户端里问你。密钥仍只能在这里输入。"
      >
        <Choice value={elicit ? 'on' : 'off'} options={ALLOW} onChange={(v) => setElicit(v === 'on')} />
      </Row>
      <Row label="令牌" note="创建后只显示一次。">
        <button className="link" onClick={submit}>
          创建令牌
        </button>
      </Row>
    </Group>
  )
}

/** Each client's config, in the form it reads; stdio last, for clients that only start programs. */
const CLIENTS = [
  { value: 'claude-code', label: 'Claude Code', config: 'Claude Code 命令', note: '在终端运行这条命令，所有项目都能使用。' },
  { value: 'cursor', label: 'Cursor', config: 'Cursor 配置', note: '合并进 ~/.cursor/mcp.json。' },
  { value: 'codex', label: 'Codex', config: 'Codex 配置', note: '加入 ~/.codex/config.toml。' },
  {
    value: 'stdio',
    label: '高级',
    config: 'stdio 配置',
    note: '适用于只能启动程序的客户端：客户端启动 PiCreation 的连接程序，由它转发到内核。没有移进「应用程序」文件夹的 macOS 应用每次打开时路径都会变，这份配置随之失效。',
  },
] as const satisfies readonly { value: McpClient; label: string; config: string; note: string }[]

type Client = (typeof CLIENTS)[number]

/** The token just made, shown this once, and the config that carries it for the client picked. */
function Created({ name, token, mcp, onDone }: { name: string; token: string; mcp?: McpLaunch; onDone(): void }) {
  const [client, setClient] = useState<Client>(CLIENTS[0])
  const [local] = useLocalPort()
  return (
    <Group title={`「${name}」的令牌`} note="令牌只显示这一次，点完成或离开这一页后无法再查看；遗失后撤销它，再新建一个。">
      <Copyable label="令牌" text={token} />
      {mcp && (
        <>
          <Row
            label="客户端"
            note="客户端通过「通用 › 本机连接」里的端口连接这台电脑上的 PiCreation，使用时 PiCreation 需要在运行。多人共用的电脑上请用「高级」，它不经过这个端口。"
          >
            <Choice value={client.value} options={[...CLIENTS]} onChange={(v) => setClient(CLIENTS.find((c) => c.value === v) ?? client)} />
          </Row>
          <Copyable label={client.config} note={client.note} text={mcpConfig(client.value, mcp, token)} />
          {client.value !== 'stdio' && <ConfigPort local={local} />}
        </>
      )}
      <Row label="已复制到客户端" note="点完成后，令牌不再显示。">
        <button className="link" onClick={onDone}>
          完成
        </button>
      </Row>
    </Group>
  )
}

/**
 * Shown under an HTTP config while the kernel listens elsewhere than it asked: the config carries this launch's port,
 * which stops working once the app is back on the port set, unless that port was just set to this one.
 */
export function ConfigPort({ local }: { local: LocalPort | null }) {
  if (!local || local.listening === local.asked || local.listening === local.port) return null
  return (
    <Row
      label="端口"
      note={`这份配置用的是这次临时换到的 ${local.listening}。下次打开应用回到 ${local.port} 后，要把配置里的 ${local.listening} 改成 ${local.port}；「高级」里的配置不受端口影响。`}
      detail={<PortTaken local={local} />}
    />
  )
}

function Copyable({ label, note, text }: { label: string; note?: string; text: string }) {
  const copy = () => void navigator.clipboard.writeText(text).then(() => toast(`已复制${label}`), act.failed)
  return (
    <Row label={label} note={note} detail={<pre className="mcp-config">{text}</pre>}>
      <button className="link" onClick={copy}>
        复制
      </button>
    </Row>
  )
}
