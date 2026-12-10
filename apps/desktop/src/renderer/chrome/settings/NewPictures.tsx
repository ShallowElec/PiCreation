import type { Settings } from '@picreation/kernel/shared/api'
import { defaultRecipe, placeOf, placesOf } from '@picreation/kernel/shared/image'
import { modelUnreached } from '@picreation/kernel/shared/standing'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Chip as Picker, Choice } from '../../canvas/controls'
import { ModelMenu, recipeRows, rowBlocker } from '../../canvas/ModelPicker'
import { modelTitle, needsText, tierName } from '../../labels'
import { placeAt } from '../../places/places'
import { useStore, type Store } from '../../store'
import { Chip } from '../../ui/labels'
import { Group, Setting } from './primitives'

const SIZES: [number, number][] = [
  [1024, 1024],
  [1024, 768],
  [768, 1024],
  [1344, 768],
  [768, 1344],
]

export function NewPictures({ store }: { store: Store }) {
  const settings = useStore(store, (s) => s.settings)
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const library = useStore(store, (s) => s.models.models)
  const gpu = useStore(store, (s) => s.gpu)
  const envs = useStore(store, (s) => s.envs)
  const save = (patch: Partial<Settings>) => act.saveSettings(store, patch)
  const model = backend.models.find((m) => m.id === settings.model)
  const rows = recipeRows(backend, defaultRecipe(settings, backend), [])
  // The default's model while it is offered, with why it cannot run where it cannot. Else the first the picker offers
  // that can run now, one whose platform the last check reached before one it did not, and none while none can,
  // rather than one that would fail, such as a file no engine here runs.
  const runs = rows.filter((r) => !rowBlocker(backend, envs, r))
  const shown = rows.find((r) => r.model.id === settings.model) ?? runs.find((r) => !modelUnreached(backend, r.model.id)) ?? runs[0]
  const recipe = { ...defaultRecipe(settings, backend), model: shown?.model.id ?? '' }
  const places = model ? placesOf(backend, model.id) : []
  const at = model && placeOf(backend, model.id)
  const where = backend.backends.find((b) => b.id === at)
  return (
    <Group title="默认参数">
      <Setting
        store={store}
        id="model"
        detail={
          // No model to start from: the one step that gives one is setting up an engine or a platform's key.
          !shown && (
            <button className="link" onClick={() => store.set({ place: placeAt('engine') })}>
              去引擎与平台
            </button>
          )
        }
      >
        {rows.length > 0 ? (
          // The canvas's own picker: the model a new picture gets in sight, the ones that cannot run folded away, and a
          // search for a library of many.
          <Picker label={modelTitle(backend, library, recipe)} title="新图片的模型">
            {(close) => (
              <ModelMenu
                store={store}
                doc={doc}
                info={backend}
                library={library}
                gpu={gpu}
                listed={rows}
                picked={recipe.model}
                tier={settings.tier}
                pick={(id) => {
                  const tiers = backend.models.find((m) => m.id === id)?.tiers ?? []
                  save({
                    model: id,
                    tier: tiers.includes(settings.tier) ? settings.tier : tiers.includes('high') ? 'high' : (tiers[0] ?? ''),
                  })
                }}
                close={close}
                onKeys={(plugin) => {
                  close()
                  store.set({ place: placeAt('engine', plugin) })
                }}
              />
            )}
          </Picker>
        ) : (
          <span className="quiet">暂无可用模型</span>
        )}
      </Setting>
      {model && places.length > 0 && (
        <Setting
          store={store}
          id="runsOn"
          detail={
            where &&
            (where.cloud || where.missing) && (
              <span className="links">
                {where.cloud && <Chip>云端</Chip>}
                {where.missing && (
                  <button className="link" onClick={() => store.set({ place: placeAt('engine', where.plugin) })}>
                    {needsText(where.missing)}
                  </button>
                )}
              </span>
            )
          }
        >
          {/* Several backends ask once which one runs it, as the canvas asks the first time the model is used. */}
          <Choice
            value={at ?? ''}
            options={places.map((p) => ({ value: p, label: backend.backends.find((b) => b.id === p)?.name ?? p }))}
            onChange={(p) => void api.runOn(model.id, p).catch(act.failed)}
          />
        </Setting>
      )}
      {/* A model with one tier has nothing to choose. */}
      {model && model.tiers.length > 1 && (
        <Setting store={store} id="tier">
          <Choice
            value={settings.tier}
            options={model.tiers.map((t) => ({ value: t, label: tierName(t) }))}
            onChange={(tier) => save({ tier })}
          />
        </Setting>
      )}
      <Setting store={store} id="size">
        <Choice
          value={`${settings.width}x${settings.height}`}
          options={SIZES.map(([w, h]) => ({ value: `${w}x${h}`, label: `${w} × ${h}` }))}
          onChange={(v) => {
            const [width, height] = v.split('x').map(Number)
            if (width && height) save({ width, height })
          }}
        />
      </Setting>
      <Setting store={store} id="count">
        <Choice
          value={String(settings.count)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => save({ count: Number(v) })}
        />
      </Setting>
    </Group>
  )
}
