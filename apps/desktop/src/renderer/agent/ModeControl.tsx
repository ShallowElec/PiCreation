/**
 * How far an agent goes by itself, the same control wherever it is set: the three words, one sentence on the one
 * chosen, and before 全部放行 a step that says for how long and where, so that no single press lets an agent loose.
 */
import {
  AGENT_MODES,
  BUILTIN,
  MODE_NAMES,
  modeNow,
  modeShown,
  type AgentMode,
  type ModeSet,
  type ModeShown,
} from '@picreation/kernel/shared/agentMode'
import { MODES_BATCH } from '@picreation/kernel/shared/calls/agent'
import { spaced } from '@picreation/kernel/shared/reason'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SERVER_RAISE_VERSION } from '../../shared/shell'
import * as act from '../actions'
import { api } from '../bridge'
import { Choice } from '../canvas/controls'
import { useNow } from '../chrome/settings/Machines'
import { serverShell, shell } from '../shell'
import { holds, useStore, type State, type Store } from '../store'
import { Chip } from '../ui/labels'
import { useMarked } from './marked'
import './modeControl.css'

/** An agent whose mode is set here. */
export interface ModeAgent {
  /** The id of its token, or `BUILTIN`. */
  id: string
  name: string
  mode: ModeShown
  /** Its token was made on a page, so it goes by 全部放行 for a time only. */
  onPage?: boolean
}

export const MODE_NOTES: Record<AgentMode, string> = {
  review: '改动先列成计划给你看，同意了才动手。',
  auto: '能撤销的直接做。花钱、安装、分享、彻底删除先问你。',
  bypass: '什么都直接做，不问你，花费也不设上限。',
}

const HOUR_MS = 60 * 60 * 1000
const TERMS = { always: '一直', hour: '1 小时', today: '今天', week: '7 天', month: '30 天' } as const
const TERM_HOURS = { hour: 1, week: 7 * 24, month: 30 * 24 }
type Term = keyof typeof TERMS

/** How long `term` lasts from `now`, in ms; undefined for good. */
export function termMs(term: Term, now: number): number | undefined {
  if (term === 'always') return undefined
  return term === 'today' ? new Date(now).setHours(24, 0, 0, 0) - now : TERM_HOURS[term] * HOUR_MS
}

/** How long is left until `until`: 「还剩 42 分钟」. */
export function leftText(until: number, now: number): string {
  const minutes = Math.ceil((until - now) / 60_000)
  const hours = Math.round(minutes / 60)
  return `还剩 ${minutes < 60 ? `${minutes} 分钟` : hours < 48 ? `${hours} 小时` : `${Math.round(hours / 24)} 天`}`
}

/** `mode` as it stands at `now`: the page may hear that its time is over only after that. */
function standingMode(mode: ModeShown, now: number): ModeShown {
  if (mode.until === undefined || mode.until > now) return mode
  if (mode.here) return modeShown(mode.back ? { is: mode.back } : undefined, mode.global, now)
  return { is: mode.back ?? 'auto' }
}

type Request = Parameters<typeof api.setAgentMode>[0]

/**
 * Sets a mode; false when the person cancelled the desktop app's own dialog, which 全部放行 ends in there, as a plugin's
 * code in the page could press all that is in it.
 */
async function setMode({ mode, ...request }: Request): Promise<boolean> {
  // A server's page may be newer than the desktop app it opens in, which the kernel then says to update.
  const native = shell ? shell.security.letLoose : serverShell && serverShell.version >= SERVER_RAISE_VERSION && serverShell.letLoose
  if (mode === 'bypass' && native) return native(request)
  await api.setAgentMode({ mode, ...request })
  return true
}

/** Has the agent go by what it did before 限时 or 全部放行. */
const goBack = ({ id, mode }: Pick<ModeAgent, 'id' | 'mode'>) =>
  setMode({ agent: id, mode: mode.back ?? (mode.here ? null : 'auto'), here: !!mode.here })

/** Which modes the agents at work go by, as text: one set elsewhere, in the bar or another window, changes it. */
const modesShown = (s: State) => s.agents.map((a) => `${a.actor} ${JSON.stringify(a.mode)}`).join('\n')

/** An idle agent is absent from the bar's list. Its person's activity still tells every window of a change. */
export function useModeChanges(store: Store, refresh: () => void) {
  const online = useStore(store, (s) => s.online)
  const elsewhere = useStore(store, modesShown)
  useEffect(() => {
    if (!online) return
    const stop = api.on('activity', ({ own, entry }) => {
      if (own && entry?.changes?.some(({ field }) => field.startsWith('agentMode.'))) refresh()
    })
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      stop()
      window.removeEventListener('focus', refresh)
    }
  }, [online, elsewhere, refresh])
}

/** Only a successful read can say that a project follows the global mode (null). An absent key is still unknown. */
type ProjectMode = ModeSet | null | 'failed'
const NONE: ReadonlyMap<string, ProjectMode> = new Map()

export function useModesHere(store: Store, agents: string[]): [ReadonlyMap<string, ProjectMode>, () => void] {
  const [here, setHere] = useState(NONE)
  const [asked, setAsked] = useState(0)
  const read = useCallback(() => setAsked((n) => n + 1), [])
  const allowed = useStore(store, (s) => s.online && holds(s, 'own'))
  useEffect(() => {
    if (!allowed || !agents.length) {
      setHere(NONE)
      return
    }
    let current = true
    const load = async () => {
      const next = new Map<string, ProjectMode>()
      for (let i = 0; i < agents.length; i += MODES_BATCH) {
        const ids = agents.length <= MODES_BATCH ? agents : agents.slice(i, i + MODES_BATCH)
        const modes = await api.agentModesHere(ids).catch(() => null)
        if (!current) return
        for (const id of ids) next.set(id, modes ? (modes[id] ?? null) : 'failed')
      }
      setHere(next)
    }
    void load()
    return () => {
      current = false
    }
  }, [agents, allowed, asked])
  return [allowed ? here : NONE, read]
}

/** Settings read the project separately from the token or preference. Never offer to change an unknown mode. */
export function ModeSetting({
  agent,
  here,
  changed,
}: {
  agent: Pick<ModeAgent, 'id' | 'name' | 'onPage'> & { mode?: ModeSet }
  here: ProjectMode | undefined
  changed(): void
}) {
  if (here === undefined) return <span className="quiet">正在读取项目模式…</span>
  if (here === 'failed')
    return (
      <span className="links">
        <span className="bad">无法读取项目模式</span>
        <button type="button" className="link" onClick={changed}>
          重新读取
        </button>
      </span>
    )
  const { id, name, onPage } = agent
  const mode = modeShown(here ?? undefined, agent.mode, Date.now())
  return <ModeControl agent={{ id, name, mode, onPage }} changed={changed} />
}

/** How far 小派 goes by itself, which it may do otherwise in the open project (`agentModesHere`). */
export function OwnMode({ store }: { store: Store }) {
  const own = useStore(store, (s) => s.preferences.agentMode)
  const [ids, setIds] = useState<string[]>([])
  const refresh = useCallback(() => setIds([BUILTIN]), [])
  useModeChanges(store, refresh)
  const [here, read] = useModesHere(store, ids)
  return <ModeSetting agent={{ id: BUILTIN, name: '小派', mode: own }} here={here.get(BUILTIN)} changed={read} />
}

/** The mode of `agent` as a badge while it is let loose or for a time, whose press goes back; nothing else has one. */
export function ModeBadge({ agent, named, changed }: { agent: ModeAgent; named?: boolean; changed?(): void }) {
  const now = useNow(agent.mode.until !== undefined)
  const mode = standingMode(agent.mode, now)
  if (mode.back === undefined) return null
  const left = mode.until === undefined ? '' : leftText(mode.until, now)
  const to = mode.back === null ? '全局模式' : `「${MODE_NAMES[mode.back]}」`
  return (
    <button
      type="button"
      className="mode-badge"
      aria-label={`${agent.name}：${MODE_NAMES[mode.is]}${mode.here ? '，仅此项目' : ''}${left && `，${left}`}，改回${to}`}
      aria-description={mode.here ? undefined : '所有项目，单独设置的项目除外'}
      data-tip={`${mode.here ? '仅此项目' : '所有项目'}，${left && `${left}，`}改回${to}`}
      onClick={() => void goBack({ id: agent.id, mode }).then(() => changed?.(), act.failed)}
    >
      {named && <span className="mode-badge-name">{agent.name}</span>}
      <Chip tone={mode.is === 'bypass' ? 'warn' : 'info'}>{MODE_NAMES[mode.is]}</Chip>
      {left && <span className="ui-mono">{left}</span>}
    </button>
  )
}

/** `steady`, in a list with something to press under it, it keeps the height it once had, so that nothing moves up under the pointer. */
export function ModeControl({ agent, changed, steady = false }: { agent: ModeAgent; changed?(): void; steady?: boolean }) {
  const [loosening, setLoosening] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState<number>()
  const closeStep = () => {
    if (steady && loosening) setTall(root.current?.getBoundingClientRect().height)
    setLoosening(false)
  }
  const now = useNow(agent.mode.until !== undefined || agent.mode.global?.until !== undefined)
  const mode = standingMode(agent.mode, now)
  const follow = () => setMode({ agent: agent.id, here: true, mode: null })
  const set = async (request: Request) => {
    if (!(await setMode(request))) return false
    // Never discard the project's rule before the global grant, including its native confirmation, succeeds.
    if (mode.here && !request.here)
      await follow().catch((error: unknown) =>
        act.tell({ message: '已全局放行，无法确认当前项目是否已跟随。请检查项目模式。', detail: act.wordsOf(error).message }),
      )
    changed?.()
    return true
  }
  const choose = (is: string) => {
    if (is === 'bypass') return setLoosening(true)
    closeStep()
    void set({ agent: agent.id, mode: is as AgentMode, here: !!mode.here }).catch(act.failed)
  }
  return (
    <div className="mode-control" ref={root} style={{ minHeight: tall }}>
      <div className="mode-control-row">
        <Choice
          label={`「${agent.name}」的模式`}
          value={mode.is}
          options={AGENT_MODES.map((value) => ({ value, label: MODE_NAMES[value] }))}
          onChange={choose}
        />
        {mode.here ? <Chip tip="只在这个项目">仅此项目</Chip> : mode.is === 'bypass' && <Chip tip="单独设置的项目除外">所有项目</Chip>}
        {mode.until !== undefined && <span className="mode-left ui-mono">{leftText(mode.until, now)}</span>}
        {mode.here && !loosening && (
          <button type="button" className="link" onClick={() => void follow().then(() => changed?.(), act.failed)}>
            跟随全局模式{modeNow(mode.global, now) === 'bypass' && '（全部放行）'}
          </button>
        )}
      </div>
      {loosening ? (
        <Loosening agent={{ ...agent, mode }} close={closeStep} set={set} />
      ) : (
        <p className="mode-control-note">{MODE_NOTES[mode.is]}</p>
      )}
    </div>
  )
}

/** The step before 全部放行: what it lets the agent do, for how long and where. */
function Loosening({ agent, close, set }: { agent: ModeAgent; close(): void; set(request: Request): Promise<boolean> }) {
  // Where no dialog of the app's own counts, it is never for good.
  const forGood = useMarked() && !agent.onPage
  const [term, setTerm] = useState<Term>('hour')
  const [where, setWhere] = useState<'all' | 'here'>('all')
  const [sending, setSending] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const step = useRef<HTMLDivElement>(null)
  useEffect(() => step.current?.focus(), [])
  const loosen = () => {
    if (sending) return
    setSending(true)
    setCancelled(false)
    const forMs = termMs(term, Date.now())
    set({ agent: agent.id, mode: 'bypass', here: where === 'here', ...(forMs === undefined ? {} : { forMs }) })
      .then((isSet) => (isSet ? close() : setCancelled(true)), act.failed)
      .finally(() => setSending(false))
  }
  return (
    <div className="mode-step" role="group" aria-label={`「${agent.name}」全部放行的时长和范围`} tabIndex={-1} ref={step}>
      <p>{spaced(agent.name)}可以不问你就花钱、删除、改权限和输入密钥，花费不设上限。</p>
      <Choice
        label="多久"
        value={term}
        options={(forGood ? (['always', 'hour', 'today'] as const) : (['hour', 'today', 'week', 'month'] as const)).map((t) => ({
          value: t,
          label: TERMS[t],
        }))}
        onChange={(t) => setTerm(t as Term)}
      />
      <Choice
        label="在哪里"
        value={where}
        options={[
          { value: 'all', label: '所有项目' },
          { value: 'here', label: '只在这个项目' },
        ]}
        onChange={(w) => setWhere(w as 'all' | 'here')}
      />
      {where === 'all' && (
        <p className="mode-control-note">
          {agent.mode.here ? '当前项目将跟随全局，放行结束后也一样。其他项目的单独设置不变。' : '单独设置过模式的项目除外。'}
        </p>
      )}
      {cancelled && <p role="status">已取消，模式未更改。</p>}
      <div className="mode-step-end">
        <button type="button" className="btn small" disabled={sending} onClick={close}>
          取消
        </button>
        <button
          type="button"
          className="btn small mode-loosen"
          aria-label={`让「${agent.name}」全部放行`}
          aria-disabled={sending || undefined}
          onClick={loosen}
        >
          全部放行
        </button>
      </div>
    </div>
  )
}
