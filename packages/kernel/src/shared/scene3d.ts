import type { StudioSpec } from '@picreation/plugin-api'
import type { StudioMedia } from './studio'

export type SceneSpec = Extract<StudioSpec, { kind: 'scene3d' }>
export type SceneObject = SceneSpec['objects'][number]
export type Rig = NonNullable<SceneObject['rig']>
export type Vec3 = SceneObject['position']

export function sceneObject(name: string): SceneObject {
  return {
    name,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: 1,
    material: { color: '#FFFFFF', roughness: 0.6, metalness: 0, relief: 0 },
  }
}
export function newScene(): SceneSpec {
  return {
    kind: 'scene3d',
    objects: [sceneObject('主体')],
    camera: { position: [0, 1.4, 4], target: [0, 1, 0], fov: 38, orbit: 0 },
    lights: [{ position: [3, 5, 4], color: '#FFF0DB', power: 3 }],
    ambient: 0.4,
    background: '#35383F',
    floor: true,
    width: 768,
    height: 768,
    output: 'image',
    fps: 12,
    seconds: 3,
    frame: 0,
  }
}
export function defaultRig(): Rig {
  return { joints: [], strength: 1, travel: false, mirror: false }
}

/** Anatomical left is +X in a frontal view. The rest pose belongs to the object, before placement or animation. */
const rest: Vec3[] = [
  [0, 1, 0],
  [0, 1.44, 0],
  [0, 1.68, 0],
  [0, 1.93, 0],
  [0.25, 1.56, 0],
  [0.5, 1.29, 0],
  [0.65, 0.98, 0],
  [-0.25, 1.56, 0],
  [-0.5, 1.29, 0],
  [-0.65, 0.98, 0],
  [0.14, 0.99, 0],
  [0.16, 0.54, 0.03],
  [0.16, 0.1, 0],
  [0.16, 0.03, 0.17],
  [-0.14, 0.99, 0],
  [-0.16, 0.54, 0.03],
  [-0.16, 0.1, 0],
  [-0.16, 0.03, 0.17],
]
export function autoJoints(height: number, width: number): Vec3[] {
  const factor = height / 2
  return rest.map(([x, y, z]) => [Math.max(-width / 2, Math.min(width / 2, x * factor)), y * factor, z * factor])
}

/** Exact slots keep a reordered model from accidentally becoming another object's texture or motion donor. */
export function sceneProblem(spec: SceneSpec, media: StudioMedia[]): string | null {
  let next = spec.objects.length
  let motion: number | undefined
  for (const [i, o] of spec.objects.entries()) {
    const source = media[i]
    if (!source?.mesh || source.kind === 'audio') return `请为「${o.name}」选择有三维模型的成品`
    const texture = o.material.texture
    if (texture !== undefined) {
      if (texture !== next || media[next]?.kind !== 'image') return `请重新选择「${o.name}」的材质图片`
      const image = media[next++]!
      if (Math.max(image.width, image.height) > 8192 || image.width * image.height > 4096 ** 2)
        return '材质图片长边不能超过 8192 像素，总像素不能超过 4096 × 4096'
    }
    if (o.rig?.motion !== undefined) motion = o.rig.motion
  }
  if (motion !== undefined) {
    const clip = media[next++]
    if (motion !== next - 1 || clip?.kind !== 'video') return '请重新选择动作视频'
    if (
      !clip.duration ||
      clip.duration > 60 ||
      !clip.fps ||
      clip.fps < 1 ||
      clip.fps > 60 ||
      Math.max(clip.width, clip.height) > 4096 ||
      Math.min(clip.width, clip.height) < 64
    )
      return '请使用 60 秒以内、每秒 1–60 帧、宽高各 64–4096 像素的动作视频'
  }
  return media.length === next ? null : '请移除没有使用的场景素材'
}
