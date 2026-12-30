import { assetUrl } from '@picreation/kernel/shared/api'
import { levelMesh } from '@picreation/kernel/shared/levelMesh'
import { MESH_ID, PICTURE_ID } from '@picreation/kernel/shared/mediaId'
import type { SceneObject } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import {
  AnimationMixer,
  Box3,
  Camera,
  Group,
  Light,
  LoadingManager,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  RepeatWrapping,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  Vector3,
  type AnimationClip,
  type Object3D,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { surface } from './sceneViewSurface'

function pose(root: Object3D, clips: AnimationClip[]) {
  const mixer = new AnimationMixer(root)
  const actions = clips.map((clip) => mixer.clipAction(clip).play())
  let last = -1
  return (time: number) => {
    if (time === last || !actions.length) return
    // Set local times directly so a seek back from the held final frame works too.
    for (const action of actions) action.time = Math.min(time, action.getClip().duration)
    mixer.update(0)
    last = time
  }
}

const maxBytes = 96 * 1024 * 1024

/** The kernel validates the file at intake. At display time also forbid the loader from following any URI. */
export async function decodeModel(data: ArrayBuffer) {
  const header = new DataView(data)
  if (
    data.byteLength < 20 ||
    data.byteLength > maxBytes ||
    header.getUint32(0, true) !== 0x46546c67 ||
    header.getUint32(4, true) !== 2 ||
    header.getUint32(8, true) !== data.byteLength
  )
    throw new Error('Invalid GLB')
  const manager = new LoadingManager()
  let failed = false
  manager.onError = (url) => {
    failed = true
    URL.revokeObjectURL(url)
  }
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error('External resource')
    return url
  })
  const loader = new GLTFLoader(manager).register((parser) => {
    const { asset, buffers, images = [], extensionsUsed = [], extensionsRequired = [], nodes = [] } = parser.json
    if (
      asset.version !== '2.0' ||
      buffers.length !== 1 ||
      'uri' in buffers[0] ||
      images.some(
        (image: { mimeType: string; bufferView: number }) =>
          'uri' in image || !Number.isInteger(image.bufferView) || !['image/png', 'image/jpeg'].includes(image.mimeType),
      ) ||
      [...extensionsUsed, ...extensionsRequired].some((name) => /draco|meshopt|basisu/i.test(name))
    )
      throw new Error('Unsupported GLB resources')
    // Named tracks survive SkeletonUtils.clone; UUID tracks do not. The page allows blob images, not blob fetches.
    nodes.forEach((node: { name?: string }, i: number) => {
      node.name ||= `node_${i}`
    })
    parser.textureLoader = new TextureLoader(manager)
    return { name: 'EmbeddedImages' }
  })
  const { scene, animations, parser } = await loader.parseAsync(data, '')
  if (failed) throw new Error('Unreadable embedded image')
  let bound = !!animations.length
  scene.traverse((node) => {
    if (node instanceof Light || node instanceof Camera) node.visible = false
    // No material assigned: match the workshop's neutral surface, not glTF's implicit metal.
    if (
      node instanceof Mesh &&
      node.material instanceof MeshStandardMaterial &&
      parser.associations.get(node.material)?.materials === undefined
    ) {
      node.material.roughness = 0.6
      node.material.metalness = 0
    }
    if (node instanceof SkinnedMesh) {
      bound = true
      node.frustumCulled = false
    }
  })
  pose(scene, animations)(0)
  scene.updateMatrixWorld(true)
  const box = new Box3().setFromObject(scene, true)
  const size = box.getSize(new Vector3())
  const factor = 2 / Math.max(size.x, size.y, size.z)
  if (!Number.isFinite(factor) || factor <= 0) throw new Error('Empty mesh')
  const offset = box.getCenter(new Vector3()).setY(box.min.y).multiplyScalar(-factor)
  const placement = bound ? undefined : levelMesh(new Uint8Array(data))
  const fit = { width: size.x * factor, height: size.y * factor, bound, ...(placement && { levelled: true }) }
  const duration = Math.max(0, ...animations.map((clip) => clip.duration))
  return {
    fit,
    place(editable: boolean) {
      const content = clone(scene)
      const seek = pose(content, animations)
      const normalized = new Group().add(content)
      normalized.scale.setScalar(factor)
      normalized.position.copy(offset)
      // The transform gizmo edits root only. Never write the automatic correction back into the recipe.
      const correction = editable && placement ? new Group().add(normalized) : undefined
      const root = new Group().add(correction ?? normalized)
      const meshes: Mesh[] = []
      content.traverse((node) => {
        if (node instanceof Mesh) meshes.push(node)
      })
      const surfaces = editable ? meshes.map(surface) : []
      return {
        root,
        normalized,
        meshes,
        fit,
        duration,
        apply(object: SceneObject, time: number, texture?: Texture) {
          root.position.fromArray(object.position)
          const [x, y, z] = object.rotation
          root.rotation.set(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z), 'XYZ')
          root.scale.setScalar(object.scale)
          if (correction && placement) {
            if (object.autoLevel && !object.rig) {
              const [rx, ry, rz] = placement.rotation
              correction.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
              correction.position.fromArray(placement.position)
            } else {
              correction.rotation.set(0, 0, 0)
              correction.position.set(0, 0, 0)
            }
          }
          for (const part of surfaces) part.update(object.material, texture)
          seek(time)
        },
        dispose() {
          root.removeFromParent()
          for (const part of surfaces) part.dispose()
          for (const mesh of meshes) if (mesh instanceof SkinnedMesh) mesh.skeleton.dispose()
        },
      }
    },
    dispose() {
      scene.traverse((node) => {
        if (!(node instanceof Mesh)) return
        node.geometry.dispose()
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
          for (const value of Object.values(material)) if (value instanceof Texture) value.dispose()
          material.dispose()
        }
      })
    },
  }
}

type Source = Awaited<ReturnType<typeof decodeModel>>
export type Placement = ReturnType<Source['place']>

async function get(asset: string, signal: AbortSignal) {
  const response = await fetch(assetUrl(asset), { signal, mode: 'same-origin', redirect: 'error' })
  if (!response.ok) throw new Error('Missing project asset')
  return response
}

async function readSource(id: string, signal: AbortSignal) {
  if (!MESH_ID.test(id)) throw new Error('Invalid mesh')
  const response = await get(id, signal)
  if (Number(response.headers.get('Content-Length')) > maxBytes) throw new Error('Oversized GLB')
  return decodeModel(await response.arrayBuffer())
}

// Rig editing only needs the bounds and skin state, even on a machine with WebGL disabled.
export async function modelFits(ids: string[], signal: AbortSignal) {
  const fits = new Map<string, Source['fit']>()
  for (const id of ids)
    if (!fits.has(id)) {
      const source = await readSource(id, signal)
      fits.set(id, source.fit)
      source.dispose()
      signal.throwIfAborted()
    }
  return ids.map((id) => fits.get(id)!)
}

async function readTexture(media: StudioMedia, signal: AbortSignal) {
  if (media.kind !== 'image' || !PICTURE_ID.test(media.asset)) throw new Error('Invalid texture')
  const blob = await (await get(media.asset, signal)).blob()
  const k = Math.min(1, 2048 / Math.max(media.width, media.height))
  const image = await createImageBitmap(blob, {
    resizeWidth: Math.max(1, Math.round(media.width * k)),
    resizeHeight: Math.max(1, Math.round(media.height * k)),
    premultiplyAlpha: 'none',
  })
  const texture = new Texture(image)
  texture.flipY = false
  texture.colorSpace = SRGBColorSpace
  texture.wrapS = texture.wrapT = RepeatWrapping
  texture.needsUpdate = true
  texture.addEventListener('dispose', () => image.close())
  return texture
}

/** Keep decoded mesh data across reorders and texture edits, never across projects or mounted viewers. */
export function viewAssets() {
  const sources = new Map<string, Source>()
  const textures = new Map<string, Texture>()
  function dropUnused(keep: Set<string>) {
    for (const cache of [sources, textures])
      for (const [id, item] of cache)
        if (!keep.has(id)) {
          item.dispose()
          cache.delete(id)
        }
  }
  return {
    async load(models: string[], maps: (StudioMedia | undefined)[], signal: AbortSignal) {
      dropUnused(new Set([...models, ...maps.flatMap((media) => (media ? [media.asset] : []))]))
      // Bound peak memory: parsing a GLB temporarily keeps the entire binary alongside its decoded buffers.
      for (const id of models)
        if (!sources.has(id)) {
          const source = await readSource(id, signal)
          if (signal.aborted) return source.dispose()
          sources.set(id, source)
        }
      for (const media of maps)
        if (media && !textures.has(media.asset)) {
          const texture = await readTexture(media, signal)
          if (signal.aborted) return texture.dispose()
          textures.set(media.asset, texture)
        }
    },
    place: (id: string, editable: boolean) => sources.get(id)!.place(editable),
    texture: (media?: StudioMedia) => (media ? textures.get(media.asset) : undefined),
    dispose: () => dropUnused(new Set()),
  }
}
