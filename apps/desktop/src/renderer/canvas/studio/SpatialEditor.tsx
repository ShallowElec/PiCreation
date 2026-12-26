import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useState } from 'react'
import { Play, Trash } from '../../icons'
import { Choice, Field, Slider } from '../controls'
import { DirectorAsset } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'
import { Preview } from './Preview'
import './pictureSurface.css'
import './motionTools.css'
import './castEditors.css'

type Props = EditorProps<'spatial'>
type Shot = Props['spec']
const FPS = 24
const paths = [
  { value: 'push', label: '推进' },
  { value: 'orbit', label: '环绕' },
  { value: 'slide', label: '横移' },
]
const distance = (path: Shot['path'], amount: number) => {
  const n = Number(((path === 'push' ? 15 : 8) * amount).toFixed(2))
  return path === 'orbit' ? `向右环绕 ${n}°` : `${path === 'push' ? '向前推进' : '向右横移'} ${n}%`
}

/** The renderer samples both endpoints of a smoothstep. Plot travel, not a simulated crop of the input image. */
function ShotProgress({ path, amount, seconds }: Shot) {
  const [frame, seek] = useState(0)
  const [origin, play] = useState<number>()
  const last = FPS * seconds - 1
  const t = frame / last
  const travel = amount * t * t * (3 - 2 * t)
  const end = 68 - amount * 62
  useLayoutEffect(() => {
    if (origin === undefined) return
    let id: number
    const tick = (now: number) => {
      const next = Math.min(last, Math.floor((Math.max(0, now - origin) * FPS) / 1000))
      seek(next)
      if (next < last) id = requestAnimationFrame(tick)
      else play(undefined)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [origin, last])
  const toggle = () => {
    if (origin !== undefined) return play(undefined)
    const from = frame === last ? 0 : frame
    seek(from)
    play(performance.now() - (from * 1000) / FPS)
  }
  return (
    <section className="cast-progress" aria-label="镜头进程">
      <div className="studio-motion-row">
        <strong>镜头进程</strong>
        <small>落幅 · {distance(path, amount)}</small>
      </div>
      <svg aria-hidden="true" viewBox="0 0 200 74" preserveAspectRatio="none">
        <path d="M4 6H196 M4 37H196 M4 68H196" stroke="var(--ui-hair)" />
        <path d={`M4 68C68 68 132 ${end} 196 ${end}`} stroke="var(--ui-dim)" strokeWidth="2" />
        <path d={`M${4 + 192 * t} 68V${68 - 62 * travel}`} stroke="var(--pia-sun)" />
        <circle cx={4 + 192 * t} cy={68 - 62 * travel} r="3" fill="var(--pia-sun)" />
      </svg>
      <div className="studio-picture-row">
        <button type="button" className="btn" aria-label={origin === undefined ? '演示运镜' : '暂停运镜'} onClick={toggle}>
          <Play playing={origin !== undefined} />
        </button>
        <input
          type="range"
          aria-label="运镜进度"
          aria-valuetext={`第 ${frame + 1} 帧，${distance(path, travel)}`}
          min={0}
          max={last}
          value={frame}
          onChange={(e) => {
            play(undefined)
            seek(Number(e.target.value))
          }}
        />
        <small>{(frame / FPS).toFixed(2)} 秒</small>
      </div>
      <div className="studio-motion-row">
        <small>
          {frame + 1} / {last + 1} 帧
        </small>
        <span>{distance(path, travel)}</span>
      </div>
      <small>
        {path === 'orbit' ? '围绕首图中心的中位深度点运镜。' : '位移按首图中位深度计算。'}
        起落缓慢，中段加速。幅度越大，遮挡处越容易出现接缝。
      </small>
    </section>
  )
}

function matrix(values: number[], width: number) {
  return [0, 1, 2]
    .map((i) =>
      values
        .slice(i * width, (i + 1) * width)
        .map((v) => Number(v.toFixed(5)))
        .join('   '),
    )
    .join('\n')
}

/** Historical cameras and depth maps belong to the original order, even while the draft is being reordered. */
function CameraResult({ result, media }: Pick<Props, 'result' | 'media'>) {
  const [index, select] = useState(0)
  const cameras = result?.studioData?.cameras
  if (!result || !cameras) return null
  const saved = result.made?.recipe.creation?.studio
  const originals = saved?.spec.kind === 'spatial' && saved.media.length === cameras.length ? saved.media : undefined
  const same = originals?.length === media.length && originals.every((m, i) => m.asset === media[i]!.asset)
  const original = originals?.[index]
  const depth = result.extras?.length === cameras.length ? result.extras[index] : undefined
  const { intrinsics: k, extrinsics: e } = cameras[index]!
  // World-to-camera [R|t] puts the optical center at -Rᵀt in world space.
  const position = [0, 1, 2].map((i) => Number((-(e[i]! * e[3]! + e[i + 4]! * e[7]! + e[i + 8]! * e[11]!)).toFixed(4)))
  return (
    <section className="cast-camera" aria-label="所选结果的相机参数">
      <strong>所选结果 · {cameras.length} 个机位</strong>
      {!same && <small className="studio-caution">与当前输入不一致，参数仅对应生成时的原视角顺序。</small>}
      <select aria-label="查看结果机位" value={index} onChange={(e) => select(Number(e.target.value))}>
        {cameras.map((_, i) => (
          <option key={i} value={i}>
            原视角 {i + 1}
            {i === 0 ? ' · 起始机位' : ''}
          </option>
        ))}
      </select>
      <div className="studio-picture-row">
        {original && <DirectorAsset key={original.asset} item={original} label={`原视角 ${index + 1}`} />}
        {depth && <DirectorAsset key={depth.asset} item={depth} label={`对应深度图 ${index + 1}`} />}
      </div>
      {depth && <small>深度图近暗远亮，黑色为无效区域。</small>}
      <small>
        焦距 X / Y：{+k[0]!.toFixed(2)} / {+k[4]!.toFixed(2)} 像素
        <br />
        相对原视角 1 的坐标：{position.join('，')}
      </small>
      <details>
        <summary>相机矩阵</summary>
        <small>内参 · 原图像素</small>
        <pre>{matrix(k, 3)}</pre>
        <small>外参 · 世界到相机，右、下、前为正</small>
        <pre>{matrix(e, 4)}</pre>
        {depth && <small>16 位深度值除以 65535 后，与机位坐标使用同一相对单位。所有视角共用第 99.9 百分位的深度上限。</small>}
      </details>
    </section>
  )
}

export function SpatialEditor({ store, tool, media, spec, set, result }: Props) {
  const [selection, select] = useState<string>()
  const index = Math.max(
    0,
    media.findIndex((m) => m.asset === selection),
  )
  const source = media[index]!
  const limit = Math.min(12, tool.maxInputs ?? 12)
  const pick = (image: StudioMedia, at: number) => {
    if (media.some((m, i) => i !== at && m.asset === image.asset)) throw new Error('这张图已添加，请换一个拍摄角度')
    set(spec, at === media.length ? [...media, image] : media.with(at, image))
    select(image.asset)
  }
  return (
    <div className="studio-picture studio-motion cast-spatial">
      <div>
        <div className="studio-motion-row">
          <strong>
            场景视角 · {media.length}/{limit}
          </strong>
          {media.length < limit && (
            <MediaPicker store={store} kinds={['image']} label="添加视角" onPick={(image) => pick(image, media.length)} />
          )}
        </div>
        <Preview key={source.asset} media={source} label={index ? `视角 ${index + 1}` : '视角 1 · 起始机位'} />
        <div className="cast-views" role="group" aria-label="场景视角">
          {media.map((item, i) => (
            <button
              key={item.asset}
              type="button"
              aria-label={`查看视角 ${i + 1}`}
              aria-pressed={index === i}
              onClick={() => select(item.asset)}
            >
              <DirectorAsset item={item} label={`视角 ${i + 1}`} />
              <small>{i ? i + 1 : '1 · 起点'}</small>
            </button>
          ))}
        </div>
        <div className="studio-picture-row">
          <MediaPicker store={store} kinds={['image']} label={`更换视角 ${index + 1}`} onPick={(image) => pick(image, index)} />
          {index > 0 && (
            <button type="button" className="btn" onClick={() => set(spec, [source, ...media.toSpliced(index, 1)])}>
              设为起始视角
            </button>
          )}
          {media.length > 1 && (
            <button
              type="button"
              className="btn"
              aria-label={`移除视角 ${index + 1}`}
              data-tip="移除视角"
              onClick={() => set(spec, media.toSpliced(index, 1))}
            >
              <Trash />
            </button>
          )}
        </div>
        <small>至少两张同一静止场景的不同角度，保留重叠区域。首图决定起始机位，其他图补充空间信息，不按顺序切镜。</small>
        <small>各边 64–8192 像素，长短边比不超过 4:1，与首图宽高比相差不超过 2%。</small>
      </div>
      <aside>
        <section>
          <strong>运镜路径</strong>
          <Choice label="运镜路径" options={paths} value={spec.path} onChange={(path) => set({ ...spec, path: path as Shot['path'] })} />
          <Field label="运镜幅度">
            <Slider
              name="运镜幅度"
              min={0.01}
              max={1}
              step={0.01}
              scale={100}
              value={spec.amount}
              format={(v) => `${Math.round(v * 100)}%`}
              onCommit={(amount) => set({ ...spec, amount })}
            />
          </Field>
          <Field label="镜头时长">
            <Slider
              name="镜头时长"
              min={1}
              max={10}
              step={1}
              value={spec.seconds}
              format={(s) => `${s} 秒`}
              onCommit={(seconds) => set({ ...spec, seconds })}
            />
          </Field>
          <small>无声视频 · 24 帧/秒 · 长边至多 960 像素，每个视角另附一张深度图。</small>
        </section>
        <ShotProgress key={spec.seconds} {...spec} />
        <CameraResult key={result?.asset} result={result} media={media} />
      </aside>
    </div>
  )
}
