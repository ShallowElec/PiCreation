import { studioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { Field, Slider } from '../controls'
import { DirectorAsset } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'
import './artEditors.css'

type Props = EditorProps<'tween'>

export function TweenEditor({ store, spec, media, set, result }: Props) {
  const first = media[0]!
  const last = media[1]
  const [view, inspect] = useState<number>()
  const saved = result?.made?.recipe.creation?.studio
  const previous = result && saved?.spec.kind === 'tween' ? result : undefined
  const reviewing = previous && view !== undefined
  const extra = view ? previous?.extras?.[view - 1] : undefined
  const total = spec.count + 2
  const reuse = (at: 0 | 1) => {
    if (!extra) return
    set(spec, media.toSpliced(at, 1, extra))
    inspect(undefined)
  }
  return (
    <div className="studio-picture studio-motion studio-art">
      <div className={reviewing ? undefined : 'cast-pair'}>
        {previous && (
          <div className="studio-picture-row art-span" role="group" aria-label="补间对照">
            <button type="button" className="btn" aria-pressed={view === undefined} onClick={() => inspect(undefined)}>
              当前首尾帧
            </button>
            <button type="button" className="btn" aria-pressed={view !== undefined} onClick={() => inspect(0)}>
              上次补间
            </button>
          </div>
        )}
        {reviewing ? (
          <>
            <Preview key={view} media={extra ?? studioMedia(previous)} label={extra ? `上次中间帧 ${view}` : '上次预览片'} />
            <div className="cast-views" role="group" aria-label="上次补间结果">
              <button type="button" aria-pressed={!view} onClick={() => inspect(0)}>
                预览片
              </button>
              {previous.extras?.map((item, i) => (
                <button
                  type="button"
                  key={i}
                  aria-label={`查看中间帧 ${i + 1}`}
                  aria-pressed={i + 1 === view}
                  onClick={() => inspect(i + 1)}
                >
                  <DirectorAsset item={item} label={`中间帧 ${i + 1}`} />
                  <small>{i + 1}</small>
                </button>
              ))}
            </div>
            {extra && (
              <div className="studio-picture-row">
                <button type="button" className="btn" onClick={() => reuse(0)}>
                  用作首帧
                </button>
                <button type="button" className="btn" onClick={() => reuse(1)}>
                  用作尾帧
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <section>
              <Preview key={first.asset} media={first} label="首帧" />
              <MediaPicker store={store} kinds={['image']} label="更换首帧" onPick={(item) => set(spec, media.with(0, item))} />
            </section>
            <section>
              {last ? <Preview key={last.asset} media={last} label="尾帧" /> : <div className="cast-empty">选择同尺寸的结束线稿</div>}
              <MediaPicker
                store={store}
                kinds={['image']}
                label={last ? '更换尾帧' : '选择尾帧'}
                onPick={(item) => set(spec, [first, item])}
              />
            </section>
          </>
        )}
        {last && (last.width !== first.width || last.height !== first.height) && (
          <small className="art-span" role="alert">
            首尾帧尺寸不同，请更换其中一张。
          </small>
        )}
      </div>
      <aside>
        <section>
          <strong>补间顺序</strong>
          <button
            type="button"
            className="btn"
            disabled={!last}
            onClick={() => {
              if (!last) return
              set(spec, [last, first])
              inspect(undefined)
            }}
          >
            交换首尾帧
          </button>
          <Field label="中间帧数">
            <Slider name="中间帧数" min={1} max={12} step={1} value={spec.count} onCommit={(count) => set({ ...spec, count })} />
          </Field>
          <Field label="帧率">
            <Slider name="帧率" min={1} max={30} step={1} value={spec.fps} onCommit={(fps) => set({ ...spec, fps })} />
          </Field>
        </section>
        <section aria-live="polite">
          <strong>
            预览片 · {total} 帧 · {+(total / spec.fps).toFixed(3)} 秒
          </strong>
          <div className="art-timing" aria-hidden="true">
            {Array.from({ length: total }, (_, i) => (
              <i key={i} />
            ))}
          </div>
          <div className="studio-motion-row">
            <small>首帧</small>
            <small>{spec.count} 张中间帧</small>
            <small>尾帧</small>
          </div>
          <small>每秒 {spec.fps} 帧。预览片包含首尾帧，另存的 PNG 仅含中间帧。</small>
        </section>
      </aside>
    </div>
  )
}
