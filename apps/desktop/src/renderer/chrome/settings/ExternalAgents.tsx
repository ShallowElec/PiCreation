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
import { useStay } from '../../modal'
import { useBackTo } from '../../places/stepIn'
import { shell } from '../../shell'
import type { Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Chip } from '../../ui/labels'
import { PortTaken, useLocalPort } from './LocalConnection'
import { mcpConfig, type McpClient } from './mcpConfig'
import { Group, Row, typedAmount } from './primitives'
import { When } from './Remote'
import { SettingsText } from './sections'
import type { SettingId } from './settingsIndex'

/** The three tiers `/mcp` knows an agent's token by, each a set of scopes. */
const TIERS = [
  { value: 'view', label: '仅查看', scopes: ['view'], note: '只能查看画布和图片。' },
  { value: 'edit', label: '可编辑', scopes: ['view', 'edit'], note: '可以查看和修改画布；删除总要先问。' },
  { value: 'run', label: '可生成', scopes: ['view', 'edit', 'run'], note: '还可以生成图片和运行编辑步骤，可能产生费用。' },
] as const satisfies readonly { value: string; label: string; scopes: readonly Scope[]; note: string }[]

type Tier = (typeof TIERS)[number]

const CURRENCIES = [
  { value: 'CNY', label: 'CNY' },
  { value: 'USD', label: 'USD' },
]

/** What a token may do, a chip each: its tier, its allowance and whether its client may be asked. */
function Grant({ principal: { scopes, limits } }: { principal: Principal }) {
  const tier = TIERS.find((t) => t.scopes.length === scopes.length && t.scopes.every((s) => scopes.includes(s)))
  return (
    <>
      <Chip>{tier?.label ?? scopes.join('、')}</Chip>
      {limits?.allowance && <Chip>额度 {money(limits.allowance)}</Chip>}
      {limits?.elicit && <Chip>客户端确认</Chip>}
    </>
  )
}

export function ExternalAgents({ store }: { store: Store }) {
  const [tokens, setTokens] = useState<Principal[]>([])
  const [revoking, setRevoking] = useState<string | null>(null)
  const refresh = useCallback(() => void api.devices().then((all) => setTokens(all.filter((p) => p.kind === 'agent')), act.failed), [])
  useEffect(refresh, [refresh])
  return (
    <>
      {/* Where the settings search leads to the making of a token and to those given out (settingsIndex.ts). */}
      <div data-setting={'agentTokenNew' satisfies SettingId}>
        {shell ? <NewToken store={store} security={shell.security} made={refresh} /> : <FromTheCommandLine />}
      </div>
      <div data-setting={'agentTokens' satisfies SettingId}>
        <Group title="已发出的令牌" note="撤销后，Agent 的下一次调用即被拒绝，进行中的调用也会停止。">
          {tokens.length === 0 ? (
            <Row label="尚无访问令牌" note="创建的访问令牌列在这里，可以随时撤销。" />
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
                  {revoking === t.id ? (
                    <span className="links">
                      <button
                        className="link bad"
                        onClick={() => {
                          setRevoking(null)
                          void api.revokeDevice(t.id).then(refresh, act.failed)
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
                      <Close size={16} />
                    </IconButton>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Group>
      </div>
      <Group title="技能">
        <Row label="PiCreation 技能" note="通过 MCP 连接的客户端会自动读到它；把技能装成文件的客户端，下载后放进它的技能文件夹。">
          <button className="link" onClick={() => download('skills/picreation/SKILL.md', 'SKILL.md')}>
            下载 SKILL.md
          </button>
        </Row>
      </Group>
    </>
  )
}

function FromTheCommandLine() {
  return (
    <Group title="新建访问令牌">
      <p className="settings-text">
        访问令牌只能在运行 PiCreation 的电脑上创建：在那台电脑上打开 PiCreation，或在终端运行{' '}
        <code>
          picreation-kernel tokens create --data &lt;数据文件夹&gt; --name &lt;名字&gt; --kind agent --scopes view,edit --expires never
        </code>
        。仅查看用 <code>--scopes view</code>；可生成用 <code>--scopes view,edit,run</code>，可加 <code>--allowance 5CNY</code>
        。客户端在那台电脑上用 HTTP 连接 PiCreation 的 <code>/mcp</code>，请求头带 <code>Authorization: Bearer &lt;令牌&gt;</code>
        ；只能启动程序的客户端运行 <code>picreation-kernel mcp --data &lt;数据文件夹&gt;</code>，令牌放在环境变量{' '}
        <code>PICREATION_MCP_TOKEN</code> 中。
      </p>
    </Group>
  )
}

function NewToken({ store, security, made }: { store: Store; security: Shell['security']; made(): void }) {
  const [name, setName] = useState('')
  const [tier, setTier] = useState<Tier>(TIERS[1])
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState('CNY')
  const [elicit, setElicit] = useState(false)
  const [created, setCreated] = useState<{ name: string; token: string; mcp?: McpLaunch } | null>(null)

  // Kept in this component only, so the token is gone once the person is done or leaves the section.
  if (created) return <Created store={store} {...created} onDone={() => setCreated(null)} />

  const create = async () => {
    const allowance = tier.value === 'run' ? typedAmount(amount) : null
    if (allowance === undefined) return toast('额度需大于 0，或留空')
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
  // The kernel refuses a token without a name, which would only be said after the native confirmation.
  const named = name.trim() !== ''
  const submit = () => {
    if (named) void create().catch(act.failed)
  }

  return (
    <Group title="新建访问令牌" note="每个 Agent 客户端用一个访问令牌，便于分别撤销。创建前会再次确认。">
      <Row label="名称" note="列表里用它区分访问令牌，例如客户端的名称。">
        <input
          className="pref-input"
          value={name}
          maxLength={64}
          placeholder="Claude Code"
          aria-label="令牌名称"
          onChange={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => isEnter(e) && submit()}
        />
      </Row>
      <Row label="权限" note={tier.note}>
        <Choice value={tier.value} options={[...TIERS]} onChange={(v) => setTier(TIERS.find((t) => t.value === v) ?? tier)} />
      </Row>
      {tier.value === 'run' && (
        <Row label="额度" note="额度内的花费直接执行，超出先询问；留空则每次询问。">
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
      <Row label="客户端确认" note="PiCreation 未打开时在 Agent 客户端中确认；密钥仍只能在此输入。">
        <Switch checked={elicit} label="客户端确认" onChange={setElicit} />
      </Row>
      <Row label="访问令牌" note="创建后只显示一次。">
        <button className="link" disabled={!named} onClick={submit}>
          创建访问令牌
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
    note: '供只能启动程序的客户端和多人共用的电脑使用，不经过本机端口。macOS 应用未移入「应用程序」时路径会变，配置随之失效。',
  },
] as const satisfies readonly { value: McpClient; label: string; config: string; note: string }[]

type Client = (typeof CLIENTS)[number]

/** The token just made, shown this once, and the config that carries it for the client picked. */
function Created({ store, name, token, mcp, onDone }: { store: Store; name: string; token: string; mcp?: McpLaunch; onDone(): void }) {
  const [client, setClient] = useState<Client>(CLIENTS[0])
  const [local] = useLocalPort()
  // Leaving would throw away a token shown this once, which stays valid: only 完成 leaves it, not Escape, the place's
  // 返回 or the ✦ row.
  const keep = () => toast('访问令牌只显示这一次，复制后点「完成」')
  useBackTo('token-shown', keep)
  useStay(keep)
  return (
    <Group title={`「${name}」的访问令牌`} note="访问令牌只显示这一次，点完成或离开这一页后无法再查看；遗失后撤销它，再新建一个。">
      <Copyable label="访问令牌" text={token} />
      {mcp && (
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
      )}
      <Row label="已复制到客户端" note="点完成后，访问令牌不再显示。">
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
      note={`此配置用的是临时端口 ${local.listening}，应用恢复 ${local.port} 后需改回。`}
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
