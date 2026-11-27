/**
 * The built-in agent: the providers it logs in with, which one and which model it uses, how hard it thinks, and what a
 * turn's model calls may cost. The providers come from the kernel on the `agent` channel, so a login made here, in
 * another window or by the CLI shows at once.
 */
import { useEffect, useState } from 'react'
import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Chip, Choice, MenuItem } from '../../canvas/controls'
import { isEnter } from '../../keys'
import type { Store } from '../../store'
import { Group, Row, typedAmount, usePreferences } from './primitives'

/** Where a provider's login stands, in words: what a login under way is doing, or how the person is logged in. */
export function loginState(p: AgentProvider): string {
  if (p.login !== undefined) return p.login
  if (p.loggedIn === 'api_key') return '已用 API 密钥登录'
  if (p.loggedIn === 'oauth') return '已登录账号'
  return '未登录'
}

/** Who pays for a provider's requests. */
const billingNote = (p: AgentProvider): string =>
  p.billing === 'plan' ? `使用你的 ${p.name} 套餐，不另收费` : '按提供方的价格计费，花费计入项目'

/** The login buttons of a provider, one per method it offers, each naming its method, so the list shows how each logs in. */
export function loginButtons(p: AgentProvider): { type: AgentProvider['auth'][number]; label: string }[] {
  return p.auth.map((type) => ({ type, label: type === 'api_key' ? '用 API 密钥登录' : '用账号登录' }))
}

/**
 * The providers the list shows for `query`, matched in name or id: those logged in first, as they are the ones in use,
 * then the rest, each part by name.
 */
export function listedProviders(providers: readonly AgentProvider[], query: string): AgentProvider[] {
  const words = query.trim().toLowerCase()
  return providers
    .filter((p) => !words || p.name.toLowerCase().includes(words) || p.id.includes(words))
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
    return prefs.provider === null ? '登录一个提供方后即可选择模型。' : `所选的提供方 ${prefs.provider} 已不可用，请改选或选自动。`
  if (inUse.loggedIn === null) return `${inUse.name} 尚未登录，登录后即可使用。`
  return '选最新时，提供方推出新版本后自动改用新版本。'
}

/** The model a turn would use, as its chip reads: the one chosen, or the newest with the id that resolves to. */
export function modelLabel(provider: AgentProvider, prefs: AgentPreferences): string {
  // The kernel honours a model only together with the provider it belongs to.
  if (prefs.provider !== null && prefs.model !== null) return prefs.model
  return provider.latest === null ? '最新（列表中没有匹配的模型）' : `最新（当前：${provider.latest}）`
}

const EFFORT = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

const TIERS = '查看和修改直接做；花钱在计划和预算内直接做，超出先问；删除总是先问；导出密钥、安装插件、改权限不允许。'

export function Agent({ store }: { store: Store }) {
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
  if (!providers) return null
  const inUse = providerInUse(providers, prefs)
  return (
    <>
      <Group title="模型提供方" note="登录信息加密保存在本机的数据文件夹中，不写入项目和偏好设置。">
        {providers.length === 0 ? (
          <Row label="没有可用的提供方" note="提供登录方式的插件均已关闭。可在「插件」中开启。" />
        ) : (
          <>
            <div className="model-filter">
              <input
                type="search"
                placeholder="搜索提供方"
                aria-label="搜索提供方"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {listedProviders(providers, query).map((p) => (
              <Row key={p.id} label={p.name} note={billingNote(p)}>
                <span className="links">
                  <span className={p.loggedIn !== null && p.login === undefined ? 'ok' : 'quiet'}>{loginState(p)}</span>
                  {p.login === undefined &&
                    (p.loggedIn !== null ? (
                      <button className="link quiet-link" onClick={() => void api.agentLogout(p.id).catch(act.failed)}>
                        退出
                      </button>
                    ) : (
                      loginButtons(p).map((b) => (
                        <button key={b.type} className="link" onClick={() => void api.agentLogin(p.id, b.type).catch(act.failed)}>
                          {b.label}
                        </button>
                      ))
                    ))}
                </span>
              </Row>
            ))}
          </>
        )}
      </Group>
      <Group title="对话">
        <Row label="提供方" note="选自动时，使用第一个已登录的提供方。">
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
        </Row>
        <Row label="模型" note={modelNote(providers, prefs)}>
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
        </Row>
        <Row label="思考强度" note="强度越高，回答越周全，耗时和花费也越多。">
          <Choice
            value={prefs.effort}
            options={EFFORT}
            onChange={(effort) => saveAgent({ effort: effort as AgentPreferences['effort'] })}
          />
        </Row>
        <Row label="每轮花费上限" note="一轮中模型对话的花费达到上限即停止。生成等其他花费以你批准的计划为上限。模型按美元计价。">
          <input
            className="pref-input budget"
            key={String(prefs.turnCap.amount)}
            defaultValue={prefs.turnCap.amount}
            inputMode="decimal"
            aria-label="每轮花费上限"
            onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
            onBlur={(e) => {
              const amount = typedAmount(e.currentTarget.value)
              if (typeof amount === 'number') saveAgent({ turnCap: { ...prefs.turnCap, amount } })
              else e.currentTarget.value = String(prefs.turnCap.amount)
            }}
          />
          <span className="quiet">{prefs.turnCap.currency}</span>
        </Row>
      </Group>
      <Group title="权限">
        <Row label="Agent 能做什么" note={TIERS} />
      </Group>
    </>
  )
}
