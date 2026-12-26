import { readImage } from '@picreation/kernel/shared/image'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useMemo, useState } from 'react'
import { Hand, Trash } from '../../icons'
import { useStore } from '../../store'
import type { Point } from '../camera'
import { Field, Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import type { SurfaceStart } from './PictureSurface'
import { FrameBar, FrameSurface, unit } from './TrackEditor'

type Props = EditorProps<'portrait'>
type Portrait = Props['spec']
type Box = Portrait['face']
const neutral = { smile: 0, eyes: 0, mouth: 0, gazeX: 0, gazeY: 0, yaw: 0, pitch: 0, roll: 0 }
type Pose = typeof neutral
const presets: [string, Pose][] = [
  ['原貌', neutral],
  ['微笑', { ...neutral, smile: 0.7, eyes: -0.08 }],
  ['惊讶', { ...neutral, eyes: 0.6, mouth: 0.65 }],
  ['闭眼', { ...neutral, eyes: -1 }],
  ['斜瞥', { ...neutral, gazeX: 0.55, gazeY: -0.15 }],
  ['侧望', { ...neutral, yaw: 18, roll: -4 }],
]
const expressions = [
  ['smile', '笑容'],
  ['eyes', '睁眼'],
  ['mouth', '张嘴'],
] as const
const gaze = [
  ['gazeX', '水平视线'],
  ['gazeY', '垂直视线'],
] as const
const angles = [
  ['yaw', '转头'],
  ['pitch', '俯仰'],
  ['roll', '歪头'],
] as const
const controls = [...expressions, ...gaze, ...angles]
const samePose = (a: Portrait | Pose, b: Portrait | Pose) => controls.every(([key]) => (a[key] ?? 0) === (b[key] ?? 0))
const percent = (value: number) => `${Math.round(value * 100)}%`

function translate([l, t, r, b]: Box, dx: number, dy: number): Box {
  const x = Math.max(-l, Math.min(1 - r, dx))
  const y = Math.max(-t, Math.min(1 - b, dy))
  return [l + x, t + y, r + x, b + y]
}

function FaceFrame({ source, spec, setBox }: { source: StudioMedia; spec: Portrait; setBox: (box: Box) => void }) {
  const { width, height } = source
  const video = source.kind === 'video'
  const box = video ? spec.driverFace : spec.face
  const [frame, seek] = useState(0)
  const [preview, show] = useState<Box>()
  const face = preview ?? box
  const center = () => {
    const d = Math.min(width, height) / 4
    setBox([0.5 - d / width, 0.5 - d / height, 0.5 + d / width, 0.5 + d / height])
  }
  const start = ({ x, y, target, rect }: SurfaceStart) => {
    const corner = target.dataset?.corner
    const resize = (p: Point): Box | undefined => {
      if (box && corner === 'move') return translate(box, p.x - x, p.y - y)
      const a = box && corner ? box[corner.endsWith('w') ? 2 : 0] : x
      const b = box && corner ? box[corner.startsWith('n') ? 3 : 1] : y
      if (Math.abs(p.x - a) * rect.width < 3 || Math.abs(p.y - b) * rect.height < 3) return
      return [Math.min(a, p.x), Math.min(b, p.y), Math.max(a, p.x), Math.max(b, p.y)]
    }
    return {
      move: (p: Point) => show(resize(p)),
      cancel: () => show(undefined),
      end: (p: Point) => {
        const next = resize(p)
        show(undefined)
        if (next && (p.x !== x || p.y !== y)) setBox(next)
      },
    }
  }
  return (
    <>
      <FrameSurface
        source={source}
        frame={frame}
        label={video ? '驱动人脸' : '原图人脸'}
        revision={spec}
        description="拖框选脸，回车居中选框，方向键移动，按住 Shift 调整大小"
        onStart={start}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return
          const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
          const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
          if (e.key === 'Enter') center()
          else if (box && (dx || dy)) {
            const [l, t, r, b] = box
            if (e.shiftKey) {
              const right = unit(r + dx / width),
                bottom = unit(b + dy / height)
              if (right > l && bottom > t) setBox([l, t, right, bottom])
            } else setBox(translate(box, dx / width, dy / height))
          } else return
          e.preventDefault()
        }}
      >
        {face && (
          <div
            aria-hidden="true"
            className="layout-region active studio-face"
            style={{
              left: `${face[0] * 100}%`,
              top: `${face[1] * 100}%`,
              width: `${(face[2] - face[0]) * 100}%`,
              height: `${(face[3] - face[1]) * 100}%`,
            }}
          >
            <i data-corner="move" className="studio-face-grip">
              <Hand />
            </i>
            {['nw', 'ne', 'sw', 'se'].map((corner) => (
              <i key={corner} className="layout-handle" data-corner={corner} />
            ))}
          </div>
        )}
      </FrameSurface>
      {video ? (
        <FrameBar source={source} frame={frame} seek={seek} />
      ) : (
        <div className="layout-hint">拖框选中额头到下巴，拖手柄移动，拖角调整大小。</div>
      )}
    </>
  )
}

export function PortraitEditor({ store, spec, media, set }: Props) {
  const [driving, choose] = useState(false)
  const driver = media[1]
  const editingVideo = driving && !!driver
  const source = editingVideo ? driver : media[0]!
  const face = editingVideo ? 'driverFace' : 'face'
  const box = spec[face]
  const nodes = useStore(store, (s) => s.doc.nodes)
  const saved = useMemo(() => {
    const poses: { name: string; pose: Pose }[] = []
    for (const node of Object.values(nodes)) {
      const image = readImage(node)
      if (!image) continue
      const previous: Pose[] = []
      const add = (p: Portrait, label: string) => {
        if (previous.some((old) => samePose(old, p))) return
        // Neither face box, the performance, nor its strength belongs to a saved pose.
        const { smile, eyes, mouth, gazeX = 0, gazeY = 0, yaw, pitch, roll } = p
        const pose = { smile, eyes, mouth, gazeX, gazeY, yaw, pitch, roll }
        previous.push(pose)
        poses.push({ name: (image.name || '未命名') + label, pose })
      }
      const current = image.recipe?.creation?.studio?.spec
      if (current?.kind === 'portrait') add(current, '')
      image.results.forEach((r, i) => {
        const made = r.made?.recipe.creation?.studio?.spec
        if (made?.kind === 'portrait') add(made, ` · 结果 ${i + 1}`)
      })
    }
    return poses
  }, [nodes])
  const pick = (video?: StudioMedia) => {
    choose(!!video)
    if (video && video.asset === driver?.asset) return
    const { driverFace: _box, ...pose } = spec
    set(pose, video ? [media[0]!, video] : [media[0]!])
  }
  const control = ([key, label]: (typeof controls)[number]) => {
    const angle = key === 'yaw' || key === 'pitch' || key === 'roll'
    return (
      <Field key={key} label={label}>
        <Slider
          name={label}
          min={angle ? -30 : -1}
          max={angle ? 30 : 1}
          step={angle ? 1 : 0.01}
          value={spec[key] ?? 0}
          scale={angle ? 1 : 100}
          format={angle ? (v) => `${v}°` : percent}
          onCommit={(v) => set({ ...spec, [key]: v })}
        />
      </Field>
    )
  }
  return (
    <div className="studio-picture studio-motion">
      <div className="layout-workspace">
        <div className="layout-tools" role="group" aria-label="选择人脸">
          <button type="button" aria-pressed={!editingVideo} onClick={() => choose(false)}>
            人物原图
          </button>
          {driver && (
            <button type="button" aria-pressed={editingVideo} onClick={() => choose(true)}>
              表演视频
            </button>
          )}
          <small>
            {box ? `脸框 ${Math.round((box[2] - box[0]) * source.width)} × ${Math.round((box[3] - box[1]) * source.height)}` : '请拖框选脸'}
          </small>
        </div>
        <FaceFrame key={source.asset} source={source} spec={spec} setBox={(next) => set({ ...spec, [face]: next })} />
      </div>
      <aside>
        <section>
          <strong>表演视频</strong>
          <div className="studio-motion-row">
            <MediaPicker store={store} kinds={['video']} onPick={pick} label={driver ? '更换表演视频' : '选择表演视频'} />
            {driver && (
              <button type="button" className="btn" aria-label="移除表演视频" data-tip="移除表演视频" onClick={() => pick()}>
                <Trash />
              </button>
            )}
          </div>
          {driver && (
            <>
              <small>首帧宜用自然正脸。框住整张脸，拖动进度条检查人脸是否全程在框内。</small>
              <Field label="驱动强度">
                <Slider
                  name="驱动强度"
                  min={0}
                  max={2}
                  step={0.01}
                  value={spec.motion}
                  scale={100}
                  format={percent}
                  onCommit={(motion) => set({ ...spec, motion })}
                />
              </Field>
            </>
          )}
          {box && (box[2] - box[0]) * source.width < 128 && (
            <small className="studio-caution">脸部较小，建议使用脸宽至少 128 像素的素材。</small>
          )}
        </section>
        <section>
          <strong>表情与姿态</strong>
          <div className="studio-presets">
            {presets.map(([name, pose]) => (
              <button
                type="button"
                className="btn"
                key={name}
                aria-pressed={samePose(spec, pose)}
                onClick={() => set({ ...spec, ...pose })}
              >
                {name}
              </button>
            ))}
          </div>
          <select
            aria-label="复用表情"
            disabled={!saved.length}
            value=""
            onChange={(e) => set({ ...spec, ...saved[Number(e.target.value)]!.pose })}
          >
            <option value="" disabled>
              {saved.length ? '复用卡片的表情与姿态' : '暂无可复用的表情'}
            </option>
            {saved.map(({ name }, i) => (
              <option key={i} value={i}>
                {name}
              </option>
            ))}
          </select>
          {expressions.map(control)}
        </section>
        <section>
          <div className="studio-motion-row">
            <strong>视线</strong>
            <small>正值向右、向下</small>
          </div>
          {gaze.map(control)}
        </section>
        <section>
          <strong>头部姿态</strong>
          {angles.map(control)}
        </section>
      </aside>
    </div>
  )
}
