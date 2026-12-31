import { equal } from '@picreation/core'
import { autoJoints, defaultRig, sceneObject, sceneProblem, type SceneObject, type Vec3 } from '@picreation/kernel/shared/scene3d'
import { jointParents } from '@picreation/plugin-api'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Trash } from '../../icons'
import { Field, Slider } from '../controls'
import { DirectorAsset } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'
import { StudioColor } from './PictureSurface'
import { jointNames, packScene, sceneEntries, type SceneEntry } from './sceneMedia'
import './objectSurface.css'

interface VectorProps {
  label: string
  value: Vec3
  limit: number
  step: number
  onCommit(value: Vec3): void
}

/** Display rounded coordinates without quantizing the other two axes of a fitted or dragged point. */
export function VectorField({ label, value, limit, step, onCommit }: VectorProps) {
  const [draft, edit] = useState<{ axis: number; text: string }>()
  const commit = (axis: number, delta = 0) => {
    const typed = draft?.axis === axis ? draft.text.trim() : undefined
    if (typed === undefined && !delta) return
    edit(undefined)
    const start = typed === undefined ? value[axis]! : Number(typed)
    if (typed === '' || !Number.isFinite(start)) return
    const n = Math.max(-limit, Math.min(limit, Number((start + delta).toFixed(4))))
    if (n === value[axis]) return
    const next: Vec3 = [...value]
    next[axis] = n
    onCommit(next)
  }
  return (
    <div className="scene-vector" role="group" aria-label={label}>
      <span>{label}</span>
      <div>
        {['X', 'Y', 'Z'].map((axis, i) => (
          <label key={axis}>
            {axis}
            <input
              type="number"
              inputMode="decimal"
              aria-label={`${label} ${axis}`}
              min={-limit}
              max={limit}
              step="any"
              value={draft?.axis === i ? draft.text : Number(value[i]!.toFixed(4))}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => edit({ axis: i, text: e.target.value })}
              onBlur={() => commit(i)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape' && draft) {
                  e.preventDefault()
                  e.stopPropagation()
                  edit(undefined)
                } else if (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  commit(i, e.key === 'Enter' ? 0 : e.key === 'ArrowUp' ? step : -step)
                }
              }}
            />
          </label>
        ))}
      </div>
    </div>
  )
}

type Selection = {
  fit?: { height: number; width: number; bound: boolean }
  joint?: number
  selectJoint?(joint: number | undefined): void
}

function Joints({ fit, joint, selectJoint, joints, change }: Selection & { joints: Vec3[]; change(joints: Vec3[]): void }) {
  const [local, pick] = useState<number>()
  const selected = selectJoint ? joint : local
  const select = selectJoint ?? pick
  const coordinates = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (selected !== undefined) coordinates.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected])
  const fitted = useMemo(() => fit && autoJoints(fit.height, fit.width), [fit])
  const manual = joints.length > 0
  const points = manual ? joints : fitted
  const overlap = joints.findIndex(([x, y, z], i) => {
    const parent = joints[jointParents[i]!]
    return parent && Math.hypot(x - parent[0], y - parent[1], z - parent[2]) <= 0.0001
  })
  return (
    <>
      <div className="studio-motion-row">
        <span>
          {manual ? '手动校准' : '自动拟合'} · {jointNames.length} 个关节
        </span>
        {manual ? (
          <button type="button" className="btn" onClick={() => change([])}>
            恢复自动拟合
          </button>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={!fitted}
            onClick={() => {
              change(fitted!)
              select(selected ?? 0)
            }}
          >
            手动校准
          </button>
        )}
      </div>
      <div className="scene-joint" ref={coordinates}>
        <select
          aria-label="选择关节"
          value={selected ?? ''}
          onChange={(e) => select(e.target.value === '' ? undefined : Number(e.target.value))}
        >
          <option value="">整个模型</option>
          {jointNames.map((name, i) => (
            <option key={name} value={i}>
              {name}
            </option>
          ))}
        </select>
        {selected !== undefined && points && (
          <VectorField
            key={selected}
            label={jointNames[selected]!}
            value={points[selected]!}
            limit={3}
            step={0.01}
            onCommit={(point) => change(points.with(selected, point))}
          />
        )}
        {overlap >= 0 && (
          <small role="alert">
            请拉开{jointNames[overlap]}与{jointNames[jointParents[overlap]!]}的距离。
          </small>
        )}
      </div>
      <small>按角色自身区分左右。关节坐标相对模型，修改任一关节即转为手动校准。</small>
    </>
  )
}

const original = sceneObject('主体').material
const percent = (v: number) => `${Math.round(v * 100)}%`
const finishes = [
  ['roughness', '粗糙度', 0.6],
  ['metalness', '金属度', 0],
  ['relief', '凹凸强度'],
] as const

type Props = EditorProps<'scene3d'> & Selection & { index: number }

export function ObjectSurface({ store, spec, media, set, index, fit, joint, selectJoint }: Props) {
  const object = spec.objects[index]!
  const { material, rig } = object
  const texture = material.texture === undefined ? undefined : media[material.texture]
  const motion = rig?.motion === undefined ? undefined : media[rig.motion]
  const owner = spec.objects.find((other) => other.rig)
  const edit = (patch: Partial<SceneObject>) => set({ ...spec, objects: spec.objects.with(index, { ...object, ...patch }) })
  const paint = (patch: Partial<SceneObject['material']>) => edit({ material: { ...material, ...patch } })
  const replace = (patch: Partial<SceneEntry>) => {
    const entries = sceneEntries(spec, media)
    entries[index] = { ...entries[index]!, ...patch }
    const [next, files] = packScene(spec, entries)
    if (patch.texture || patch.motion) {
      const issue = sceneProblem(next, files)
      if (issue) throw new Error(issue)
    }
    set(next, files)
  }
  const setTexture = (texture?: SceneEntry['texture']) => {
    if (!material.replaceSurface) return replace({ texture })
    const { replaceSurface: _, ...next } = material
    replace({ object: { ...object, material: next }, texture })
  }
  const restore = (key: 'roughness' | 'metalness') => {
    const next = { ...material }
    delete next[key]
    delete next.replaceSurface
    edit({ material: next })
  }
  const toggle = () => {
    if (rig) {
      const next = { ...object }
      delete next.rig
      replace({ object: next })
    } else edit({ rig: defaultRig() })
    selectJoint?.(undefined)
  }
  return (
    <>
      <section aria-label="材质">
        <div className="studio-motion-row">
          <strong>材质</strong>
          <button
            type="button"
            className="btn"
            disabled={equal(material, original)}
            onClick={() => replace({ object: { ...object, material: original }, texture: undefined })}
          >
            重置材质
          </button>
        </div>
        <div className="studio-picture-row scene-texture">
          {texture ? <DirectorAsset key={texture.asset} item={texture} label="材质贴图" /> : <small>模型原色</small>}
          <MediaPicker store={store} kinds={['image']} label={texture ? '更换贴图' : '选择贴图'} onPick={setTexture} />
          {texture && (
            <button type="button" className="btn" onClick={() => setTexture()}>
              移除贴图
            </button>
          )}
        </div>
        {texture && <small>贴图长边最多保留 2048 像素，忽略透明度。没有 UV 时按面投影，可能出现接缝。</small>}
        {material.replaceSurface && <small>旧版参数的贴图替换了整套材质。更换贴图或恢复原参数后，将保留模型的其他贴图。</small>}
        <StudioColor label="材质染色" value={material.color} change={(color) => paint({ color })} />
        {finishes.map(([key, label, initial]) => {
          const value = material[key]
          return (
            <Field key={key} label={label}>
              {value === undefined ? (
                <small className="scene-original">原材质</small>
              ) : (
                <Slider
                  name={label}
                  min={0}
                  max={key === 'relief' ? 2 : 1}
                  step={0.01}
                  scale={100}
                  format={percent}
                  value={value}
                  onCommit={(n) => paint({ [key]: n })}
                />
              )}
              {key !== 'relief' && (
                <button
                  type="button"
                  className="btn small"
                  aria-label={value === undefined ? `自定义${label}` : `恢复原${label}`}
                  onClick={() => (value === undefined ? paint({ [key]: initial }) : restore(key))}
                >
                  {value === undefined ? '自定义' : '恢复'}
                </button>
              )}
            </Field>
          )
        })}
        <small>染色与底色相乘。按底色明暗生成凹凸，不改变轮廓。</small>
      </section>
      <section aria-label="骨骼绑定">
        <div className="studio-motion-row">
          <strong>骨骼绑定</strong>
          <button type="button" className="btn" disabled={!rig && (!fit || fit.bound || !!owner)} onClick={toggle}>
            {rig ? '解除绑定' : '自动绑定'}
          </button>
        </div>
        {fit?.bound ? (
          <small role={rig ? 'alert' : undefined}>
            模型已有骨骼或动画，不能重复绑定。{rig ? '请解除新增绑定。' : '请回到原场景修改。'}
          </small>
        ) : rig ? (
          <Joints
            fit={fit}
            joint={joint}
            selectJoint={selectJoint}
            joints={rig.joints}
            change={(joints) => edit({ rig: { ...rig, joints } })}
          />
        ) : owner ? (
          <small>一个场景只能新增一套绑定。请先解除「{owner.name}」的绑定。</small>
        ) : !fit ? (
          <small role="status">模型就绪后可绑定。</small>
        ) : (
          <small>适用于正面朝前、直立的单人模型。</small>
        )}
      </section>
      {rig && !fit?.bound && (
        <section className="scene-motion" aria-label="动作迁移">
          <strong>动作迁移</strong>
          {motion && <DirectorAsset key={motion.asset} item={motion} label="动作视频" />}
          <div className="studio-picture-row">
            <MediaPicker
              store={store}
              kinds={['video']}
              label={motion ? '更换动作视频' : '选择动作视频'}
              onPick={(motion) => replace({ motion })}
            />
            {motion && (
              <button
                type="button"
                className="btn"
                aria-label="移除动作视频"
                data-tip="移除动作视频"
                onClick={() => replace({ motion: undefined })}
              >
                <Trash />
              </button>
            )}
          </div>
          {motion ? (
            <>
              <small>
                渲染时从片头提取动作。
                {motion.duration && motion.duration < spec.seconds
                  ? `视频长 ${+motion.duration.toFixed(2)} 秒，结束后保持最后的有效姿势。`
                  : `取前 ${spec.seconds} 秒。`}
              </small>
              <Field label="动作强度">
                <Slider
                  name="动作强度"
                  min={0}
                  max={2}
                  step={0.01}
                  scale={100}
                  format={percent}
                  value={rig.strength}
                  onCommit={(strength) => edit({ rig: { ...rig, strength } })}
                />
              </Field>
              <div className="studio-picture-row">
                <label>
                  <input
                    type="checkbox"
                    aria-label="跟随位移"
                    checked={rig.travel}
                    onChange={(e) => edit({ rig: { ...rig, travel: e.target.checked } })}
                  />
                  跟随位移
                </label>
                <label>
                  <input
                    type="checkbox"
                    aria-label="镜像动作"
                    checked={rig.mirror}
                    onChange={(e) => edit({ rig: { ...rig, mirror: e.target.checked } })}
                  />
                  镜像动作
                </label>
              </div>
            </>
          ) : (
            <small>选择单人全身视频，60 秒以内，1–60 帧/秒，宽高各 64–4096 像素。</small>
          )}
        </section>
      )}
    </>
  )
}
