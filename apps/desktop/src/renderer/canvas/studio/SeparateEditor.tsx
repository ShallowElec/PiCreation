import { useState } from 'react'
import { ArrowBack, ArrowForward, Trash } from '../../icons'
import { Choice } from '../controls'
import type { EditorProps } from './fields'
import { FilmPreview, MaskPicker, useClip } from './FilmPreview'
import { CueInputs, StudioWave, type Span } from './StudioWave'

const limit = 32
const kinds = [
  { value: 'positive', label: '包含声音' },
  { value: 'negative', label: '排除声音' },
]

export function SeparateEditor({ store, spec, set, media, result }: EditorProps<'separate'>) {
  const source = media[0]!
  const { anchors } = spec
  const clip = useClip(source)
  const { time, duration, seek } = clip
  const [positive, include] = useState(true)
  const full = anchors.length >= limit
  const add = ([start, end]: Span) => {
    if (!full) set({ ...spec, anchors: [...anchors, { start, end, positive }] })
  }
  const addHere = () => {
    const start = Math.min(time, Math.max(0, duration - 0.04))
    add([start, Math.min(duration, start + 1)])
  }
  const update = (i: number, patch: Partial<(typeof anchors)[number]>) => {
    set({ ...spec, anchors: anchors.with(i, { ...anchors[i]!, ...patch }) })
  }
  const move = (i: number, by: number) => {
    const next = anchors.toSpliced(i, 1)
    next.splice(i + by, 0, anchors[i]!)
    set({ ...spec, anchors: next })
  }
  return (
    <div className="studio-picture studio-motion motion-editor film-tools">
      <div className="layout-workspace">
        <FilmPreview clip={clip} mask={media[1]} frames={source.kind === 'video'} />
        <div className="film-audio">
          <div className="studio-picture-row">
            <Choice
              label="标记类型"
              options={kinds}
              value={positive ? 'positive' : 'negative'}
              onChange={(v) => include(v === 'positive')}
            />
            <button className="btn" type="button" disabled={full || !duration} onClick={addHere}>
              在此添加标记
            </button>
          </div>
          <StudioWave source={source} time={time} anchors={anchors} positive={positive} seek={seek} {...(!full && { select: add })} />
          <small>{full ? '已达 32 段上限，请先移除标记。' : '点按波形定位，拖动添加标记。也可用方向键定位，回车选起止点。'}</small>
        </div>
      </div>
      <aside>
        <section>
          <strong>提取目标声 · 同时保留余音</strong>
          <small>在全局提示词里描述目标声，如 footsteps（脚步声）。素材最长 60 秒，时间和画面提示可选。</small>
          <small>
            请自行取得{' '}
            <a className="link" href="https://github.com/facebookresearch/sam-audio/blob/main/LICENSE" target="_blank" rel="noreferrer">
              SAM License
            </a>{' '}
            授权并导入权重，遵守适用的贸易管制和隐私要求。
          </small>
        </section>
        {source.kind === 'video' && (
          <section>
            <strong>画面引导</strong>
            <MaskPicker
              store={store}
              mask={media[1]}
              result={result}
              pick={(mask) => {
                const visual = mask ? (mask.kind === 'video' ? 'video' : 'image') : 'none'
                set({ ...spec, visual }, mask ? [source, mask] : [source])
              }}
            />
            <small>白色标出发声物体。使用同尺寸黑白图提取首帧主体，或使用同尺寸、同帧率、等长同步的黑白视频逐帧提取。</small>
          </section>
        )}
        <section>
          <div className="studio-motion-row">
            <strong>
              时间标记 · {anchors.length}/{limit}
            </strong>
            {anchors.length > 0 && (
              <button type="button" className="btn" onClick={() => set({ ...spec, anchors: [] })}>
                清空标记
              </button>
            )}
          </div>
          <small>标记用于提示声音特征，不裁剪音频。重叠时后面的标记优先，建议每段至少 0.04 秒。</small>
          {anchors.length > 0 && (
            <div className="film-cues">
              {anchors.map(({ start, end, positive }, i) => (
                <div key={i} className="film-cue-row">
                  <div className="studio-motion-row">
                    <button
                      type="button"
                      className="btn"
                      data-positive={positive}
                      aria-label={`切换标记 ${i + 1} 为${positive ? '排除' : '包含'}`}
                      onClick={() => update(i, { positive: !positive })}
                    >
                      {positive ? '+' : '−'}
                      {i + 1} {positive ? '包含' : '排除'}
                    </button>
                    <button type="button" className="btn" aria-label={`定位标记 ${i + 1}`} onClick={() => seek(start)}>
                      定位
                    </button>
                    <button type="button" className="btn" aria-label={`前移标记 ${i + 1}`} disabled={!i} onClick={() => move(i, -1)}>
                      <ArrowBack />
                    </button>
                    <button
                      type="button"
                      className="btn"
                      aria-label={`后移标记 ${i + 1}`}
                      disabled={i === anchors.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowForward />
                    </button>
                    <button
                      type="button"
                      className="btn"
                      aria-label={`删除标记 ${i + 1}`}
                      onClick={() => set({ ...spec, anchors: anchors.toSpliced(i, 1) })}
                    >
                      <Trash />
                    </button>
                  </div>
                  <CueInputs
                    label={`标记 ${i + 1}`}
                    duration={duration}
                    span={[start, end]}
                    set={([start, end]) => update(i, { start, end })}
                  />
                  {Math.ceil(start * 25) === Math.ceil(end * 25) && <small role="alert">标记未覆盖声音帧，请扩展到至少 0.04 秒。</small>}
                </div>
              ))}
            </div>
          )}
        </section>
      </aside>
    </div>
  )
}
