/**
 * 外部 Agent: the tokens MCP clients such as Claude Code act on the canvas with, what each may do, and the configs to
 * paste into a client. The page lists and revokes them; on this machine only the shell makes one, after a native
 * confirmation no script can answer, so page code cannot hand itself a token, or installs into a coding agent with one
 * the page never sees; in a browser the section gives the CLI's command instead. On a server the tokens are the
 * person's own, kept by the gateway, and reach their own projects there; most people reach it from a browser alone, so
 * a page with no shell that makes one asks the gateway itself, after a confirmation in the page, for a token the gateway
 * bounds (`PAGE_TOKEN_DAYS`, an allowance) and tells the person's other devices of.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MODE_NAMES, type AgentMode } from '@picreation/kernel/shared/agentMode'
import type { AgentPreferences } from '@picreation/kernel/shared/api'
import { PAGE_TOKEN_DAYS, type MemberInfo } from '@picreation/kernel/shared/gateway'
import { AGENT_SKILLS, SERVER_RAISE_VERSION, type AgentSkill } from '../../../shared/shell'
import * as act from '../../actions'
import { download } from '../../actions/files'
import { useMarked } from '../../agent/marked'
import { MODE_NOTES, ModeSetting, useModeChanges, useModesHere } from '../../agent/ModeControl'
import { Choice } from '../../canvas/controls'
import { gateway, onGateway, onGatewayOpen } from '../../gateway'
import { IconButton, Revoke } from '../../icons'
import { isEnter } from '../../keys'
import { serverShell, shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Chip } from '../../ui/labels'
import { Group, Row, Setting, typedAmount, usePreferences } from './primitives'
import { Grant, hasFullAccess, KEPT, keptSkills, listAgentTokens, listedToken, STOPPED, type ListedToken } from './agentTokens'
import { Making, type Connections } from './NewAgentToken'
import { When } from './Remote'
import type { SettingId } from './settingsIndex'

const SKILL_TITLES: Record<AgentSkill, string> = {
  picreation: 'PiCreation 基础操作',
  'picreation-scene-draft': '场景起草',
  'picreation-shot-list': '文字分镜',
  'picreation-continuity': '连续性检查',
}

/** The mode the agents connected from now on begin with, which is never 全部放行. */
function NewMode({ store }: { store: Store }) {
  const [{ newAgentMode }, save] = usePreferences(store)
  return (
    <Setting store={store} id="newAgentMode" note={MODE_NOTES[newAgentMode]}>
      <Choice
        label="新接入的 Agent"
        value={newAgentMode}
        options={(['review', 'auto'] as const).map((value) => ({ value, label: MODE_NAMES[value] }))}
        onChange={(mode) => save({ newAgentMode: mode as Exclude<AgentMode, 'bypass'> })}
      />
    </Setting>
  )
}

/**
 * What one task of any agent's may cost, as typed, saved once Enter or leaving the field commits it. Anything but an amount above zero is
 * refused where it was typed, and the cap in force stays, rather than the field quietly going back to it.
 */
function TurnCap({ store }: { store: Store }) {
  const [{ agent }, savePreferences] = usePreferences(store)
  const cap = agent.turnCap
  const save = (turnCap: AgentPreferences['turnCap']) => savePreferences({ agent: { ...agent, turnCap } })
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
        aria-label="每个任务最多"
        aria-invalid={bad || undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => isEnter(e) && commit()}
        onBlur={commit}
      />
      <span className="quiet">{cap.currency}</span>
    </Setting>
  )
}

export function ExternalAgents({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.server)
  const kept = server ? KEPT.server : KEPT.local
  const role = server?.role ?? 'owner'
  const marked = useMarked()
  const [tokens, setTokens] = useState<ListedToken[]>([])
  // Only the local desktop can match an installation to its tokens. Older windows can still install.
  const security = server ? undefined : shell?.security
  const inspect =
    typeof security?.agentConnections === 'function' &&
    typeof security.disconnectAgent === 'function' &&
    typeof security.removeAgent === 'function'
      ? security.agentConnections
      : undefined
  const [connections, setConnections] = useState<Connections>('loading')
  const own = useStore(store, (s) => s.principal.account)
  const latest = useRef(0)
  const [stale, setStale] = useState(false)
  const refresh = useCallback(() => {
    const read = ++latest.current
    void inspect?.().then(
      (states) => {
        if (read === latest.current) setConnections(states)
      },
      () => {
        if (read === latest.current) setConnections('failed')
      },
    )
    void listAgentTokens(kept === KEPT.server).then(
      (tokens) => {
        if (read !== latest.current) return
        setStale(false)
        setTokens(tokens)
      },
      (error: unknown) => {
        if (read !== latest.current) return
        setStale(true)
        act.failed(error)
      },
    )
  }, [kept, inspect])
  useModeChanges(store, refresh)
  // On a server, tokens are made, revoked and used from the person's other devices and the owner's page too: the
  // gateway tells of each, and what it told while its stream was down is read again when it is back.
  useEffect(() => {
    if (kept !== KEPT.server) return
    const stops = [
      onGateway('agentTokens', (news) => {
        if (news.account !== own) return
        latest.current++
        setStale(false)
        setTokens(news.tokens.map(listedToken))
      }),
      onGatewayOpen(refresh),
    ]
    return () => stops.forEach((stop) => stop())
  }, [kept, own, refresh])
  const ids = useMemo(() => tokens.map((t) => t.id), [tokens])
  const [here] = useModesHere(store, ids)
  return (
    <>
      {/* Where the settings search leads to the making of a token and to those given out (settingsIndex.ts). */}
      <div data-setting={'agentTokenNew' satisfies SettingId}>
        <Making store={store} onServer={kept === KEPT.server} tokens={tokens} made={refresh} connections={inspect && connections} />
      </div>
      <div data-setting={'agentTokens' satisfies SettingId}>
        <Group title="已发出的令牌" note="撤销后，Agent 的下一次调用即被拒绝，进行中的调用也会停止。">
          {tokens.length === 0 ? (
            <Row label="尚无访问令牌" note="创建的访问令牌列在这里，可以随时撤销。" />
          ) : (
            <TokenList tokens={tokens} role={role} revoke={(id) => void kept.revoke(id).catch(act.failed).then(refresh)}>
              {(t) => (
                <>
                  {!hasFullAccess(t.scopes, role) && <Raise token={t} onServer={!!server} marked={marked} raised={refresh} />}
                  <ModeSetting agent={t} here={stale ? 'failed' : here.get(t.id)} changed={refresh} />
                </>
              )}
            </TokenList>
          )}
        </Group>
      </div>
      <Group title="所有 Agent">
        <NewMode store={store} />
        <TurnCap store={store} />
      </Group>
      <Skills />
    </>
  )
}

/**
 * Has a token that reaches less than 「全部」, as those made before there was one, reach it: after the desktop app's native
 * confirmation, else on a server's page after one in its row; in a browser on this machine's kernel there is no such way.
 */
function Raise({ token, onServer, marked, raised }: { token: ListedToken; onServer: boolean; marked: boolean; raised(): void }) {
  const [asking, setAsking] = useState(false)
  const native = shell ? shell.security.raiseToken : serverShell && serverShell.version >= SERVER_RAISE_VERSION && serverShell.raiseToken
  // The gateway requires the native dialog on a marked desktop, even if the page is newer than the app.
  if (serverShell && marked && !native) return <small>权限少于「全部」。请更新桌面版后更改。</small>
  // A raise keeps the allowance and expiry. The gateway checks the remaining time, not the original lifetime.
  if (
    onServer &&
    !(native && marked) &&
    (!token.limits?.allowance || token.expiresAt === null || token.expiresAt - Date.now() > PAGE_TOKEN_DAYS * 24 * 60 * 60 * 1000)
  )
    return <small>权限少于「全部」。请新建有额度、{PAGE_TOKEN_DAYS} 天内到期的令牌，或在已授权的桌面版更改。</small>
  const raise = async () => {
    setAsking(false)
    const done = native ? await native(token.id) : await gateway['agentTokens.raise'](token.id).then(() => true)
    if (done) raised()
  }
  const press = () => {
    if (native || asking) return void raise().catch(act.failed)
    setAsking(true)
  }
  if (!native && !onServer)
    return (
      <span className="links">
        <span className="quiet">权限少于「全部」</span>
        <Chip>需桌面版</Chip>
      </span>
    )
  return (
    <span className="links">
      <span className="quiet">{asking ? '它将能以你的身份做你能做的所有事' : '权限少于「全部」'}</span>
      <button className="link" onClick={press}>
        {asking ? '确认更改' : '改为「全部」'}
      </button>
      {asking && (
        <button className="link quiet-link" onClick={() => setAsking(false)}>
          取消
        </button>
      )}
    </span>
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
export function TokenList({
  tokens,
  role,
  revoke,
  children,
}: {
  tokens: ListedToken[]
  role: MemberInfo['role']
  revoke(id: string): void
  /** What else is set of each, under it. */
  children?(token: ListedToken): ReactNode
}) {
  const [revoking, setRevoking] = useState<string | null>(null)
  return (
    <ul className="library">
      {tokens.map((t) => (
        <li key={t.id} className="library-item">
          <div className="library-text">
            <span className="library-name">
              {t.name}
              <Grant token={t} role={role} />
            </span>
            <When principal={t} now={Date.now()} />
            {children?.(t)}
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
