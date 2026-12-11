/**
 * The built-in agent: the providers it logs in with, which one and which model it uses, how hard it thinks, and what a
 * turn's model calls may cost. The providers come from the kernel on the `agent` channel, so a login made here, in
 * another window or by the CLI shows at once. A login's questions are asked under its provider's row, where it was
 * started, rather than in the corner.
 */
import { Fragment, useEffect, useState } from 'react'
import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import * as act from '../../actions'
import { AskCard, useClaimAsks } from '../../ask/AskCard'
import { api } from '../../bridge'
import { Chip, Choice, MenuItem } from '../../canvas/controls'
import { isEnter } from '../../keys'
import type { Store } from '../../store'
import { SearchField } from '../../ui/inputs'
import { Status, Chip as Tag, type Tone } from '../../ui/labels'
import { Group, Row, Setting, typedAmount, usePreferences } from './primitives'

/**
 * Where a provider's login stands: what a login under way is doing, or whether the person is logged in and, beside it
 * as a label of its own, with what; `refused` when the provider refused that login on a turn.
 */
export function loginState(p: AgentProvider): { text: string; method?: string; refused?: true } {
  if (p.login !== undefined) return { text: p.login }
  if (p.loggedIn === 'api_key')
    return p.refused ? { text: '密钥无效', method: 'API 密钥', refused: true } : { text: '已登录', method: 'API 密钥' }
  if (p.loggedIn === 'oauth') return p.refused ? { text: '登录已失效', method: '账号', refused: true } : { text: '已登录', method: '账号' }
  return { text: '未登录' }
}

/** Where a provider's login stands, as a state with its dot: logged in, refused, under way, or not. */
function LoginState({ p }: { p: AgentProvider }) {
  const { text, method, refused } = loginState(p)
  return (
    <>
      <Status tone={refused ? 'danger' : method ? 'ok' : p.login !== undefined ? 'info' : 'neutral'}>{text}</Status>
      {method && <Tag>{method}</Tag>}
    </>
  )
}

/**
 * The login buttons of a provider, one per method it offers, each naming its method, so the list shows how each logs in.
 * The login the provider refused is made again: its key changed, or its account logged in anew. The other method was
 * not refused, so it keeps its own name.
 */
export function loginButtons(p: AgentProvider): { type: AgentProvider['auth'][number]; label: string }[] {
  return p.auth.map((type) => {
    const again = p.refused && p.loggedIn === type
    return { type, label: type === 'api_key' ? (again ? '更换密钥' : 'API 密钥登录') : again ? '重新登录' : '账号登录' }
  })
}

/**
 * The providers the list shows for `query`, matched in name or id: those logged in first, as they are the ones in use,
 * then the rest, each part by name. One logging in stays, as its questions are asked under its row.
 */
export function listedProviders(providers: readonly AgentProvider[], query: string): AgentProvider[] {
  const words = query.trim().toLowerCase()
  return providers
    .filter((p) => !words || p.login !== undefined || p.name.toLowerCase().includes(words) || p.id.includes(words))
    .toSorted((a, b) => Number(b.loggedIn !== null) - Number(a.loggedIn !== null) || a.name.localeCompare(b.name))
}

/**
 * The provider a turn would use, as the kernel chooses it: the one the preferences name, or with none named the first
 * one logged in. Undefined when there is none to show a model for.
 */
export function providerInUse(providers: readonly AgentProvider[], prefs: AgentPreferences): AgentProvider | undefined {
  return prefs.provider === null ? providers.find((p) => p.loggedIn !== null) : providers.find((p) => p.id === prefs.provider)
}

/**
 * What the model row says about the provider in use. A chosen provider that is no longer offered, as when its plugin is
 * turned off, is named, since every turn fails until another one is chosen.
 */
export function modelNote(providers: readonly AgentProvider[], prefs: AgentPreferences): string {
  const inUse = providerInUse(providers, prefs)
  if (inUse === undefined)
    return prefs.provider === null ? '登录一个提供商后即可选择模型。' : `提供商 ${prefs.provider} 不可用，改选其他提供商或「自动」。`
  if (inUse.loggedIn === null) return `${inUse.name} 尚未登录，登录后即可使用。`
  if (noLatest(inUse, prefs)) return '列表中没有可作为最新的模型，对话会失败。请从列表中选一个模型。'
  return '选最新时，提供商推出新版本后自动改用新版本。'
}

/** Whether a turn would ask for the newest model while the provider's list has none: the kernel then fails the turn. */
const noLatest = (provider: AgentProvider, prefs: AgentPreferences): boolean =>
  provider.latest === null && (prefs.provider === null || prefs.model === null)

/** The model a turn would use, as its chip reads: the one chosen, or the newest with the id that resolves to. */
export function modelLabel(provider: AgentProvider, prefs: AgentPreferences): string {
  // The kernel honours a model only together with the provider it belongs to.
  if (prefs.provider !== null && prefs.model !== null) return prefs.model
  return provider.latest === null ? '最新' : `最新（当前：${provider.latest}）`
}

const EFFORT = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

/** The Agent's default rules, a row per tier, each action a label in the tier's tone. */
const TIERS: { label: string; tone: Tone; actions: string[] }[] = [
  { label: '直接执行', tone: 'ok', actions: ['查看', '修改'] },
  { label: '先询问', tone: 'warn', actions: ['超预算花费', '删除', '安装 Agent 编写的平台插件'] },
  { label: '禁止', tone: 'danger', actions: ['导出密钥', '安装其他插件', '改权限'] },
]

/**
 * The per-turn cap as typed, saved once Enter or leaving the field commits it. Anything but an amount above zero is
 * refused where it was typed, and the cap in force stays, rather than the field quietly going back to it.
 */
function TurnCap({ store, cap, save }: { store: Store; cap: AgentPreferences['turnCap']; save(cap: AgentPreferences['turnCap']): void }) {
  const [text, setText] = useState(String(cap.amount))
  const [bad, setBad] = useState(false)
  // A cap changed elsewhere, or put back to its default, replaces what was typed.
  useEffect(() => {
    setText(String(cap.amount))
    setBad(false)
  }, [cap.amount])
  const commit = () => {
    const amount = typedAmount(text)
    setBad(typeof amount !== 'number')
    if (typeof amount === 'number' && amount !== cap.amount) save({ ...cap, amount })
  }
  return (
    <Setting
      store={store}
      id="turnCap"
      note={
        bad ? (
          <span className="bad">
            需为大于 0 的金额，仍按 {cap.amount} {cap.currency} 计。
          </span>
        ) : undefined
      }
    >
      <input
        className="pref-input budget"
        value={text}
        inputMode="decimal"
        aria-label="每轮花费上限"
        aria-invalid={bad || undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => isEnter(e) && commit()}
        onBlur={commit}
      />
      <span className="quiet">{cap.currency}</span>
    </Setting>
  )
}

/** A question of a login to a provider, which this page asks under that provider's row. */
const providerLogin = (ask: PendingAsk) => ask.origin.kind === 'login' && ask.origin.provider !== undefined

export function Agent({ store }: { store: Store }) {
  useClaimAsks(providerLogin)
  const [preferences, save] = usePreferences(store)
  const prefs = preferences.agent
  const saveAgent = (patch: Partial<AgentPreferences>) => save({ agent: { ...prefs, ...patch } })
  const [providers, setProviders] = useState<AgentProvider[] | null>(null)
  const [query, setQuery] = useState('')
  useEffect(() => {
    const show = (state: AgentState) => setProviders(state.providers)
    const stop = api.on('agent', show)
    void api.agentState().then(show, act.failed)
    return stop
  }, [])
  if (!providers)
    return (
      <Group title="模型提供商">
        <Row label="正在读取提供商…" />
      </Group>
    )
  const listed = listedProviders(providers, query)
  const inUse = providerInUse(providers, prefs)
  return (
    <>
      <Group
        title="模型提供商"
        note="按提供商的价格计费，花费计入项目；标「套餐」的用你的套餐，不另收费。登录信息加密保存在本机的数据文件夹中，不写入项目和偏好设置。"
      >
        {providers.length === 0 ? (
          <Row label="没有可用的提供商" note="提供登录的插件均已停用，可在「插件」中启用。" />
        ) : (
          <>
            <div className="provider-filter">
              <SearchField label="搜索提供商" placeholder="搜索提供商" value={query} onChange={setQuery} />
            </div>
            {listed.length === 0 && <Row label={`没有找到「${query.trim()}」`} note="换个名称再搜，或清空搜索查看全部提供商。" />}
            {listed.map((p) => (
              <Fragment key={p.id}>
                <Row label={p.name}>
                  <span className="links">
                    {p.billing === 'plan' && <Tag>套餐</Tag>}
                    <LoginState p={p} />
                    {p.login === undefined &&
                      (p.loggedIn === null || p.refused) &&
                      loginButtons(p).map((b) => (
                        <button key={b.type} className="link" onClick={() => void api.agentLogin(p.id, b.type).catch(act.failed)}>
                          {b.label}
                        </button>
                      ))}
                    {p.login === undefined && p.loggedIn !== null && (
                      <button className="link quiet-link" onClick={() => void api.agentLogout(p.id).catch(act.failed)}>
                        退出
                      </button>
                    )}
                  </span>
                </Row>
                {p.login !== undefined && <AskCard store={store} only={(ask) => providerLogin(ask) && ask.origin.provider === p.id} />}
              </Fragment>
            ))}
          </>
        )}
      </Group>
      <Group title="对话">
        <Setting store={store} id="agentProvider">
          <Choice
            value={prefs.provider ?? ''}
            options={[
              { value: '', label: '自动' },
              // Only a provider logged in can run a turn; the chosen one stays visible however it stands.
              ...providers.filter((p) => p.loggedIn !== null || p.id === prefs.provider).map((p) => ({ value: p.id, label: p.name })),
              // Kept checked so the choice that no longer works stays visible until another is made.
              ...(prefs.provider !== null && inUse === undefined ? [{ value: prefs.provider, label: `${prefs.provider}（不可用）` }] : []),
            ]}
            // A model belongs to its provider, so another provider starts again from its newest.
            onChange={(id) => saveAgent({ provider: id || null, model: null })}
          />
        </Setting>
        <Setting store={store} id="agentModel" note={modelNote(providers, prefs)}>
          {inUse && (
            <Chip label={modelLabel(inUse, prefs)} title="Agent 使用的模型">
              {(close) => (
                <>
                  <MenuItem
                    picked={prefs.provider === null || prefs.model === null}
                    onPick={() => {
                      saveAgent({ model: null })
                      close()
                    }}
                  >
                    {inUse.latest === null ? '最新' : `最新（当前：${inUse.latest}）`}
                  </MenuItem>
                  {inUse.models.map((m) => (
                    <MenuItem
                      key={m}
                      picked={prefs.provider !== null && prefs.model === m}
                      onPick={() => {
                        // With the provider left to choose itself, the model would be ignored; it names the provider too.
                        saveAgent({ provider: inUse.id, model: m })
                        close()
                      }}
                    >
                      {m}
                    </MenuItem>
                  ))}
                </>
              )}
            </Chip>
          )}
          {inUse && noLatest(inUse, prefs) && <Status tone="warn">无匹配模型</Status>}
        </Setting>
        <Setting store={store} id="effort">
          <Choice
            value={prefs.effort}
            options={EFFORT}
            onChange={(effort) => saveAgent({ effort: effort as AgentPreferences['effort'] })}
          />
        </Setting>
        <TurnCap store={store} cap={prefs.turnCap} save={(turnCap) => saveAgent({ turnCap })} />
      </Group>
      <Group title="权限" note="Agent 的默认规则。">
        {TIERS.map((tier) => (
          <Row
            key={tier.label}
            label={tier.label}
            detail={
              <span className="chips">
                {tier.actions.map((action) => (
                  <Tag key={action} tone={tier.tone}>
                    {action}
                  </Tag>
                ))}
              </span>
            }
          />
        ))}
      </Group>
    </>
  )
}
