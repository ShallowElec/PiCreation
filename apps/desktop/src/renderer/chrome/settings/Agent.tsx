/**
 * The built-in agent: the providers it logs in with, how far it goes by itself, which
 * one and which model it uses, and how hard it thinks. The providers come from the kernel on the `agent` channel, so a login made here, in
 * another window or by the CLI shows at once. A login's questions are asked under its provider's row, where it was
 * started, rather than in the corner.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { OwnMode } from '../../agent/ModeControl'
import { Face } from '../../agent/pia'
import { learningOwner, learningProject, mayLearn } from '../../agent/useLearning'
import { AskCard, useClaimAsks } from '../../ask/AskCard'
import { api } from '../../bridge'
import { Chip, Choice, MenuItem } from '../../canvas/controls'
import { isEnter } from '../../keys'
import { stayed } from '../../modal'
import { jump, placeAt } from '../../places/places'
import { holds, useStore, type Store } from '../../store'
import { SearchField, Switch } from '../../ui/inputs'
import { Status, Chip as Tag } from '../../ui/labels'
import { Learning } from './Learning'
import { Group, Row, Setting, usePreferences } from './primitives'
import { SETTINGS } from './settingsIndex'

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
 * The menu matches names and ids, putting the providers logged in first, each part by name. A login under way
 * has its own row outside the menu so a search never hides the question or picks a provider that did not match.
 */
export function listedProviders(providers: readonly AgentProvider[], query: string): AgentProvider[] {
  const words = query.trim().toLowerCase()
  return providers
    .filter((p) => !words || p.name.toLowerCase().includes(words) || p.id.toLowerCase().includes(words))
    .sort((a, b) => Number(b.loggedIn !== null) - Number(a.loggedIn !== null) || a.name.localeCompare(b.name))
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

/** A question of a login to a provider, which this page asks under that provider's row. */
const providerLogin = (ask: PendingAsk) => ask.origin.kind === 'login' && ask.origin.provider !== undefined

/** The query belongs to the open menu, not the provider or the question waiting on the page. */
function ProviderMenu({ providers, picked, pick }: { providers: readonly AgentProvider[]; picked: string; pick(id: string): void }) {
  const [query, setQuery] = useState('')
  const listed = listedProviders(providers, query)
  return (
    <>
      <div
        onKeyDown={(e) => {
          if (!isEnter(e) || !listed[0]) return
          e.preventDefault()
          e.stopPropagation()
          pick(listed[0].id)
        }}
      >
        <SearchField label="搜索提供商" placeholder="搜索提供商" value={query} onChange={setQuery} />
      </div>
      <div className="menu-group" role="menu" aria-label="登录提供商">
        {listed.map((p) => {
          const hint =
            p.login !== undefined || p.loggedIn !== null
              ? loginState(p).text
              : p.auth.map((type) => (type === 'api_key' ? 'API 密钥' : '账号')).join(' / ')
          return (
            <button
              key={p.id}
              className="menu-item picker-row"
              role="menuitemradio"
              aria-checked={picked === p.id}
              aria-label={p.name}
              aria-description={hint}
              data-provider-id={p.id}
              onClick={() => pick(p.id)}
            >
              <span className="picker-main">{p.name}</span>
              <span className="quiet-inline">{hint}</span>
              <span className="menu-check" aria-hidden="true">
                {picked === p.id && '✓'}
              </span>
            </button>
          )
        })}
        {listed.length === 0 && (
          <p className="picker-empty" role="status">
            没有找到「{query.trim()}」
          </p>
        )}
      </div>
    </>
  )
}

/** Looking at a login must not change which provider or model a turn uses. */
function ProviderLogins({ store, providers }: { store: Store; providers: readonly AgentProvider[] }) {
  const [picked, setPicked] = useState<string>()
  const canConnect = useStore(store, (s) => holds(s, s.server ? 'own' : 'admin'))
  const p = providers.find((item) => item.id === picked) ?? providers.find((item) => item.loggedIn !== null) ?? providers[0]
  if (!p) return <Row label="没有可用的提供商" note="提供登录的插件均已停用，可在「插件」中启用。" />
  // Keep the same card and its draft when choosing another provider. The selected one's question goes first, under its controls.
  const pending = providers.filter((item) => item.login !== undefined).sort((a, b) => Number(b === p) - Number(a === p))
  return (
    <>
      <Row
        label="登录"
        className="provider-login"
        note={
          p.id === 'openai-codex' && (
            <>
              此登录供小派对话。用 Codex 套餐生图请
              {canConnect ? (
                <button className="link" onClick={() => stayed() || jump(store, placeAt('external-agents'))}>
                  连接外部 Agent
                </button>
              ) : (
                '连接外部 Agent'
              )}
              ；在工作台调用 OpenAI 图像 API 另计费。
            </>
          )
        }
      >
        <Chip name="选择登录提供商" label={p.name} title={p.name} menuClass="picker provider-menu">
          {(close) => (
            <ProviderMenu
              providers={providers}
              picked={p.id}
              pick={(id) => {
                setPicked(id)
                close()
              }}
            />
          )}
        </Chip>
        <span className="links" data-login-provider={p.id}>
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
      {pending.map((item) => (
        <Fragment key={item.id}>
          {item !== p && (
            <Row label={item.name}>
              <LoginState p={item} />
            </Row>
          )}
          <AskCard store={store} only={(ask) => providerLogin(ask) && ask.origin.provider === item.id} />
        </Fragment>
      ))}
    </>
  )
}

function ClearTalk({ store }: { store: Store }) {
  const [confirm, setConfirm] = useState(false)
  const online = useStore(store, (s) => s.online)
  const busy = useStore(store, (s) => !!s.agentSending || !!s.agent?.running.length)
  if (confirm && (busy || !online)) setConfirm(false)
  return (
    <Row
      label="和小派的对话"
      note={
        !online
          ? '重新连接后可清空。'
          : busy
            ? '请先停止小派或等当前任务完成。'
            : confirm
              ? '将删除你在这个项目里和小派的全部对话，找不回来。草稿、活动记录、记忆与技能保留，已发给模型的内容无法撤回。'
              : '保存在这台电脑上，不随项目导出或分享。清空后小派不再沿用上文。'
      }
    >
      {confirm ? (
        <>
          <button className="link quiet-link" onClick={() => setConfirm(false)}>
            取消
          </button>
          <button className="link" onClick={() => void act.clearTalk(store)}>
            确认清空
          </button>
        </>
      ) : (
        <button className="link" disabled={busy || !online} onClick={() => setConfirm(true)}>
          清空对话
        </button>
      )}
    </Row>
  )
}

export function Agent({ store }: { store: Store }) {
  const documentId = useStore(store, learningProject)
  const principal = useStore(store, (s) => s.principal)
  const own = holds(store.state, 'own')
  const allowed = mayLearn(store.state)
  if (!own && !allowed) return null
  const owner = learningOwner({ documentId, principal })
  const conversation = documentId && allowed && <ClearTalk key={owner} store={store} />
  return (
    <>
      {own ? <Personal store={store}>{conversation}</Personal> : conversation && <Group title="对话">{conversation}</Group>}
      <Group
        title={
          <>
            <Face mood="calm" />
            小派记得的
          </>
        }
        note="记忆与技能保存在本机，连接服务器时由网关按人保存，不随项目分享。个人记忆可跨项目使用，同一服务器账号的设备共用个人记忆和待确认的偏好。项目记忆、技能和开关只用于当前设备上的这个项目。"
      >
        {!documentId ? (
          <Row label="打开项目后，可在这里管理小派的记忆与技能。" />
        ) : !allowed ? (
          <Row label="需要项目编辑权限才能管理自己的记忆与技能。" />
        ) : (
          <Learning key={owner} store={store} />
        )}
      </Group>
    </>
  )
}

function Personal({ store, children }: { store: Store; children: ReactNode }) {
  useClaimAsks(providerLogin)
  const [preferences, save] = usePreferences(store)
  const prefs = preferences.agent
  const saveAgent = (patch: Partial<AgentPreferences>) => save({ agent: { ...prefs, ...patch } })
  const [providers, setProviders] = useState<AgentProvider[] | null>(null)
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
  const inUse = providerInUse(providers, prefs)
  return (
    <>
      <Group
        title="模型提供商"
        note="按提供商的价格计费，花费计入项目；标「套餐」的用你的套餐，不另收费。登录信息加密保存在本机的数据文件夹中，不写入项目和偏好设置。"
      >
        <ProviderLogins store={store} providers={providers} />
      </Group>
      <Group title="模式">
        <Setting store={store} id="agentMode">
          <OwnMode store={store} />
        </Setting>
        {/* One cap for all agents, which is set where they all are. */}
        <Row label={SETTINGS.turnCap.label}>
          <span className="ui-mono">{money(prefs.turnCap)}</span>
          <button className="link" onClick={() => stayed() || jump(store, { ...placeAt('external-agents'), setting: 'turnCap' })}>
            更改
          </button>
        </Row>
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
            <Chip label={modelLabel(inUse, prefs)} title="小派使用的模型">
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
        <Setting store={store} id="agentSpeaks">
          <Switch label={SETTINGS.agentSpeaks.label} checked={preferences.agentSpeaks} onChange={(agentSpeaks) => save({ agentSpeaks })} />
        </Setting>
        {children}
      </Group>
    </>
  )
}
