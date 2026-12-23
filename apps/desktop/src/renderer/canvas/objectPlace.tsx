/**
 * Where 选择对象 runs: on an engine of this computer or, once the person chose that in its card (FirstUse.tsx), on a
 * platform, which charges. It is no step with a 模型 field to say so, so while a platform answers, a chip at the end of
 * the tool's row names it and leads back. The choice is the person's, in every project, for as long as the platform can.
 */
import { useMemo } from 'react'
import { backendsFor } from '@picreation/kernel/shared/standing'
import * as act from '../actions'
import { bytes } from '../chrome/settings/primitives'
import { pricesText } from '../labels'
import { useStore, type State, type Store } from '../store'
import { Chip, MenuItem } from './controls'
import { setupSize, useTaskSetup } from './FirstUse'

/** The engine tasks 选择对象 needs. */
export const OBJECT_TASKS = ['segment'] as const

interface ObjectPlatform {
  /** Its model that selects, by the id a call names it by. */
  model: string
  name: string
  price: string
  chosen: boolean
}

/** The platform that can select objects now: the one the person chose, else the first; undefined with none. */
export function objectPlatform({ backend, preferences }: Pick<State, 'backend' | 'preferences'>): ObjectPlatform | undefined {
  const platforms = backendsFor(backend, OBJECT_TASKS[0]).filter((b) => b.cloud)
  const able = backend.models.filter((m) => m.capabilities.includes(OBJECT_TASKS[0]) && platforms.some((b) => b.id === m.backend))
  const model = able.find((m) => m.id === preferences.objectModel) ?? able[0]
  const platform = platforms.find((b) => b.id === model?.backend)
  if (!model || !platform) return undefined
  return { model: model.id, name: platform.name, price: pricesText(model.prices), chosen: model.id === preferences.objectModel }
}

export function useObjectPlatform(store: Store): ObjectPlatform | undefined {
  const backend = useStore(store, (s) => s.backend)
  const preferences = useStore(store, (s) => s.preferences)
  return useMemo(() => objectPlatform({ backend, preferences }), [backend, preferences])
}

/** Has 选择对象 run on platform model `model` from now on, or with '' on this computer. */
export const selectOn = (store: Store, model: string): void => act.savePreferences(store, { objectModel: model })

/** The chip that says `platform` answers the clicks, with the way back to this computer and what that has to fetch. */
export function ObjectPlace({ store, platform }: { store: Store; platform: ObjectPlatform }) {
  const setup = useTaskSetup(store, OBJECT_TASKS)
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
              selectOn(store, '')
              close()
            }}
          >
            本机{!!setup?.ask && <span className="quiet-inline">需下载约 {bytes(setupSize(setup.ask))}</span>}
          </MenuItem>
        </>
      )}
    </Chip>
  )
}
