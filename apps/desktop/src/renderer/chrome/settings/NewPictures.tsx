import type { Settings } from '@picreation/kernel/shared/api'
import { canMake } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { needsText, tierName } from '../../labels'
import { placeAt } from '../../places/places'
import { useStore, type Store } from '../../store'
import { Chip } from '../../ui/labels'
import { Group, Row } from './primitives'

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
  const save = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch }
    store.set({ settings: next })
    void api.saveSettings(next).catch(act.failed)
  }
  const model = backend.models.find((m) => m.id === settings.model)
  const pictures = backend.models.filter((m) => canMake(backend, m.id, 'image'))
  // One row per backend that offers models, its own first; a cloud backend says so, and what it still needs.
  const groups = backend.backends.flatMap((b) => {
    const models = pictures.filter((m) => m.backend === b.id)
    return models.length ? [{ b, models }] : []
  })
  groups.sort((x, y) => Number(y.b.id === backend.id) - Number(x.b.id === backend.id))
  return (
    <Group title="默认参数">
      {groups.length ? (
        groups.map(({ b, models }) => (
          <Row
            key={b.id}
            className="model-row"
            label="模型"
            note={groups.length > 1 ? undefined : '新图片使用的生成模型。'}
            detail={
              (groups.length > 1 || b.cloud || b.missing) && (
                <span className="links">
                  {groups.length > 1 && <Chip>{b.name}</Chip>}
                  {b.cloud && <Chip>云端</Chip>}
                  {b.missing && (
                    <button className="link" onClick={() => store.set({ place: placeAt('plugins', b.plugin) })}>
                      {needsText(b.missing)}
                    </button>
                  )}
                </span>
              )
            }
          >
            <Choice
              value={settings.model}
              options={models.map((m) => ({ value: m.id, label: m.name }))}
              onChange={(id) => {
                const tiers = backend.models.find((m) => m.id === id)?.tiers ?? []
                save({
                  model: id,
                  tier: tiers.includes(settings.tier) ? settings.tier : tiers.includes('high') ? 'high' : (tiers[0] ?? ''),
                })
              }}
            />
          </Row>
        ))
      ) : (
        <Row label="模型" note="新图片使用的生成模型。">
          <span className="quiet">暂无可用模型</span>
        </Row>
      )}
      {model && (
        <Row label="质量档位" note="档位越高，画面越精细，耗时也越长。">
          <Choice
            value={settings.tier}
            options={model.tiers.map((t) => ({ value: t, label: tierName(t) }))}
            onChange={(tier) => save({ tier })}
          />
        </Row>
      )}
      <Row label="图片尺寸" note="宽 × 高，单位为像素。">
        <Choice
          value={`${settings.width}x${settings.height}`}
          options={SIZES.map(([w, h]) => ({ value: `${w}x${h}`, label: `${w} × ${h}` }))}
          onChange={(v) => {
            const [width, height] = v.split('x').map(Number)
            if (width && height) save({ width, height })
          }}
        />
      </Row>
      <Row label="每次生成张数" note="每次运行生成的候选图片数量。">
        <Choice
          value={String(settings.count)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => save({ count: Number(v) })}
        />
      </Row>
    </Group>
  )
}
