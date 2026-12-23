/**
 * What a tool still needs on this machine the first time it is used: the model that does its task and, before any other
 * such tool has brought it, the Python environment that model runs on. The card names how much that downloads, one press
 * fetches all of it, and how far that has got shows in the same place; it is gone once the tool works. It stands wherever
 * the tool is offered and knows nothing of that place.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { taskSetup, type TaskSetup } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { reason } from '../actions/commands'
import { api } from '../bridge'
import { amount, bytes } from '../chrome/settings/primitives'
import { Close, IconButton } from '../icons'
import { holds, useStore, type State, type Store } from '../store'
import { FailureDetails } from '../ui/labels'
import { Meter } from '../ui/meters'

/** What this machine lacks for `tasks` (`taskSetup`), on a page that may fetch it: a server's member may not. */
export const setupOf = (s: Pick<State, 'principal' | 'backend' | 'envs' | 'components'>, tasks: readonly string[]) =>
  holds(s, 'admin') ? taskSetup(tasks, s.backend, s.envs, s.components) : undefined

/** `setupOf` as it changes; `tasks` stays the same array from one render to the next. */
export function useTaskSetup(store: Store, tasks: readonly string[]): TaskSetup | undefined {
  const principal = useStore(store, (s) => s.principal)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const components = useStore(store, (s) => s.components)
  return useMemo(() => setupOf({ principal, backend, envs, components }, tasks), [principal, backend, envs, components, tasks])
}

/**
 * The size of a setup as the card says it, to 5 MB: an environment's differs from one system to another, and its plugin
 * tells the largest.
 */
export const setupSize = (n: number): number => Math.max(1, Math.round(n / 5e6)) * 5e6

/**
 * The card for the tool that needs `tasks`; nothing once it needs no setup. `name` is the tool's, where the place does
 * not say it; `onCancel` puts the tool down, where it can be. `elsewhere` is a platform that could do it instead, where
 * the place has no 模型 field to choose it in. Nothing here stops with the card: a download goes on when the place it
 * stands in closes, and shows as far as it has got when it opens again.
 */
export function FirstUse({
  store,
  tasks,
  name,
  elsewhere,
  onCancel,
}: {
  store: Store
  tasks: readonly string[]
  name?: string
  elsewhere?: { name: string; price: string; onUse(): void } | undefined
  onCancel?(): void
}) {
  const setup = useTaskSetup(store, tasks)
  /**
   * The last press of 下载, until the kernel says how it goes: what was lacking then, and why the kernel refused, if it
   * did. One not refused counts as under way, as the kernel takes up one part after another.
   */
  const [press, setPress] = useState<{ at: TaskSetup; refused?: string }>()
  const coming = setup?.state === 'coming' || (!!press && press.refused === undefined && (press.at === setup || setup?.state === 'missing'))
  useEffect(() => {
    if (press && press.at !== setup && setup?.state !== 'missing') setPress(undefined)
  }, [setup, press])
  // What has come in full is lacking no more, as the environment while the model still comes; it stays in the whole, or
  // the figures would go back.
  const whole = useRef(0)
  whole.current = coming ? Math.max(whole.current, setup?.whole ?? 0) : 0
  if (!setup) return null

  const start = () => {
    setPress({ at: setup })
    const calls = [
      ...setup.envs.filter((e) => e.state !== 'installing').map((e) => api.envInstall(e.plugin, e.id)),
      ...setup.models
        .filter(({ item }) => item.state !== 'downloading')
        .map(({ backend, item }) => api.libraryCall('download', [item.id], backend)),
    ]
    for (const call of calls) call.catch((error: unknown) => setPress({ at: setup, refused: reason(error) }))
  }
  const stop = () => {
    for (const e of setup.envs) if (e.state === 'installing') void act.envs.cancel(e)
    for (const { backend, item } of setup.models) if (item.state === 'downloading') void act.library.cancel(item.id, backend)
  }
  const size = setupSize(whole.current)
  const come = whole.current && size * (1 - setup.left / whole.current)
  const problem = setup.state === 'failed' ? (setup.problem ?? '下载失败') : press?.refused
  const [title, verb] = setup.update ? ['更新需下载', '更新'] : ['首次使用需下载', '下载']
  return (
    <div className="first-use" role="group" aria-label={name ?? title}>
      {name && <strong>{name}</strong>}
      {coming ? (
        <>
          <Meter
            progress
            label="下载中"
            max={size}
            value={whole.current ? come : size}
            valueText={whole.current ? amount(come, size) : undefined}
          />
          <IconButton small label="取消" disabled={setup.state !== 'coming'} onClick={stop}>
            <Close size={16} />
          </IconButton>
        </>
      ) : (
        <>
          {problem === undefined ? (
            <span>
              {title}
              {setup.ask > 0 && (
                <>
                  约<span className="ui-mono"> {bytes(setupSize(setup.ask))}</span>
                </>
              )}
            </span>
          ) : (
            <span className="bad" role="alert">
              {problem}
            </span>
          )}
          <button className="pill primary" onClick={start}>
            {problem === undefined ? verb : '重试'}
          </button>
          {setup.details !== undefined && <FailureDetails text={setup.details} />}
          {elsewhere && (
            <button className="link" onClick={elsewhere.onUse}>
              用 {elsewhere.name}
              <span className="quiet-inline">{elsewhere.price}</span>
            </button>
          )}
          {onCancel && (
            <IconButton small label="取消" onClick={onCancel}>
              <Close size={16} />
            </IconButton>
          )}
        </>
      )}
    </div>
  )
}
