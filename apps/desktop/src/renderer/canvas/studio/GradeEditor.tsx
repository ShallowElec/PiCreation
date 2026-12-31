import { cardTitle, readImage } from '@picreation/kernel/shared/image'
import { useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { useStore } from '../../store'
import { Field, Slider } from '../controls'
import { MediaPicker, StudioExport, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'
import './artEditors.css'

type Props = EditorProps<'grade'>
type Frame = { image: HTMLImageElement | HTMLVideoElement; time?: number }
const percent = (value: number) => `${+(value * 100).toFixed(1)}%`

// Decode little-endian samples once per look. The red coordinate varies fastest in the 17³ cube.
function cube(lut: string) {
  const bytes = atob(lut)
  const table = new Float32Array(bytes.length / 2)
  for (let i = 0; i < table.length; i++) table[i] = (bytes.charCodeAt(2 * i) + bytes.charCodeAt(2 * i + 1) * 256) / 257
  return table
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t

/** Same trilinear blend as the renderer, on a bounded copy of the decoded still or paused frame. */
function applyLook(data: Uint8ClampedArray, table: Float32Array, strength: number) {
  const row = 17 * 3
  const plane = row * 17
  const bilinear = (at: number, x: number, y: number) =>
    mix(mix(table[at]!, table[at + 3]!, x), mix(table[at + row]!, table[at + row + 3]!, x), y)
  for (let i = 0; i < data.length; i += 4) {
    const r = (data[i]! * 16) / 255
    const g = (data[i + 1]! * 16) / 255
    const b = (data[i + 2]! * 16) / 255
    const x = Math.min(15, Math.floor(r))
    const y = Math.min(15, Math.floor(g))
    const z = Math.min(15, Math.floor(b))
    const base = x * 3 + y * row + z * plane
    for (let c = 0; c < 3; c++) {
      const output = mix(bilinear(base + c, r - x, g - y), bilinear(base + c + plane, r - x, g - y), b - z)
      data[i + c] = mix(data[i + c]!, output, strength)
    }
  }
}

function GradedFrame({ frame, lut, strength }: { frame: Frame; lut: string; strength: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [failed, fail] = useState(false)
  const table = useMemo(() => cube(lut), [lut])
  const { image, time } = frame
  const width = 'videoWidth' in image ? image.videoWidth : image.naturalWidth
  const height = 'videoHeight' in image ? image.videoHeight : image.naturalHeight
  const scale = Math.min(1, 512 / Math.max(width, height))
  useLayoutEffect(() => {
    const surface = canvas.current!
    const ctx = surface.getContext('2d')
    if (!ctx) return fail(true)
    try {
      ctx.drawImage(image, 0, 0, surface.width, surface.height)
      const pixels = ctx.getImageData(0, 0, surface.width, surface.height)
      applyLook(pixels.data, table, strength)
      ctx.putImageData(pixels, 0, 0)
      fail(false)
    } catch (error) {
      if (!(error instanceof DOMException)) throw error
      fail(true)
    }
  }, [frame, image, table, strength])
  return (
    <figure className="studio-preview">
      <canvas
        ref={canvas}
        className="art-grade"
        hidden={failed}
        width={Math.max(1, Math.round(width * scale))}
        height={Math.max(1, Math.round(height * scale))}
        aria-label="调色预览"
      />
      {failed ? (
        <small role="alert">无法预览调色，请检查原素材。</small>
      ) : (
        <figcaption>
          调色预览 · {percent(strength)}
          {time !== undefined && ` · ${+time.toFixed(3)} 秒`}
        </figcaption>
      )}
    </figure>
  )
}

function Comparison({ media, store, spec, set }: Props) {
  const source = media[0]!
  const reference = media[1]
  const [frame, show] = useState<Frame | 'playing' | 'error'>()
  const decoded = ({ target }: SyntheticEvent) => {
    if (target instanceof HTMLImageElement) show({ image: target })
    else if (target instanceof HTMLVideoElement && target.paused && !target.seeking && target.readyState >= 2)
      show({ image: target, time: target.currentTime })
  }
  return (
    <div className="cast-pair">
      <section>
        <div
          className="art-source"
          onLoadCapture={decoded}
          onLoadedDataCapture={decoded}
          onSeekedCapture={decoded}
          onPauseCapture={decoded}
          onPlayCapture={() => show('playing')}
          onSeekingCapture={() => show(undefined)}
          onErrorCapture={() => show('error')}
        >
          <Preview media={source} label={source.kind === 'video' ? '调色原片' : '调色原图'} />
        </div>
        <MediaPicker store={store} kinds={['image', 'video']} label="更换调色素材" onPick={(item) => set(spec, media.with(0, item))} />
      </section>
      <section>
        {spec.lut ? (
          frame && typeof frame !== 'string' ? (
            <GradedFrame frame={frame} lut={spec.lut} strength={spec.strength} />
          ) : (
            <div className="cast-empty" role="status">
              {frame === 'error' ? '原素材无法读取' : source.kind === 'video' ? '暂停视频，查看当前帧的调色效果' : '正在读取原图…'}
            </div>
          )
        ) : reference ? (
          <Preview key={reference.asset} media={reference} label="色调参考图" />
        ) : (
          <div className="cast-empty">选择一张参考图，或复用项目中的调色表</div>
        )}
        <MediaPicker
          store={store}
          kinds={['image']}
          label={spec.lut ? '改用参考图' : reference ? '更换参考图' : '选择参考图'}
          onPick={(item) => set({ kind: 'grade', strength: spec.strength }, [source, item])}
        />
      </section>
    </div>
  )
}

export function GradeEditor(props: Props) {
  const { store, spec, media, set, result } = props
  const source = media[0]!
  const nodes = useStore(store, (s) => s.doc.nodes)
  const looks = useMemo(() => {
    const choices = new Map<string, { id: string; name: string }>()
    const add = (lut: string | undefined, id: string, name: string) => {
      if (lut && !choices.has(lut)) choices.set(lut, { id, name })
    }
    for (const node of Object.values(nodes)) {
      const card = readImage(node)
      if (!card) continue
      const title = cardTitle({ nodes }, card)
      card.results.forEach(({ studioData }, i) => add(studioData?.lut, `result:${i}:${node.id}`, `${title} · 结果 ${i + 1}`))
      const saved = card.recipe?.creation?.studio?.spec
      if (saved?.kind === 'grade') add(saved.lut, `card:${node.id}`, `${title} · 已存参数`)
    }
    add(result?.studioData?.lut, 'selected', '所选结果')
    return Array.from(choices, ([lut, choice]) => ({ lut, ...choice }))
  }, [nodes, result])
  const current = looks.find((look) => look.lut === spec.lut)
  return (
    <div className="studio-picture studio-motion studio-art">
      <Comparison {...props} key={source.asset} />
      <aside>
        <section>
          <strong>{spec.lut ? '套用调色表' : '匹配参考色调'}</strong>
          <Field label="调色强度">
            <Slider
              name="调色强度"
              min={0}
              max={1}
              step={0.001}
              scale={100}
              format={percent}
              value={spec.strength}
              onCommit={(strength) => set({ ...spec, strength })}
            />
          </Field>
          <small>0% 保留原色，100% 完整应用调色表。</small>
          {source.kind === 'video' && <small>{!spec.lut && '以首帧和参考图拟合色调。'}全片使用同一张调色表，保留原声和帧率。</small>}
        </section>
        <section>
          <strong>项目调色表</strong>
          {looks.length > 0 ? (
            <select
              aria-label="项目调色表"
              value={current?.id ?? ''}
              onChange={(e) => {
                const look = looks.find((entry) => entry.id === e.target.value)
                if (look) set({ ...spec, lut: look.lut }, [source])
              }}
            >
              <option value="" disabled>
                {spec.lut ? '已保存的调色表' : '选择卡片或历史结果'}
              </option>
              {looks.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          ) : (
            !spec.lut && <small>调色完成后，可在其他卡片上复用同一色调。</small>
          )}
          {spec.lut ? (
            <>
              <small>复用时无需参考图。导出的是完整调色表，不含强度设置。</small>
              <StudioExport data={{ lut: spec.lut }} format="cube" />
            </>
          ) : (
            looks.length > 0 && <small>选用调色表会替换参考图，保留当前素材和强度。</small>
          )}
        </section>
      </aside>
    </div>
  )
}
