/**
 * Where a small tool runs when that costs: on a platform, which gets the picture too, or on an engine of a server whose
 * owner set a price. Only once the person named it: in the 运行于 of a step's panel, or in the card of 选择对象, which has
 * no panel (FirstUse.tsx). The press is theirs, in every project, for that model there at the price beside it, and lasts
 * until it asks more or they take it back: in 运行于, in the step's 模型 or, for 选择对象, in the chip at the end of its row
 * while the platform answers.
 */
import { useMemo } from 'react'
import { equal } from '@picreation/core'
import type { Contribution, TaskPlace } from '@picreation/kernel/shared/api'
import { placeOf } from '@picreation/kernel/shared/image'
import { wordsIn } from '@picreation/kernel/shared/shotLength'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { costsNothing } from '@picreation/kernel/shared/models'
import { platformsFor, SMALL_TOOLS } from '@picreation/kernel/shared/standing'
import { asksNoMore, type Listed, type Step } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { bytes } from '../chrome/settings/primitives'
import { OWN_MACHINE, pricesText } from '../labels'
import { useStore, type State, type Store } from '../store'
import { Chip, MenuItem } from './controls'
import { setupSize, useTaskNeed } from './FirstUse'

type Settings = Step['settings']

/** The engine task of 选择对象. */
export const OBJECT_TASK = 'segment'
/** The engine tasks it needs. */
export const OBJECT_TASKS = [OBJECT_TASK] as const

interface TaskPlatform {
  /** Its model for the task there, as a call names it: with what the person agreed to, else with what it lists now. */
  place: Listed
  name: string
  price: string
  /** An engine of the server itself, which does it for a price. */
  engine: boolean
  /** The person named it, at no lower price than it has now; until then nothing goes there. */
  chosen: boolean
}

const isAt = (place: TaskPlace | undefined, m: { id: string; backend: string }) => place?.model === m.id && place.on === m.backend

/** What can do engine task `task` for its price now (`platformsFor`): the one the person named, else the first; undefined with none. */
function taskPlatform({ backend, preferences }: Pick<State, 'backend' | 'preferences'>, task: string): TaskPlatform | undefined {
  const platforms = platformsFor(backend, task)
  const able = platforms.flatMap((b) => backend.models.filter((m) => m.backend === b.id && m.capabilities.includes(task)))
  const named = able.find((m) => isAt(preferences.taskModels[task], m))
  const model = named ?? able[0]
  const platform = platforms.find((b) => b.id === model?.backend)
  if (!model || !platform) return undefined
  const agreed = preferences.taskModels[task]?.prices
  // Where it lists no price, only the kernel can tell, by a check, whether it asks more than they agreed to.
  const chosen = !!agreed && !!named && (!named.prices?.length || asksNoMore(agreed, named.prices))
  return {
    place: { on: platform.id, model: model.id, prices: chosen ? agreed : (model.prices ?? []) },
    name: platform.ownName ?? platform.name,
    price: pricesText(model.prices?.length || !chosen ? model.prices : agreed),
    engine: !platform.cloud,
    chosen,
  }
}

/** Whether model `id` costs where the person has it run, or, that not settled, at any place that offers it (`costsNothing`). */
export function isPaid(info: Pick<State['backend'], 'models' | 'backends' | 'runsOn'>, id: string): boolean {
  const on = placeOf(info, id)
  return info.models.some((m) => {
    const backend = m.id === id && (on === undefined || m.backend === on) && info.backends.find((b) => b.id === m.backend)
    return !!backend && !costsNothing(backend, m)
  })
}

export function useTaskPlatform(store: Store, task: string): TaskPlatform | undefined {
  const backend = useStore(store, (s) => s.backend)
  const preferences = useStore(store, (s) => s.preferences)
  return useMemo(() => taskPlatform({ backend, preferences }, task), [backend, preferences, task])
}

/** Has small tool `task` run at `place` from now on, or with none nowhere that costs. */
export function runTaskOn(store: Store, task: string, place?: Listed): void {
  if (equal(store.state.preferences.taskModels[task], place)) return
  act.savePreferences(store, { taskModels: { [task]: place ?? null } })
}

/**
 * `settings` as a new step of `c` on a picture of shot `shot` starts with them: a small tool runs on the model the person
 * has it run on for a price, and on no other that costs, though the step before, whose settings these are, still does.
 * What reads a text aloud has the shot's lines to read until something else is written there.
 */
export function startOn(
  state: Pick<State, 'backend' | 'preferences' | 'doc'>,
  c: Contribution<'editSteps'>,
  settings: Settings,
  shot: string | undefined,
): Settings {
  const models = Object.entries(c.data.settings).flatMap(([key, f]) => {
    if (f.type !== 'model' || !SMALL_TOOLS.has(f.task)) return []
    const platform = taskPlatform(state, f.task)
    const own = settings[key]
    return [[key, platform?.chosen ? platform.place.model : typeof own === 'string' && isPaid(state.backend, own) ? '' : own]]
  })
  const read = c.data.needs.includes('text-to-speech')
    ? Object.keys(settings).find((key) => c.data.settings[key]?.type === 'text')
    : undefined
  const lines =
    read !== undefined && settings[read] === '' && shot !== undefined ? wordsIn(shotAt(state.doc.nodes, shot)?.shot.sound ?? '') : []
  return { ...settings, ...Object.fromEntries(models), ...(lines.length && { [read!]: lines.join('\n') }) }
}

/**
 * The chip that says where small tool `tasks` runs: on this machine, which may still have to fetch what does it, or, once
 * `away`, on `platform` at what it asks now. Its list has both. `onPick` hears the model named there, or none.
 */
export function SmallToolPlace({
  store,
  tasks,
  platform,
  away,
  wide = false,
  onPick,
}: {
  store: Store
  tasks: readonly [string]
  platform: TaskPlatform
  away: boolean
  wide?: boolean
  onPick?(model: string): void
}) {
  const setup = useTaskNeed(store, tasks)?.setup
  // A server's own engine is on the server already: without its price the app takes what is free.
  const here = useStore(store, (s) => (platform.engine ? '自动' : OWN_MACHINE[s.server ? 'server' : 'here'].name))
  const there = (
    <>
      {platform.name}
      <span className="quiet-inline">{platform.price}</span>
    </>
  )
  const pick = (place?: Listed) => {
    onPick?.(place?.model ?? '')
    runTaskOn(store, tasks[0], place)
  }
  const choices = [
    { is: !away, place: undefined, label: here, size: setup?.ask },
    { is: away, place: platform.place, label: there },
  ]
  return (
    <Chip label={away ? there : here} name={`运行于：${away ? `${platform.name}，${platform.price}` : here}`} title="运行于" wide={wide}>
      {(close) =>
        choices.map(({ is, place, label, size }) => (
          <MenuItem
            key={place?.on ?? ''}
            picked={is}
            onPick={() => {
              if (!is) pick(place)
              close()
            }}
          >
            {label}
            {!!size && <span className="quiet-inline">需下载约 {bytes(setupSize(size))}</span>}
          </MenuItem>
        ))
      }
    </Chip>
  )
}
