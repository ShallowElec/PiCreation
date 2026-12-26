import { Field, Slider } from '../controls'
import type { EditorProps } from './fields'
import { FilmPreview, MaskPicker, useClip } from './FilmPreview'
import './filmSelections.css'

export function CleanEditor({ spec, media, store, result, set }: EditorProps<'clean'>) {
  const source = media[0]!
  const mask = media[1]
  const clip = useClip(source)
  const side = (pixels: number) => Math.max(1, Math.round(pixels * spec.scale))
  return (
    <div className="studio-picture studio-motion motion-editor film-tools film-selections">
      <div className="layout-workspace">
        <FilmPreview clip={clip} mask={mask} settings={spec} />
      </div>
      <aside>
        <section>
          <strong>消除范围</strong>
          <MaskPicker
            store={store}
            source={source}
            match="exact"
            mask={mask}
            result={result}
            pick={(file) => set(spec, file ? [source, file] : [source])}
          />
          <small>白色消除，黑色保留。同尺寸图片用于全片；动态蒙版须与原片同尺寸、同帧率、同帧数，可复用 EdgeTAM。</small>
          <Field label="蒙版扩张">
            <Slider
              name="蒙版扩张"
              min={0}
              max={64}
              step={1}
              value={spec.grow}
              format={(v) => `${v} px`}
              onCommit={(grow) => set({ ...spec, grow })}
            />
          </Field>
          <small>绿色为范围示意。透明处按黑底计算，以亮度 128 分界，再按原片像素向四周扩张，不羽化。需同时有消除区和保留区。</small>
        </section>
        <section>
          <strong>
            推理尺寸 · {side(source.width)} × {side(source.height)}
          </strong>
          <Field label="推理缩放">
            <Slider
              name="推理缩放"
              min={0.1}
              max={1}
              step={0.01}
              scale={100}
              format={(v) => `${Math.round(v * 100)}%`}
              value={spec.scale}
              onCommit={(scale) => set({ ...spec, scale })}
            />
          </Field>
          <Field label="处理窗口">
            <Slider
              name="处理窗口"
              min={10}
              max={80}
              step={1}
              value={spec.window}
              format={(v) => `${v} 帧`}
              onCommit={(window) => set({ ...spec, window })}
            />
          </Field>
          <small>
            内部补边至 8 的倍数，每边至少 128
            像素，处理后裁回。缩小画面或缩短重叠窗口可省显存，但可能损失细节或连贯性。只回填消除范围，保留原尺寸和原声。
          </small>
        </section>
        <section>
          <strong>ProPainter · 至少 2 帧</strong>
          <small>
            内存至少 8 GiB，CUDA 显存至少 4 GiB，CPU 较慢。半精度处理 50 帧时，640 × 480 约需 6 GB 显存，1280 × 720 约需 19 GB。
          </small>
          <small className="studio-caution">仅处理有权修改的内容。S-Lab 1.0 仅限非商业用途，商用须另获授权。</small>
        </section>
      </aside>
    </div>
  )
}
