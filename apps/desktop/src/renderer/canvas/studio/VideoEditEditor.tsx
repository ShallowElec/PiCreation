import { useMemo, useRef } from 'react'
import { Choice, Field, Slider } from '../controls'
import type { EditorProps } from './fields'
import { FilmFormat, FilmPreview, MaskPicker, useClip } from './FilmPreview'
import { CueInputs, StudioWave, type Span } from './StudioWave'

type Props = EditorProps<'videoEdit'>
const modes = [
  { value: 'paint', label: '局部重绘' },
  { value: 'repair', label: '局部修复' },
  { value: 'dub', label: '重新配音' },
]

export function VideoEditEditor({ store, spec, media, result, set }: Props) {
  const source = media[0]!
  const mask = media[1]
  const clip = useClip(source)
  const { duration, time } = clip
  const { lock, ...base } = spec
  const dub = spec.mode === 'dub'
  const previous = useRef(mask)
  const locked = useMemo(() => (lock ? [{ start: lock[0], end: lock[1], positive: true }] : []), [lock])
  const choose = (mode: Props['spec']['mode']) => {
    if (mode === 'dub') {
      previous.current = mask
      set({ ...base, mode }, [source])
    } else {
      const file = dub ? previous.current : mask
      set({ ...base, mode }, file ? [source, file] : [source])
    }
  }
  const retain = (lock: Span) => set({ ...base, lock })
  const add = () => {
    const length = Math.min(1, duration / 2)
    const start = Math.min(time, duration - length)
    retain([start, start + length])
  }
  return (
    <div className="studio-picture studio-motion motion-editor film-tools">
      <div className="layout-workspace">
        <FilmPreview clip={clip} mask={mask} settings={spec} />
        {dub && (
          <div className="film-audio">
            <StudioWave source={source} time={time} anchors={locked} seek={clip.seek} select={retain} />
            <small>拖选一段要保留的原声，其余部分重新配音。可用方向键定位，回车选起止点。</small>
          </div>
        )}
      </div>
      <aside>
        <section>
          <Choice options={modes} label="编辑方式" value={spec.mode} onChange={(v) => choose(v as Props['spec']['mode'])} />
          {dub ? (
            <>
              <div className="studio-motion-row">
                <strong>锁定原声</strong>
                {lock ? (
                  <button className="btn" type="button" onClick={() => set(base)}>
                    取消锁定
                  </button>
                ) : (
                  <button className="btn" type="button" disabled={!duration} onClick={add}>
                    锁定一段
                  </button>
                )}
              </div>
              {lock && (
                <>
                  <CueInputs label="锁定" duration={duration} span={lock} set={retain} />
                  <button className="btn" type="button" onClick={() => clip.seek(lock[0])}>
                    定位到锁定起点
                  </button>
                </>
              )}
              <small>在全局提示词中写下新对白和声音。无声片不可锁定，有声片不能锁定整段。</small>
            </>
          ) : (
            <>
              <strong>重绘范围</strong>
              <MaskPicker store={store} mask={mask} result={result} pick={(file) => set(spec, file ? [source, file] : [source])} />
              <small>同尺寸黑白图用于全片；动态蒙版还需与原片同帧率、同帧数。白色重绘，黑色保留。</small>
              <label className="studio-picture-row">
                <input
                  type="checkbox"
                  aria-label="反选蒙版"
                  checked={spec.invert}
                  onChange={(e) => set({ ...spec, invert: e.target.checked })}
                />
                反选蒙版
              </label>
              {(['grow', 'feather'] as const).map((key) => {
                const label = key === 'grow' ? '扩张' : '羽化'
                return (
                  <Field key={key} label={label}>
                    <Slider
                      name={label}
                      min={0}
                      max={64}
                      step={1}
                      format={(v) => `${v} px`}
                      value={spec[key]}
                      onCommit={(v) => set({ ...spec, [key]: v })}
                    />
                  </Field>
                )
              })}
              <Field label="重绘强度">
                <Slider
                  name="重绘强度"
                  min={0.01}
                  max={1}
                  step={0.01}
                  scale={100}
                  format={(v) => `${Math.round(100 * v)}%`}
                  value={spec.strength}
                  onCommit={(strength) => set({ ...spec, strength })}
                />
              </Field>
              <small>
                {spec.mode === 'repair' ? '修复人脸或手部细节，可从 55%–75% 开始。' : '在全局提示词中描述蒙版内的新画面。'}
                绿色预览仅示意范围。
              </small>
            </>
          )}
        </section>
        <FilmFormat source={source} spec={spec} change={(conform) => set({ ...spec, conform })} />
      </aside>
    </div>
  )
}
