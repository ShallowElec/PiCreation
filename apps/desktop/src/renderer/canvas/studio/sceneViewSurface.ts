import type { SceneObject } from '@picreation/kernel/shared/scene3d'
import {
  BufferAttribute,
  DataTexture,
  LinearFilter,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Vector3,
  type BufferGeometry,
  type Mesh,
  type Texture,
} from 'three'

function normal(pixels: Uint8Array, at: number, dx: number, dy: number) {
  const k = 127.5 / Math.sqrt(4 * dx * dx + 4 * dy * dy + 1)
  pixels[at] = Math.round(127.5 + k * 2 * dx)
  pixels[at + 1] = Math.round(127.5 + k * 2 * dy)
  pixels[at + 2] = Math.round(127.5 + k)
  pixels[at + 3] = 255
}

// Albedo is sRGB; the workshop computes height differences in linear light, before tint.
function reliefMap(map: Texture) {
  const image = map.image
  if (!(image instanceof HTMLImageElement || image instanceof ImageBitmap)) throw new Error('Unsupported texture')
  const factor = Math.min(1, 2048 / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  const w = (canvas.width = Math.max(1, Math.round(factor * image.width)))
  const h = (canvas.height = Math.max(1, Math.round(factor * image.height)))
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(image, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h)
  const linear = Float32Array.from({ length: 256 }, (_, i) => (i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4))
  const light = new Float32Array(w * h)
  for (let i = 0, p = 0; i < light.length; i++, p += 4) {
    light[i] = 0.2126 * linear[data[p]!]! + 0.7152 * linear[data[p + 1]!]! + 0.0722 * linear[data[p + 2]!]!
  }
  const pixels = new Uint8Array(data.buffer)
  for (let i = 0; i < light.length; i++) {
    const x = i % w
    normal(
      pixels,
      4 * i,
      light[x ? i - 1 : i]! - light[x + 1 < w ? i + 1 : i]!,
      light[i + w < light.length ? i + w : i]! - light[i < w ? i : i - w]!,
    )
  }
  const result = new DataTexture(pixels, w, h)
  result.minFilter = result.magFilter = LinearFilter
  result.wrapS = map.wrapS
  result.wrapT = map.wrapT
  result.channel = map.channel
  result.offset.copy(map.offset)
  result.repeat.copy(map.repeat)
  result.rotation = map.rotation
  result.needsUpdate = true
  return result
}

/** A UV seam can cut through a shared vertex. Only expand indices when projecting a new map. */
function project(source: BufferGeometry, atlas: boolean, swap = false) {
  const geometry = source.index ? source.toNonIndexed() : source.clone()
  const pos = geometry.getAttribute('position')
  const uv = new BufferAttribute(new Float32Array(2 * pos.count), 2)
  // Never overwrite UVs still sampled by a baked normal atlas or a packed surface map.
  let channel = 0
  while (!swap && geometry.hasAttribute(channel ? `uv${channel}` : 'uv')) channel++
  geometry.setAttribute(channel ? `uv${channel}` : 'uv', uv)
  if (atlas) {
    const side = Math.ceil(Math.sqrt(pos.count / 3))
    const pixels = new Uint8Array(4 * side * side)
    const color = geometry.getAttribute('color')
    const light = (i: number) => 0.2126 * color.getX(i) + 0.7152 * color.getY(i) + 0.0722 * color.getZ(i)
    for (let i = 0, face = 0; i < pos.count; i += 3, face++) {
      const l = light(i)
      normal(pixels, face * 4, l - light(i + 1), l - light(i + 2))
      const x = face % side
      const y = Math.floor(face / side)
      uv.setXY(i, (x + 0.25) / side, (y + 0.75) / side)
      uv.setXY(i + 1, (x + 0.75) / side, (y + 0.75) / side)
      uv.setXY(i + 2, (x + 0.25) / side, (y + 0.25) / side)
    }
    const relief = new DataTexture(pixels, side, side)
    relief.channel = channel
    relief.needsUpdate = true
    return { geometry, relief, channel }
  }
  geometry.computeBoundingBox()
  const box = geometry.boundingBox!
  const size = box.getSize(new Vector3())
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  for (let i = 0; i < pos.count; i += 3) {
    a.fromBufferAttribute(pos, i)
    b.fromBufferAttribute(pos, i + 1).sub(a)
    c.fromBufferAttribute(pos, i + 2).sub(a)
    const n = b.cross(c)
    const x = Math.abs(n.x),
      y = Math.abs(n.y),
      z = Math.abs(n.z)
    const side = x >= y && x >= z
    const top = !side && y >= z
    for (let j = i; j < i + 3; j++) {
      a.fromBufferAttribute(pos, j).sub(box.min)
      uv.setXY(j, side ? a.z / (size.z || 1) : a.x / (size.x || 1), top ? a.z / (size.z || 1) : 1 - a.y / (size.y || 1))
    }
  }
  return { geometry, relief: null, channel }
}

/** Each placement has independent PBR settings. The imported geometry and maps stay shared and immutable. */
export function surface(mesh: Mesh) {
  const source = mesh.material
  if (!(source instanceof MeshStandardMaterial || source instanceof MeshBasicMaterial)) throw new Error('Unsupported model material')
  const original = mesh.geometry
  const material =
    source instanceof MeshStandardMaterial
      ? source.clone()
      : new MeshStandardMaterial({
          vertexColors: source.vertexColors,
          map: source.map,
          aoMap: source.aoMap,
          aoMapIntensity: source.aoMapIntensity,
          roughness: 0.6,
          side: source.side,
          transparent: source.transparent,
          opacity: source.opacity,
          alphaTest: source.alphaTest,
          flatShading: !original.hasAttribute('normal'),
        })
  const { roughness: sourceRoughness, metalness: sourceMetalness, roughnessMap, metalnessMap } = material
  const originalNormal = material.normalMap
  const originalScale = material.normalScale.clone()
  mesh.material = material
  let projected: ReturnType<typeof project> | undefined
  let relief: DataTexture | undefined
  let replacement: Texture | undefined
  let mapped: Texture | undefined
  let replaceSurface = false
  let raised = false
  function release() {
    projected?.geometry.dispose()
    projected?.relief?.dispose()
    relief?.dispose()
    mapped?.dispose()
    mapped = undefined
    projected = undefined
    relief = undefined
  }
  return {
    update(settings: SceneObject['material'], texture?: Texture) {
      const { color, roughness, metalness } = settings
      material.color.set(color)
      if (!texture) material.color.multiply(source.color)
      material.roughness = roughness ?? sourceRoughness
      material.metalness = metalness ?? sourceMetalness
      const roughMap = roughness === undefined ? roughnessMap : null
      const metalMap = metalness === undefined ? metalnessMap : null
      if (material.roughnessMap !== roughMap || material.metalnessMap !== metalMap) {
        material.roughnessMap = roughMap
        material.metalnessMap = metalMap
        material.needsUpdate = true
      }
      const swap = !!texture && !!settings.replaceSurface
      if (texture !== replacement || replaceSurface !== swap || raised !== settings.relief > 0) {
        release()
        replacement = texture
        replaceSurface = swap
        raised = settings.relief > 0
        const vertexOnly = source.vertexColors && !source.map
        if (texture && (!original.hasAttribute('uv') || (vertexOnly && originalNormal))) projected = project(original, false, swap)
        else if (!texture && raised && vertexOnly && !originalNormal) projected = project(original, true)
        if (projected && (raised || swap || !originalNormal)) projected.geometry.deleteAttribute('tangent')
        mesh.geometry = projected?.geometry ?? original
        material.vertexColors = !texture && source.vertexColors
        const channel = swap ? 0 : (projected?.channel ?? source.map?.channel ?? 0)
        if (texture && texture.channel !== channel) {
          mapped = texture.clone()
          mapped.channel = channel
        }
        material.map = mapped ?? texture ?? source.map
        material.opacity = texture ? 1 : source.opacity
        material.alphaTest = texture ? 0 : source.alphaTest
        material.transparent = !texture && source.transparent
        material.aoMap = swap ? null : source.aoMap
        if (material.map && raised && (texture || !originalNormal)) relief = reliefMap(material.map)
        material.normalMap = relief ?? projected?.relief ?? (swap ? null : originalNormal)
        material.needsUpdate = true
      }
      if (raised) material.normalScale.set(settings.relief, mesh.geometry.hasAttribute('tangent') ? settings.relief : -settings.relief)
      else material.normalScale.copy(originalScale)
    },
    dispose() {
      release()
      material.dispose()
    },
  }
}
