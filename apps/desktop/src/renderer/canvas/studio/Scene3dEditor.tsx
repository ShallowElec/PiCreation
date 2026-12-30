import { thumbUrl } from '@picreation/kernel/shared/api'
import { newScene, sceneObject, type SceneObject, type SceneSpec } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { ArrowBack, ArrowForward, Cube, IconButton, Play, Plus, Trash } from '../../icons'
import { isEnter } from '../../keys'
import { Choice, Field, NumberField, Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { ObjectSurface, VectorField } from './ObjectSurface'
import { StudioColor } from './PictureSurface'
import { packScene, sceneEntries } from './sceneMedia'
import type { Placement } from './sceneViewModel'
import { SceneViewport } from './SceneViewport'
import './motionTools.css'
import './scene3d.css'

type Props = EditorProps<'scene3d'>
type Settings = Pick<Props, 'spec' | 'set'>
type Light = SceneSpec['lights'][number]
const panels = [
  { value: 'object', label: '对象' },
  { value: 'surface', label: '材质与绑定' },
  { value: 'camera', label: '镜头' },
  { value: 'lights', label: '灯光' },
  { value: 'output', label: '输出' },
]
const spots = [
  [0, 0],
  [1, 0],
  [-1, 0],
  [0, -1],
  [1, -1],
  [-1, -1],
] as const
const degrees = (angle: number) => `${+angle.toFixed(2)}°`

/** Playback is transient: only a pause or a seek changes the still frame in the recipe and undo history. */
function Stage({ spec, change, ready, ...view }: ComponentProps<typeof SceneViewport> & { ready: boolean; change(next: SceneSpec): void }) {
  const [sample, show] = useState<{ base: SceneSpec; frame: number }>()
  const last = spec.fps * spec.seconds - 1
  const playing = ready && sample?.base === spec
  const frame = playing ? sample.frame : spec.frame
  const from = spec.frame === last ? 0 : spec.frame
  useEffect(() => {
    if (!playing) {
      show(undefined)
      return
    }
    const start = performance.now()
    let previous = from
    let handle = requestAnimationFrame(function tick(now) {
      const next = from + Math.floor((Math.max(0, now - start) * spec.fps) / 1000)
      if (next > last) return show(undefined)
      if (next !== previous) show({ base: spec, frame: next })
      previous = next
      handle = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(handle)
  }, [playing, from, last, spec])
  const seek = (frame: number) => {
    show(undefined)
    if (frame !== spec.frame) change({ ...spec, frame })
  }
  return (
    <div className="scene-stage">
      <SceneViewport
        {...view}
        spec={playing ? { ...spec, frame } : spec}
        change={playing ? (next) => change({ ...next, frame: spec.frame }) : change}
      />
      <div className="studio-frames scene-transport" role="group" aria-label="场景时间轴">
        <button
          type="button"
          className="btn"
          aria-label={playing ? '暂停并选帧' : '播放场景'}
          data-tip={playing ? '暂停并选帧' : '播放场景'}
          disabled={!ready || !last}
          onClick={() => (playing ? seek(frame) : show({ base: spec, frame: from }))}
          onBlur={() => show(undefined)}
        >
          <Play playing={playing} />
        </button>
        <IconButton label="上一帧" disabled={!frame} onClick={() => seek(frame - 1)}>
          <ArrowBack />
        </IconButton>
        <input
          type="range"
          min={0}
          max={last}
          disabled={!last}
          value={frame}
          aria-label="场景寻帧"
          onChange={(e) => seek(Number(e.target.value))}
        />
        <IconButton label="下一帧" disabled={frame === last} onClick={() => seek(frame + 1)}>
          <ArrowForward />
        </IconButton>
        <NumberField name="帧号" min={0} max={last} value={frame} tip="帧号从 0 开始" onCommit={seek} />
        <small>
          共 {last + 1} 帧 · {(frame / spec.fps).toFixed(2)} 秒
        </small>
      </div>
      <div className="studio-motion-row scene-caption">
        <small>{playing ? '预演中 · 暂停选帧' : `环绕 ${degrees((spec.camera.orbit * frame) / Math.max(1, last))}`}</small>
        <small>
          {spec.width} × {spec.height} · {spec.output === 'image' ? `PNG · 第 ${spec.frame + 1} 帧` : `无声 WebM · ${spec.seconds} 秒`}
        </small>
      </div>
      {spec.objects.some((o) => o.rig?.motion !== undefined) && <small>新迁移的动作在渲染时计算，不包含在预演中。</small>}
    </div>
  )
}

function ObjectName({ value, rename }: { value: string; rename(name: string): void }) {
  const [draft, setDraft] = useState<string>()
  const commit = () => {
    const name = draft?.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim()
    if (name && name !== value) rename(name)
    setDraft(undefined)
  }
  return (
    <input
      aria-label="对象名称"
      maxLength={60}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (isEnter(e)) commit()
        else if (draft !== undefined && e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.preventDefault()
          setDraft(undefined)
        }
      }}
    />
  )
}

function levelHint(object: SceneObject, fit?: Placement['fit']) {
  if (!object.autoLevel) return '已关闭自动调整。'
  if (object.rig || fit?.bound) return '含骨骼或动画，已跳过自动调整。'
  if (!fit) return '仅在能可靠识别静态模型的底面时自动调整。'
  return fit.levelled ? '已按底面校正。' : '无需校正或底面不明确，保留原朝向。'
}

function Objects({
  spec,
  set,
  store,
  tool,
  media,
  index,
  select,
  surface,
  fit,
}: Props & { index: number; select(index: number, model?: StudioMedia): void; surface: boolean; fit?: Placement['fit'] }) {
  const { objects } = spec
  const object = objects[index]!
  const count = objects.length
  const canAdd = count < 6 && (!tool.maxInputs || media.length < tool.maxInputs)
  const edit = (patch: Partial<SceneObject>) => set({ ...spec, objects: objects.with(index, { ...object, ...patch }) })
  const arrange = (entries: ReturnType<typeof sceneEntries>, at: number) => {
    const [next, items] = packScene(spec, entries)
    set(next, items)
    select(at, items[at]!)
  }
  const add = (model: StudioMedia) => {
    const entries = sceneEntries(spec, media)
    let number = count + 1
    while (objects.some((o) => o.name === `对象 ${number}`)) number++
    const next = sceneObject(`对象 ${number}`)
    // Keep repeated models distinct without moving earlier placements or changing the camera.
    const [x, z] = spots.find(([x, z]) => !objects.some((o) => o.position[0] === x && o.position[2] === z))!
    next.position = [x, 0, z]
    entries.push({ object: next, model })
    arrange(entries, count)
  }
  const replace = (model: StudioMedia) => {
    const entries = sceneEntries(spec, media)
    const entry = entries[index]!
    if (entry.model.mesh === model.mesh) entries[index] = { ...entry, model }
    else {
      const { rig: _, ...placed } = object
      entries[index] = { object: placed, model, ...(entry.texture && { texture: entry.texture }) }
    }
    arrange(entries, index)
  }
  const move = (at: number) => {
    const entries = sceneEntries(spec, media)
    entries.splice(at, 0, ...entries.splice(index, 1))
    arrange(entries, at)
  }
  return (
    <>
      <section>
        <div className="studio-motion-row">
          <strong>
            场景对象 <small>{count} / 6</small>
          </strong>
          {canAdd && <MediaPicker store={store} meshOnly kinds={['image', 'video']} label="添加对象" onPick={add} />}
        </div>
        <div className="scene-objects" role="group" aria-label="场景对象">
          {objects.map((item, i) => {
            const model = media[i]!
            const thumbnail = model.kind === 'image' ? model.asset : model.poster
            return (
              <button
                key={i}
                type="button"
                aria-label={`选择对象 ${i + 1}`}
                aria-description={item.name}
                aria-pressed={index === i}
                data-tip={item.name}
                onClick={() => select(i)}
              >
                {thumbnail ? (
                  <img
                    key={thumbnail}
                    src={thumbUrl(thumbnail, 256)}
                    alt=""
                    draggable={false}
                    onError={(e) => {
                      e.currentTarget.hidden = true
                    }}
                  />
                ) : (
                  <Cube />
                )}
                <span>
                  {i + 1} · {item.name}
                </span>
              </button>
            )
          })}
        </div>
        {!surface && (
          <div className="scene-name">
            <ObjectName key={index} value={object.name} rename={(name) => edit({ name })} />
            <IconButton small label={`前移对象 ${index + 1}`} disabled={!index} onClick={() => move(index - 1)}>
              <ArrowBack />
            </IconButton>
            <IconButton small label={`后移对象 ${index + 1}`} disabled={index === count - 1} onClick={() => move(index + 1)}>
              <ArrowForward />
            </IconButton>
            <IconButton
              small
              label={`移除对象 ${index + 1}`}
              disabled={count === 1}
              onClick={() => arrange(sceneEntries(spec, media).toSpliced(index, 1), Math.min(index, count - 2))}
            >
              <Trash />
            </IconButton>
          </div>
        )}
      </section>
      {!surface && (
        <section key={index}>
          <div className="studio-motion-row">
            <strong>变换</strong>
            <button type="button" className="btn small" onClick={() => edit({ position: [0, 0, 0], rotation: [0, 0, 0], scale: 1 })}>
              重置变换
            </button>
          </div>
          <label className="studio-alpha">
            <input
              type="checkbox"
              aria-label="自动扶正并接地"
              checked={!!object.autoLevel}
              onChange={(e) => edit({ autoLevel: e.target.checked })}
            />
            自动扶正并接地
          </label>
          <small role="status">{levelHint(object, fit)}仍可手动变换，不修改原模型。</small>
          <VectorField label="位置" value={object.position} limit={20} step={0.01} onCommit={(position) => edit({ position })} />
          <VectorField label="旋转" value={object.rotation} limit={360} step={1} onCommit={(rotation) => edit({ rotation })} />
          <Field label="缩放">
            <Slider
              name="缩放"
              min={0.01}
              max={10}
              step={0.01}
              format={(v) => `${+v.toFixed(3)}×`}
              value={object.scale}
              onCommit={(scale) => edit({ scale })}
            />
          </Field>
          <small>Y 轴向上，旋转单位为度。导入的场景按一个对象放置。</small>
          <MediaPicker store={store} meshOnly kinds={['image', 'video']} label="更换对象模型" onPick={replace} />
          {object.rig && <small className="studio-caution">更换模型将移除这个对象的绑定和动作。</small>}
        </section>
      )}
    </>
  )
}

function Camera({ spec, set }: Settings) {
  const { camera } = spec
  const edit = (patch: Partial<SceneSpec['camera']>) => set({ ...spec, camera: { ...camera, ...patch } })
  return (
    <>
      <section>
        <div className="studio-motion-row">
          <strong>透视相机</strong>
          <button type="button" className="btn small" onClick={() => set({ ...spec, camera: newScene().camera })}>
            重置镜头
          </button>
        </div>
        <VectorField label="相机位置" value={camera.position} limit={20} step={0.01} onCommit={(position) => edit({ position })} />
        <VectorField label="注视点" value={camera.target} limit={20} step={0.01} onCommit={(target) => edit({ target })} />
        <Field label="垂直视角">
          <Slider name="垂直视角" min={10} max={100} step={1} format={degrees} value={camera.fov} onCommit={(fov) => edit({ fov })} />
        </Field>
      </section>
      <section>
        <strong>环绕运镜</strong>
        <Field label="环绕角度">
          <Slider
            name="环绕角度"
            min={-360}
            max={360}
            step={1}
            format={degrees}
            value={camera.orbit}
            onCommit={(orbit) => edit({ orbit })}
          />
        </Field>
        <small>从首帧机位绕注视点的 Y 轴旋转，末帧达到设定角度。负值反向，0° 固定机位。</small>
      </section>
    </>
  )
}

function Lighting({ spec, set }: Settings) {
  const { lights } = spec
  const edit = (i: number, patch: Partial<Light>) => set({ ...spec, lights: lights.with(i, { ...lights[i]!, ...patch }) })
  const add = () => {
    const presets: Light[] = [
      newScene().lights[0]!,
      { position: [-4, 2, 3], color: '#FFFFFF', power: 1 },
      { position: [0, 3, -4], color: '#FFFFFF', power: 2 },
    ]
    const light = presets.find((p) => !lights.some((l) => l.position.every((v, i) => v === p.position[i])))!
    set({ ...spec, lights: [...lights, light] })
  }
  return (
    <>
      <section>
        <strong>环境</strong>
        <div className="studio-picture-row">
          <StudioColor label="背景色" value={spec.background} change={(background) => set({ ...spec, background })} />
          <label className="studio-alpha">
            <input type="checkbox" aria-label="显示地面" checked={spec.floor} onChange={(e) => set({ ...spec, floor: e.target.checked })} />
            显示地面
          </label>
        </div>
        <Field label="环境光">
          <Slider name="环境光" min={0} max={3} step={0.01} value={spec.ambient} onCommit={(ambient) => set({ ...spec, ambient })} />
        </Field>
        {!spec.ambient && !lights.some((light) => light.power) && (
          <small className="studio-caution">当前没有光照，请调高环境光或灯光强度。</small>
        )}
      </section>
      <section>
        <div className="studio-motion-row">
          <strong>
            方向光 <small>{lights.length} / 3</small>
          </strong>
          {lights.length < 3 && (
            <button type="button" className="btn small" onClick={add}>
              <Plus />
              添加灯光
            </button>
          )}
        </div>
        <small>灯光从指定位置照向原点，距离不影响强度。</small>
      </section>
      {lights.map((light, i) => (
        <section key={i}>
          <div className="studio-motion-row">
            <StudioColor label={`灯光 ${i + 1} 颜色`} value={light.color} change={(color) => edit(i, { color })} />
            <IconButton small label={`移除灯光 ${i + 1}`} onClick={() => set({ ...spec, lights: lights.toSpliced(i, 1) })}>
              <Trash />
            </IconButton>
          </div>
          <VectorField
            label={`灯光 ${i + 1} 位置`}
            value={light.position}
            limit={20}
            step={0.01}
            onCommit={(position) => edit(i, { position })}
          />
          <Field label="强度">
            <Slider name={`灯光 ${i + 1} 强度`} min={0} max={20} step={0.01} value={light.power} onCommit={(power) => edit(i, { power })} />
          </Field>
        </section>
      ))}
    </>
  )
}

function Output({ spec, set }: Settings) {
  const duration = (seconds: number, fps: number) => set({ ...spec, seconds, fps, frame: Math.min(spec.frame, seconds * fps - 1) })
  return (
    <>
      <section>
        <strong>渲染到画布</strong>
        <Choice
          label="输出类型"
          options={[
            { value: 'image', label: '图片' },
            { value: 'video', label: '视频' },
          ]}
          value={spec.output}
          onChange={(value) => set({ ...spec, output: value === 'image' ? 'image' : 'video' })}
        />
        <div className="scene-pair">
          <Field label="宽度">
            <NumberField name="宽度" min={128} max={1920} step={2} value={spec.width} onCommit={(width) => set({ ...spec, width })} />
          </Field>
          <Field label="高度">
            <NumberField name="高度" min={128} max={1920} step={2} value={spec.height} onCommit={(height) => set({ ...spec, height })} />
          </Field>
        </div>
        <small>各边 128–1920 像素，奇数向下取整为偶数。</small>
      </section>
      <section>
        <strong>时间轴 · {spec.fps * spec.seconds} 帧</strong>
        <div className="scene-pair">
          <Field label="帧率">
            <NumberField name="帧率" min={1} max={30} value={spec.fps} onCommit={(fps) => duration(spec.seconds, fps)} />
          </Field>
          <Field label="时长">
            <NumberField name="时长" min={1} max={12} value={spec.seconds} onCommit={(seconds) => duration(seconds, spec.fps)} />
          </Field>
        </div>
        <small>
          每秒 1–30 帧 · 时长 1–12 秒。{spec.output === 'image' ? '图片取时间轴上选中的一帧。' : '视频从首帧开始渲染，不含声音。'}
        </small>
      </section>
      <section>
        <strong>同时保存 GLB 模型</strong>
        <small>模型保留对象、材质和骨骼动画。灯光、地面和镜头保存在配方中，复用配方可分别编辑各个对象。</small>
      </section>
    </>
  )
}

export function Scene3dEditor(props: Props) {
  const { media, spec, set } = props
  const [page, open] = useState('object')
  const inspector = useRef<HTMLElement>(null)
  const [selection, select] = useState({ index: 0, model: media[0]! })
  const [fits, fit] = useState<Placement['fit'][]>([])
  const [joint, point] = useState<number>()
  // Model references survive transform edits and history navigation, including an undo of reordering.
  const slot = media[selection.index] === selection.model ? selection.index : media.indexOf(selection.model)
  const index = slot >= 0 && slot < spec.objects.length ? slot : Math.min(selection.index, spec.objects.length - 1)
  const surface = page === 'surface'
  const active = surface && spec.objects[index]!.rig ? joint : undefined
  const panel = (page: string) => {
    open(page)
    point(undefined)
    inspector.current?.scrollTo({ top: 0 })
  }
  const choose = (index: number, model = media[index]!) => {
    select({ index, model })
    if (!surface && page !== 'object') panel('object')
    else point(undefined)
  }
  const selectJoint = (joint: number | undefined) => {
    if (joint !== undefined && !surface) panel('surface')
    point(joint)
  }
  return (
    <div className="studio-picture studio-motion studio-scene">
      <Stage
        media={media}
        spec={spec}
        index={index}
        select={choose}
        {...(active !== undefined && { joint: active })}
        selectJoint={selectJoint}
        change={set}
        ready={fits.length === spec.objects.length}
        onFit={fit}
      />
      <aside ref={inspector} aria-label="场景设置">
        <div className="scene-panels">
          <Choice options={panels} label="场景设置" value={page} onChange={panel} />
        </div>
        {(page === 'object' || surface) && <Objects {...props} index={index} select={choose} surface={surface} fit={fits[index]} />}
        {surface && <ObjectSurface key={index} {...props} index={index} fit={fits[index]} joint={active} selectJoint={selectJoint} />}
        {page === 'camera' && <Camera spec={spec} set={set} />}
        {page === 'lights' && <Lighting spec={spec} set={set} />}
        {page === 'output' && <Output spec={spec} set={set} />}
      </aside>
    </div>
  )
}
