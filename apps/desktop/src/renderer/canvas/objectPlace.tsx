/**
 * Where a small tool runs when that costs: on a platform, which gets the picture too, or on an engine of a server whose
 * owner set a price. Only once the person named it in the tool's card (FirstUse.tsx). The press is theirs, in every
 * project, for that model there, and lasts until they take it back where the model is chosen: a step's 模型 field or,
 * as 选择对象 has none, the chip at the end of its row while the platform answers.
 */
import { useMemo } from 'react'
import type { TaskPlace } from '@picreation/kernel/shared/api'
import { placeOf } from '@picreation/kernel/shared/image'
import { costsNothing, platformsFor } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { bytes } from '../chrome/settings/primitives'
import { OWN_MACHINE, pricesText } from '../labels'
import { useStore, type State, type Store } from '../store'
import { Chip, MenuItem } from './controls'
import { setupSize, useTaskNeed } from './FirstUse'

/** The engine task of 选择对象. */
export const OBJECT_TASK = 'segment'
/** The engine tasks it needs. */
export const OBJECT_TASKS = [OBJECT_TASK] as const

interface TaskPlatform {
  /** Its model for the task there, as a call names it. */
  place: TaskPlace
  name: string
  price: string
  /** An engine of the server itself, which does it for a price. */
  engine: boolean
  /** The person named it; until then nothing goes there. */
  chosen: boolean
}

const isAt = (place: TaskPlace | undefined, m: { id: string; backend: string }) => place?.model === m.id && place.on === m.backend

/** What can do engine task `task` for its price now (`platformsFor`): the one the person named, else the first; undefined with none. */
export function taskPlatform({ backend, preferences }: Pick<State, 'backend' | 'preferences'>, task: string): TaskPlatform | undefined {
  const platforms = platformsFor(backend, task)
  const able = platforms.flatMap((b) => backend.models.filter((m) => m.backend === b.id && m.capabilities.includes(task)))
  const named = able.find((m) => isAt(preferences.taskModels[task], m))
  const model = named ?? able[0]
  const platform = platforms.find((b) => b.id === model?.backend)
  if (!model || !platform) return undefined
  return {
    place: { on: platform.id, model: model.id },
    name: platform.ownName ?? platform.name,
    price: pricesText(model.prices),
    engine: !platform.cloud,
    chosen: named !== undefined,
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
export function runTaskOn(store: Store, task: string, place?: TaskPlace): void {
  const { [task]: now, ...others } = store.state.preferences.taskModels
  if (now?.on === place?.on && now?.model === place?.model) return
  act.savePreferences(store, { taskModels: place ? { ...others, [task]: place } : others })
}

/** The chip that says `platform` answers the clicks, with the way back to this machine and what that has to fetch. */
export function ObjectPlace({ store, platform }: { store: Store; platform: TaskPlatform }) {
  const setup = useTaskNeed(store, OBJECT_TASKS)?.setup
  // A server's own engine is on the server already: without its price the app takes what is free.
  const here = useStore(store, (s) => (platform.engine ? '自动' : OWN_MACHINE[s.server ? 'server' : 'here'].name))
  return (
    <Chip label={platform.name} name={`运行于：${platform.name}`} title="运行于">
      {(close) => (
        <>
          <MenuItem picked onPick={close}>
            {platform.name}
          </MenuItem>
          <MenuItem
            picked={false}
            onPick={() => {
              runTaskOn(store, OBJECT_TASK)
              close()
            }}
          >
            {here}
            {!!setup?.ask && <span className="quiet-inline">需下载约 {bytes(setupSize(setup.ask))}</span>}
          </MenuItem>
        </>
      )}
    </Chip>
  )
}
