/**
 * Where a small tool runs when a platform does it, which gets the picture and charges: only once the person named it in
 * the tool's card (FirstUse.tsx). The press is theirs, in every project, and lasts until they take it back where the
 * model is chosen: a step's 模型 field or, as 选择对象 has none, the chip at the end of its row while a platform answers.
 */
import { useMemo } from 'react'
import { platformsFor } from '@picreation/kernel/shared/standing'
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
  /** Its model for the task, by the id a call names it by. */
  model: string
  name: string
  price: string
  /** The person named it; until then nothing goes there. */
  chosen: boolean
}

/** The platform that can do engine task `task` now: the one the person named, else the first; undefined with none. */
export function taskPlatform({ backend, preferences }: Pick<State, 'backend' | 'preferences'>, task: string): TaskPlatform | undefined {
  const platforms = platformsFor(backend, task)
  const able = backend.models.filter((m) => m.capabilities.includes(task) && platforms.some((b) => b.id === m.backend))
  const named = able.find((m) => m.id === preferences.taskModels[task])
  const model = named ?? able[0]
  const platform = platforms.find((b) => b.id === model?.backend)
  if (!model || !platform) return undefined
  return { model: model.id, name: platform.name, price: pricesText(model.prices), chosen: named !== undefined }
}

export function useTaskPlatform(store: Store, task: string): TaskPlatform | undefined {
  const backend = useStore(store, (s) => s.backend)
  const preferences = useStore(store, (s) => s.preferences)
  return useMemo(() => taskPlatform({ backend, preferences }, task), [backend, preferences, task])
}

/** Has small tool `task` run on platform model `model` from now on, or with '' on no platform. */
export function runTaskOn(store: Store, task: string, model: string): void {
  const { taskModels } = store.state.preferences
  if ((taskModels[task] ?? '') !== model) act.savePreferences(store, { taskModels: { ...taskModels, [task]: model } })
}

/** The chip that says `platform` answers the clicks, with the way back to this machine and what that has to fetch. */
export function ObjectPlace({ store, platform }: { store: Store; platform: TaskPlatform }) {
  const setup = useTaskNeed(store, OBJECT_TASKS)?.setup
  const here = useStore(store, (s) => OWN_MACHINE[s.server ? 'server' : 'here'].name)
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
              runTaskOn(store, OBJECT_TASK, '')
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
