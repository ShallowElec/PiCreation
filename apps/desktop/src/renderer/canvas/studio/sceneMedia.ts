import type { SceneObject, SceneSpec } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'

export const jointNames = [
  '骨盆',
  '胸部',
  '颈部',
  '头部',
  '左肩',
  '左肘',
  '左腕',
  '右肩',
  '右肘',
  '右腕',
  '左髋',
  '左膝',
  '左踝',
  '左脚尖',
  '右髋',
  '右膝',
  '右踝',
  '右脚尖',
] as const

export interface SceneEntry {
  object: SceneObject
  model: StudioMedia
  texture?: StudioMedia
  motion?: StudioMedia
}

/** Keep sources with their placement, even when two placements use the same model. */
export function sceneEntries(spec: SceneSpec, media: StudioMedia[]): SceneEntry[] {
  return spec.objects.map((object, i) => ({
    object,
    model: media[i]!,
    texture: object.material.texture === undefined ? undefined : media[object.material.texture],
    motion: object.rig?.motion === undefined ? undefined : media[object.rig.motion],
  }))
}

// A preview used as paint or motion contributes only its pixels, not its linked model.
function pixels(source: StudioMedia): StudioMedia {
  if (!source.mesh) return source
  const { mesh: _mesh, ...visual } = source
  return visual
}

/** Only a structural edit needs to reassign slots: models first, textures in object order, then the motion clip. */
export function packScene(spec: SceneSpec, entries: SceneEntry[]): [SceneSpec, StudioMedia[]] {
  const media = entries.map(({ model }) => model)
  const objects = entries.map(({ object, texture }) => {
    const index = texture && media.push(pixels(texture)) - 1
    if (index === object.material.texture) return object
    const material = { ...object.material }
    if (index === undefined) delete material.texture
    else material.texture = index
    return { ...object, material }
  })
  for (const [i, object] of objects.entries()) {
    if (!object.rig) continue
    const { motion } = entries[i]!
    const index = motion && media.push(pixels(motion)) - 1
    if (index === object.rig.motion) continue
    const rig = { ...object.rig }
    if (index === undefined) delete rig.motion
    else rig.motion = index
    objects[i] = { ...object, rig }
  }
  return [{ ...spec, objects }, media]
}
