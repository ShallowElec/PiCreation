import type { Settings } from '@picreation/kernel/shared/api'
import { canMake, placeOf, placesOf } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { needsText, tierName } from '../../labels'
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
  const save = (patch: Partial<Settings>) => act.saveSettings(store, patch)
  const model = backend.models.find((m) => m.id === settings.model)
  // Each model once, however many backends offer it: where it runs is a choice of its own, as on the canvas.
  const pictures = [...new Map(backend.models.filter((m) => canMake(backend, m.id, 'image')).map((m) => [m.id, m])).values()]
  const places = model ? placesOf(backend, model.id) : []
  const at = model && placeOf(backend, model.id)
  const where = backend.backends.find((b) => b.id === at)
  return (
    <Group title="默认参数">
      <Setting store={store} id="model">
        {pictures.length ? (
          <Choice
            value={settings.model}
            options={pictures.map((m) => ({ value: m.id, label: m.name }))}
            onChange={(id) => {
              const tiers = backend.models.find((m) => m.id === id)?.tiers ?? []
              save({
                model: id,
                tier: tiers.includes(settings.tier) ? settings.tier : tiers.includes('high') ? 'high' : (tiers[0] ?? ''),
              })
            }}
          />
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
