import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useRef } from 'react'
import { Choice } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { FilmFrame, FilmPreview, MaskPicker, useClip } from './FilmPreview'
import { StudioColor } from './PictureSurface'
import './filmSelections.css'

type Props = EditorProps<'matte'>
const backgrounds = [
  { value: 'transparent', label: '透明' },
  { value: 'color', label: '纯色' },
  { value: 'image', label: '图片' },
]

export function MatteEditor({ spec, media, store, result, set }: Props) {
  const source = media[0]!
  const mask = media[1]
  const image = media[2]
  const lastImage = useRef(image)
  const clip = useClip(source)
  const compose = (next: Props['spec'], file: StudioMedia | undefined, background = image ?? lastImage.current) => {
    lastImage.current = background
    const items = [source]
    if (file) {
      items.push(file)
      if (next.background === 'image' && background) items.push(background)
    }
    set(next, items)
  }
  return (
    <div className="studio-picture studio-motion motion-editor film-tools film-selections">
      <div className="layout-workspace">
        <FilmPreview clip={clip} mask={mask} settings={spec} background={image} />
      </div>
      <aside>
        <section>
          <strong>首帧人像蒙版</strong>
          <MaskPicker store={store} source={source} match="first" mask={mask} result={result} pick={(file) => compose(spec, file)} />
          <small>
            同尺寸图片或蒙版视频（含 EdgeTAM），只取首帧。白色保留人物，黑色去除背景，不能全白或全黑。有透明区域时按透明度取样。
          </small>
        </section>
        <section>
          <strong>合成背景</strong>
          <Choice
            label="合成背景"
            options={backgrounds}
            value={spec.background}
            onChange={(value) => compose({ ...spec, background: value as Props['spec']['background'] }, mask)}
          />
          {spec.background === 'image' &&
            (mask ? (
              <>
                {image && (
                  <div className="film-selection-image" style={{ backgroundColor: spec.color }}>
                    <FilmFrame key={image.asset} source={image} time={0} label="背景图" />
                  </div>
                )}
                <MediaPicker
                  store={store}
                  kinds={['image']}
                  label={image ? '更换背景图' : '选择背景图'}
                  onPick={(file) => compose(spec, mask, file)}
                />
                <small>背景图居中裁切铺满，透明处用底色填充。</small>
              </>
            ) : (
              <small>请先选择蒙版，再添加背景图。</small>
            ))}
          {spec.background === 'transparent' ? (
            <small>透明区域用深灰色预览，不会写入成片。</small>
          ) : (
            <StudioColor
              label={spec.background === 'color' ? '背景颜色' : '背景底色'}
              value={spec.color}
              change={(color) => set({ ...spec, color })}
            />
          )}
          <small>首帧预览只显示蒙版范围。精抠后保留原声，另附逐帧灰度蒙版和前景视频。</small>
        </section>
        <section>
          <strong>MatAnyone 2 · 原尺寸推理</strong>
          <small>720p 建议 NVIDIA 显存至少 6 GiB，更高分辨率需要更多显存。CPU 较慢。</small>
          <small className="studio-caution">S-Lab 1.0 仅限非商业用途；商用或商业再分发须另获授权。</small>
        </section>
      </aside>
    </div>
  )
}
