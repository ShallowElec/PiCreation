import { equal } from '@picreation/core'
import type { Result } from '@picreation/kernel/shared/image'
import { PICTURE_ID } from '@picreation/kernel/shared/mediaId'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useMemo, useState } from 'react'
import { Slider } from '../controls'
import { boxStyle, confidence } from './DetectedLines'
import { MediaPicker, type EditorProps } from './fields'
import { PictureSurface } from './PictureSurface'

type Props = EditorProps<'concept'>
const modes = { input: '输入图', combined: '合并选区', layer: '单独主体', mask: '黑白蒙版' }
type Mode = keyof typeof modes

/** The saved order is also the layer and mask order. Never zip a partial attachment list or sort just the scores. */
function previous(result: Result | undefined, source: StudioMedia) {
  const studio = result?.made?.recipe.creation?.studio
  const spec = studio?.spec
  const instances = result?.studioData?.instances
  if (!result || !instances?.length || (spec && spec.kind !== 'concept')) return
  if (source.asset !== result.asset && source.asset !== studio?.media[0]?.asset) return
  const preview = studioMedia(result)
  if (preview.kind !== 'image' || !PICTURE_ID.test(preview.asset)) return
  return { result, instances, preview, spec }
}

export function ConceptEditor({ media, store, spec, set, result }: Props) {
  const source = media[0]!
  const last = useMemo(() => previous(result, source), [result, source])
  const [selected, select] = useState(0)
  const [mode, inspect] = useState<Mode>('input')
  const count = last?.instances.length ?? 0
  const index = Math.min(selected, count - 1)
  const views: Partial<Record<Mode, StudioMedia>> = { input: source }
  if (last) {
    const {
      preview,
      result: { extras, layers },
    } = last
    if (preview.asset !== source.asset) views.combined = preview
    const layer = layers?.length === count && layers[index]
    const mask = extras?.length === count && extras[index]
    if (layer && PICTURE_ID.test(layer.asset) && layer.asset.endsWith('.png')) views.layer = { ...preview, asset: layer.asset }
    if (
      mask &&
      mask.kind === 'image' &&
      mask.width === preview.width &&
      mask.height === preview.height &&
      PICTURE_ID.test(mask.asset) &&
      mask.asset.endsWith('.png')
    )
      views.mask = mask
  }
  const view = views[mode] ? mode : 'input'
  const visible = views[view]!
  const individual = view === 'layer' || view === 'mask'
  return (
    <div className="studio-picture studio-vision">
      <div>
        <div className="studio-picture-row" role="group" aria-label="选区预览">
          {last ? (
            (Object.keys(modes) as Mode[]).map(
              (name) =>
                views[name] && (
                  <button type="button" className="btn small" key={name} aria-pressed={view === name} onClick={() => inspect(name)}>
                    {modes[name]}
                  </button>
                ),
            )
          ) : (
            <strong>待选区原图</strong>
          )}
          <MediaPicker
            store={store}
            label="更换选区原图"
            kinds={['image']}
            onPick={(image) => {
              inspect('input')
              select(0)
              set(spec, [image])
            }}
          />
        </div>
        <PictureSurface
          source={visible}
          className="studio-inspect"
          label="语义选区画布"
          description={last ? '点选主体，或用左右键切换主体' : '本次选区的输入图片'}
          onStart={() => undefined}
          onKeyDown={(e) => {
            if (!count || e.altKey || e.metaKey || e.ctrlKey) return
            if (e.key === 'ArrowRight') select((index + 1) % count)
            else if (e.key === 'ArrowLeft') select((index + count - 1) % count)
            else return
            e.preventDefault()
          }}
        >
          {!individual &&
            last?.instances.map(({ box, score }, i) => (
              <button
                key={i}
                type="button"
                tabIndex={-1}
                className="studio-detection"
                data-instance={i}
                aria-label={`定位主体 ${i + 1}，置信度 ${confidence(score)}`}
                aria-pressed={i === index}
                style={boxStyle(box)}
                onClick={() => select(i)}
              />
            ))}
        </PictureSurface>
        {last ? (
          <small role="status">
            上次选区 · {modes[view]} · 主体 {index + 1} / {count} · {confidence(last.instances[index]!.score)}
            {view === 'mask' ? ' · 白色为选中部分，黑色为背景。' : ' · 点击列表或用左右键切换。'}
          </small>
        ) : (
          <small>运行后可分别查看透明主体和黑白蒙版。未找到目标时，试着降低阈值或缩短选区词。</small>
        )}
      </div>
      <aside>
        <section>
          <label className="studio-vision-field">
            选区词
            <input
              aria-label="英文选区词"
              value={spec.query}
              placeholder="例如 red car"
              required
              maxLength={120}
              spellCheck={false}
              onChange={(e) => set({ ...spec, query: e.target.value })}
            />
          </label>
          <small>请用简短英文短语。也可以用中文告诉小派要选什么。</small>
        </section>
        <section>
          <div className="studio-picture-row">
            置信度阈值
            <Slider
              name="置信度阈值"
              min={0}
              max={1}
              step={0.01}
              value={spec.threshold}
              scale={100}
              format={(v) => `${Math.round(v * 100)}%`}
              onCommit={(threshold) => set({ ...spec, threshold })}
            />
          </div>
          <div className="studio-picture-row">
            主体上限
            <Slider name="主体上限" min={1} max={12} step={1} value={spec.limit} onCommit={(limit) => set({ ...spec, limit })} />
          </div>
          <small>阈值越高，保留的主体越少。上限不保证一定能找到这么多。</small>
        </section>
        {last && (
          <section>
            <strong>上次结果 · {count} 个主体</strong>
            {last.spec && (
              <small>
                {last.spec.query} · 阈值 {confidence(last.spec.threshold)} · 上限 {last.spec.limit}
              </small>
            )}
            {last.spec && !equal(last.spec, spec) && <small className="studio-warn">参数已改变，重新运行后才会更新选区。</small>}
            <div className="studio-readings">
              {last.instances.map(({ score }, i) => (
                <button
                  type="button"
                  key={i}
                  className="studio-reading"
                  aria-label={`选择主体 ${i + 1}`}
                  aria-pressed={index === i}
                  onClick={() => select(i)}
                >
                  <small>{i + 1}</small>
                  <span>主体 {i + 1}</span>
                  <small>{confidence(score)}</small>
                </button>
              ))}
            </div>
            {!views.mask && <small>没有与此主体对应的完整黑白蒙版。</small>}
            {!views.layer && <small>没有与此主体对应的完整透明图层。</small>}
          </section>
        )}
      </aside>
    </div>
  )
}
