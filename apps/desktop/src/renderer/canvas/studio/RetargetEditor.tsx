import { Trash } from '../../icons'
import { Field, Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'

export function RetargetEditor({ store, media, spec, set }: EditorProps<'retarget'>) {
  const character = media[0]!
  const donor = media[1]
  const frames = donor?.duration && Math.round(donor.duration * 16)
  return (
    <div className="studio-picture studio-motion">
      <div className="cast-pair">
        <section>
          <Preview key={character.asset} media={character} label="人物全身图" />
          <MediaPicker store={store} kinds={['image']} label="更换人物全身图" onPick={(image) => set(spec, media.with(0, image))} />
        </section>
        <section>
          {donor ? (
            <Preview key={donor.asset} media={donor} label="动作视频" />
          ) : (
            <div className="cast-empty">选择一段能看清全身动作的单人视频</div>
          )}
          <div className="studio-picture-row">
            <MediaPicker
              store={store}
              kinds={['video']}
              label={donor ? '更换动作视频' : '选择动作视频'}
              onPick={(video) => set(spec, [character, video])}
            />
            {donor && (
              <button
                type="button"
                className="btn"
                aria-label="移除动作视频"
                data-tip="移除动作视频"
                onClick={() => set(spec, [character])}
              >
                <Trash />
              </button>
            )}
          </div>
        </section>
      </div>
      <aside>
        <section>
          <strong>动作来源</strong>
          <small>原图决定人物和画幅方向，视频提供姿势与节奏。两边都只留一人，头、手、脚尽量全程入画，避免遮挡或切镜。</small>
          <small>视频 1–60 秒，每秒不超过 60 帧。若有原声，成片会保留。</small>
          {!!frames && (
            <span className="ui-digits">
              成片 {frames} 帧 · {frames / 16} 秒 · 16 帧/秒
            </span>
          )}
        </section>
        <section>
          <strong>生成设置</strong>
          <Field label="采样步数">
            <Slider name="采样步数" value={spec.steps} min={1} max={60} step={1} onCommit={(steps) => set({ ...spec, steps })} />
          </Field>
          <small>建议从 30 步开始。步数越多，生成越慢。</small>
          <small>
            模型组件共约 30.2 GB。需 Windows 或 Linux x64，支持 BF16 的 NVIDIA 显卡，显存至少 12 GiB，内存至少 16 GiB（建议 24 GiB）。
          </small>
        </section>
      </aside>
    </div>
  )
}
