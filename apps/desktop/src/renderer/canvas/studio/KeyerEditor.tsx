import type { EditorProps } from './fields'
import { FilmPreview, MaskPicker, useClip } from './FilmPreview'
import './filmSelections.css'

export function KeyerEditor({ spec, media, store, result, set }: EditorProps<'keyer'>) {
  const source = media[0]!
  const mask = media[1]
  const clip = useClip(source)
  return (
    <div className="studio-picture studio-motion motion-editor film-tools film-selections">
      <div className="layout-workspace">
        <FilmPreview clip={clip} mask={mask} settings={spec} />
      </div>
      <aside>
        <section>
          <strong>前景引导 · {spec.hint === 'none' ? '自动识别' : spec.hint === 'image' ? '首帧' : '逐帧'}</strong>
          <MaskPicker
            store={store}
            source={source}
            mask={mask}
            result={result}
            pick={(file) => {
              const hint = !file ? 'none' : file.kind === 'image' ? 'image' : 'video'
              set({ ...spec, hint }, file ? [source, file] : [source])
            }}
          />
          <small>
            蒙版可选，白色保留、黑色去除。图片只引导首帧，有透明区域时按透明度取样。视频须与原片同尺寸、同帧率、同帧数，可复用 EdgeTAM。
          </small>
          <small>输出去绿边的透明视频，保留原声，另附灰度蒙版和前景视频。</small>
        </section>
        <section>
          <label className="studio-picture-row">
            <input
              type="checkbox"
              aria-label="低显存模式"
              checked={spec.lowMemory}
              onChange={(e) => set({ ...spec, lowMemory: e.target.checked })}
            />
            低显存模式
          </label>
          <small>{spec.lowMemory ? '缩短重叠窗口，分阶段推理。特征图暂存磁盘，速度较慢。' : '根据显存自动选择处理窗口。'}</small>
          <small>需要支持 BF16 的 NVIDIA RTX 30 系列或更新显卡。1440p 以内至少 4 GB 显存，4K 至少 6 GB。</small>
        </section>
        <section>
          <strong>CorridorKey 2.0 · Corridor Digital LLC</strong>
          <small className="studio-caution">
            获许可的成片可商用；禁止重新打包、转售或提供付费推理。上财年含关联方营收超过 2,000
            万美元的公司须为每名用户购买席位。集成到商业软件须事先取得书面许可。
          </small>
        </section>
      </aside>
    </div>
  )
}
