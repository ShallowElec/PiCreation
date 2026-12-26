import { shotShows } from '@picreation/kernel/shared/shots'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { ArrowBack, ArrowForward, IconButton, Trash } from '../../icons'
import { Choice } from '../controls'
import { DirectorAsset, DirectorBoard } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'
import './artEditors.css'

const styles = [
  { value: '0', label: '轮廓' },
  { value: '1', label: '细节' },
]

export function InkEditor({ store, tool, spec, media, set, result }: EditorProps<'ink'>) {
  const limit = Math.min(12, tool.maxInputs ?? 12)
  const [active, select] = useState(0)
  const [comparing, compare] = useState(false)
  const index = Math.min(active, media.length - 1)
  const image = media[index]!
  const number = index + 1
  const saved = result?.made?.recipe.creation?.studio
  // A line drawing belongs to its source at that position, not to the card's current recipe.
  const line =
    result && saved?.spec.kind === 'ink' && saved.spec.style === spec.style && saved.media[index]?.asset === image.asset
      ? index
        ? result.extras?.[index - 1]
        : studioMedia(result)
      : undefined
  const preview = comparing && line ? line : image
  const edit = (next: StudioMedia[], at: number) => {
    set(spec, next)
    select(at)
    compare(false)
  }
  const move = (to: number) => {
    const next = media.slice()
    next[index] = next[to]!
    next[to] = image
    edit(next, to)
  }
  return (
    <div className="studio-picture studio-motion studio-art">
      <div>
        <div className="studio-picture-row">
          <strong>
            原图 {number} / {media.length}
          </strong>
          {media.length < limit && (
            <MediaPicker store={store} kinds={['image']} label="添加原图" onPick={(item) => edit([...media, item], media.length)} />
          )}
          {line && (
            <button type="button" className="btn small" aria-pressed={comparing} onClick={() => compare(!comparing)}>
              {comparing ? '返回原图' : '对照上次提线'}
            </button>
          )}
        </div>
        <Preview key={preview.asset} media={preview} label={`${comparing && line ? '上次提线' : '原图'} ${number}`} />
        <div className="cast-views" role="group" aria-label="批量提线顺序">
          {media.map((item, i) => (
            <button
              type="button"
              key={`${i}:${item.asset}`}
              aria-label={`查看原图 ${i + 1}`}
              aria-pressed={index === i}
              onClick={() => select(i)}
            >
              <DirectorAsset item={item} label={`原图 ${i + 1}`} />
              <small>{i + 1}</small>
            </button>
          ))}
        </div>
        <div className="studio-picture-row">
          <IconButton small label={`前移原图 ${number}`} disabled={!index} onClick={() => move(index - 1)}>
            <ArrowBack />
          </IconButton>
          <IconButton small label={`后移原图 ${number}`} disabled={number === media.length} onClick={() => move(index + 1)}>
            <ArrowForward />
          </IconButton>
          <MediaPicker
            store={store}
            kinds={['image']}
            label={`更换原图 ${number}`}
            onPick={(item) => edit(media.with(index, item), index)}
          />
          <IconButton
            small
            label={`移除原图 ${number}`}
            disabled={media.length === 1}
            onClick={() => edit(media.toSpliced(index, 1), Math.min(index, media.length - 2))}
          >
            <Trash />
          </IconButton>
        </div>
      </div>
      <aside>
        <section>
          <strong>整组线条风格</strong>
          <Choice
            label="线条风格"
            options={styles}
            value={String(spec.style)}
            onChange={(value) => set({ kind: 'ink', style: value === '1' ? 1 : 0 })}
          />
          <small>{spec.style ? '保留更多发丝、褶皱和背景纹理。' : '提取主要轮廓，减少零碎纹理。'}</small>
          <small>最多 {limit} 张，按顺序输出原尺寸白底黑线 PNG。首张为主图，其余保存在同一张卡上。</small>
        </section>
        <DirectorBoard store={store}>
          {(cues, doc) => {
            const stills = cues.flatMap(({ shot }) => {
              const item = shotShows(doc, shot.id)?.source
              return item?.kind === 'image' && item.width && item.height
                ? [studioMedia({ ...item, width: item.width, height: item.height })]
                : []
            })
            return (
              <>
                <small>
                  所选 {cues.length} 镜中有 {stills.length} 张静态图。{stills.length > limit && '请缩短范围。'}
                </small>
                <button
                  type="button"
                  className="btn small"
                  disabled={!stills.length || stills.length > limit}
                  onClick={() => edit(stills, 0)}
                >
                  用分镜替换整组原图
                </button>
                {stills.length > 0 && media.length + stills.length <= limit && (
                  <button type="button" className="btn small" onClick={() => edit([...media, ...stills], media.length)}>
                    按分镜顺序追加
                  </button>
                )}
              </>
            )
          }}
        </DirectorBoard>
      </aside>
    </div>
  )
}
