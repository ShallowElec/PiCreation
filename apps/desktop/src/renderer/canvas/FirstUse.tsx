/**
 * What a tool still needs on this machine the first time it is used: the model that does its task and, before any other
 * such tool has brought it, the Python environment that model runs on. The card names how much that downloads, one press
 * fetches all of it, and how far that has got shows in the same place; it is gone once the tool works. Where nothing
 * can be fetched it says why no engine here does the task, and either way names a platform that would. It stands
 * wherever the tool is offered and knows nothing of that place.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { capabilityVerb } from '@picreation/kernel/shared/api'
import type { Worded } from '@picreation/kernel/shared/reason'
import { backendsFor, engineProblem, platformsFor, SMALL_TOOLS, taskSetup, type TaskSetup } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { api } from '../bridge'
import { amount, bytes } from '../chrome/settings/primitives'
import { Close, IconButton } from '../icons'
import { Said } from '../said'
import { holds, useStore, type State, type Store } from '../store'
import { Meter } from '../ui/meters'

/** What keeps this machine from a tool: what is to be fetched for it, else why no engine here does it (`needOf`). */
interface TaskNeed {
  setup?: TaskSetup
  why?: string
}

/**
 * What keeps this machine from `tasks`: what it lacks, on a page that may fetch it, as a server's member may not, else
 * for a small tool, which goes nowhere that costs by itself, why no engine here does it. Undefined where nothing does.
 */
function needOf(s: Pick<State, 'principal' | 'backend' | 'envs' | 'components'>, tasks: readonly string[]): TaskNeed | undefined {
  const { backend } = s
  const mayInstall = holds(s, 'admin')
  const setup = mayInstall ? taskSetup(tasks, backend, s.envs, s.components) : undefined
  if (setup) return { setup }
  const undone = backend.starting ? undefined : tasks.find((t) => SMALL_TOOLS.has(t) && !backendsFor(backend, t).length)
  if (undone === undefined) return undefined
  const engine = engineProblem(backend, undone, mayInstall)
  const free = platformsFor(backend, undone).length ? '免费' : ''
  return { why: engine ? `「${engine.name}」：${engine.problem}` : `没有能${capabilityVerb(undone)}的${free}引擎` }
}

/**
 * `needOf` as it changes; `tasks` stays the same array from one render to the next. While a backend starts nobody can
 * tell what lacks, so what was lacking before stays: another engine that starts takes no card away.
 */
export function useTaskNeed(store: Store, tasks: readonly string[]): TaskNeed | undefined {
  const principal = useStore(store, (s) => s.principal)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const components = useStore(store, (s) => s.components)
  const need = useMemo(() => needOf({ principal, backend, envs, components }, tasks), [principal, backend, envs, components, tasks])
  const last = useRef(need)
  if (!backend.starting) last.current = need
  return last.current
}

/**
 * The size of a setup as the card says it, to 5 MB: an environment's differs from one system to another, and its plugin
 * tells the largest.
 */
export const setupSize = (n: number): number => Math.max(1, Math.round(n / 5e6)) * 5e6

/**
 * The card for the tool that needs `tasks`; nothing once an engine here does them. `name` is the tool's, where the place
 * does not say it; `onCancel` puts the tool down, where it can be. `elsewhere` is what could do it instead for its
 * price, a platform or a server's own engine, which `onUse` names for it. Its button is the `bright` one of a page that
 * has no other to press before it. Nothing here stops with the card: a download goes on when the place it stands in
 * closes, and shows as far as it has got when it opens again.
 */
export function FirstUse({
  store,
  tasks,
  name,
  bright = false,
  elsewhere,
  onCancel,
}: {
  store: Store
  tasks: readonly string[]
  name?: string
  bright?: boolean
  elsewhere?: { name: string; price: string; onUse(): void } | undefined
  onCancel?(): void
}) {
  const need = useTaskNeed(store, tasks)
  const setup = need?.setup
  /**
   * The last press of 下载, until the kernel says how it goes: what was lacking then, and why the kernel refused, if it
   * did. One not refused counts as under way, as the kernel takes up one part after another.
   */
  const [press, setPress] = useState<{ at: TaskSetup; refused?: Worded }>()
  const pressed = !!press && press.refused === undefined && (press.at === setup || setup?.state === 'missing')
  const working = pressed || setup?.state === 'coming'
  const paused = !working && setup?.state === 'paused'
  // How far it is stays in sight while any of it comes, though the rest failed.
  const bar = working || paused || (setup?.state === 'failed' && setup.moving)
  useEffect(() => {
    if (press && press.at !== setup && setup?.state !== 'missing') setPress(undefined)
  }, [setup, press])
  // What has come in full is lacking no more, as the environment while the model still comes; it stays in the whole, or
  // the figures would go back.
  const whole = useRef(0)
  whole.current = bar ? Math.max(whole.current, setup?.whole ?? 0) : 0
  if (!need) return null
  const platform = elsewhere && (
    <button className="link" onClick={elsewhere.onUse}>
      用 {elsewhere.name}
      <span className="quiet-inline">{elsewhere.price}</span>
    </button>
  )
  const putDown = onCancel && (
    <IconButton small label="取消" onClick={onCancel}>
      <Close size={16} />
    </IconButton>
  )
  if (!setup)
    return (
      <div className="first-use" role="group" aria-label={name ?? need.why}>
        {name && <strong>{name}</strong>}
        <span>{need.why}</span>
        {platform}
        {putDown}
      </div>
    )

  const start = () => {
    setPress({ at: setup })
    const calls = [
      ...setup.envs.filter((e) => e.state !== 'installing').map((e) => api.envInstall(e.plugin, e.id)),
      ...setup.models
        .filter(({ item }) => item.state !== 'downloading' || item.paused)
        .map(({ backend, item }) => api.libraryCall('download', [item.id], backend)),
    ]
    for (const call of calls) call.catch((error: unknown) => setPress({ at: setup, refused: act.wordsOf(error) }))
  }
  const installing = setup.envs.filter((e) => e.state === 'installing')
  const downloading = setup.models.filter(({ item }) => item.state === 'downloading')
  const stoppable = installing.length + downloading.length > 0
  const stop = () => {
    for (const e of installing) void act.envs.cancel(e)
    for (const { backend, item } of downloading) void act.library.cancel(item.id, backend)
  }
  // All of it is here, and the engine has yet to take it up.
  const ready = !pressed && !setup.envs.length && !setup.models.length
  const size = setupSize(whole.current)
  const come = whole.current && size * (1 - setup.left / whole.current)
  const problem: Worded | undefined =
    setup.state === 'failed' ? { message: setup.problem ?? '下载失败', ...(setup.detail && { detail: setup.detail }) } : press?.refused
  const [title, verb] = setup.update ? ['更新需下载', '更新'] : ['首次使用需下载', '下载']
  // × stops what is on its way; with nothing to stop it puts the tool down, where that can be. It waits the moment until
  // all a press asked for is on its way: the kernel cannot stop a download it has not queued, which would then come.
  const cross = pressed ? undefined : stoppable ? stop : onCancel
  return (
    <div className="first-use" role="group" aria-label={name ?? title}>
      {name && <strong>{name}</strong>}
      {!working && problem !== undefined && (
        <span className="bad" role="alert">
          {problem.message}
        </span>
      )}
      {bar && (
        <span className="first-use-bar">
          <Meter
            progress
            label={ready ? '准备中' : paused ? '已暂停' : '下载中'}
            max={size}
            value={whole.current ? come : size}
            valueText={whole.current && !ready ? amount(come, size) : undefined}
          />
          {(cross || pressed) && (
            <IconButton small label="取消" disabled={!cross} onClick={() => cross?.()}>
              <Close size={16} />
            </IconButton>
          )}
        </span>
      )}
      {!working && (
        <>
          {!bar && problem === undefined && (
            <span>
              {title}
              {setup.ask > 0 && (
                <>
                  约<span className="ui-digits"> {bytes(setupSize(setup.ask))}</span>
                </>
              )}
            </span>
          )}
          <button className={`edit-action${bright ? '' : ' quiet'}`} onClick={start}>
            {problem !== undefined ? '重试' : paused ? '继续' : verb}
          </button>
          <Said text={problem?.detail} />
          {platform}
          {!bar && putDown}
        </>
      )}
    </div>
  )
}
