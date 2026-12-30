import { assetUrl } from '@picreation/kernel/shared/api'
import { defaultRig, newScene, sceneObject, type SceneSpec } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { createRef } from 'react'
import { Box3, BufferGeometry, Float32BufferAttribute, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Texture, Vector3 } from 'three'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { SceneViewport } from './SceneViewport'
import { cameraEdit, frameCamera, viewControls } from './sceneViewControls'
import { decodeModel } from './sceneViewModel'
import { surface } from './sceneViewSurface'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A triangle, optionally skinned to one unnamed bone whose first pose is offset from its bind pose. */
function triangle(animated = false, extra = {}) {
  const bytes = new Uint8Array(128)
  new Float32Array(bytes.buffer).set([2, 1, 0, 6, 1, 0, 2, 3, 0])
  new Float32Array(bytes.buffer, 48).set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 6, 4, 2, 10, 4, 2])
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bytes.length }],
      bufferViews: [
        [0, 36],
        [36, 12],
        [48, 48],
        [96, 8],
        [104, 24],
      ].map(([byteOffset, byteLength]) => ({ buffer: 0, byteOffset, byteLength })),
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [2, 1, 0], max: [6, 3, 0] },
        { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' },
        { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
        { bufferView: 3, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
        { bufferView: 4, componentType: 5126, count: 2, type: 'VEC3' },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, ...(animated && { JOINTS_0: 1, WEIGHTS_0: 2 }) } }] }],
      nodes: animated ? [{ mesh: 0, skin: 0 }, {}] : [{ mesh: 0 }],
      ...(animated && {
        skins: [{ joints: [1] }],
        animations: [{ channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }], samplers: [{ input: 3, output: 4 }] }],
      }),
      scenes: [{ nodes: animated ? [0, 1] : [0] }],
      scene: 0,
      ...extra,
    }),
  )
  const length = Math.ceil(json.length / 4) * 4
  const file = new ArrayBuffer(length + 28 + bytes.length)
  new Uint32Array(file, 0, 5).set([0x46546c67, 2, file.byteLength, length, 0x4e4f534a])
  new Uint8Array(file, 20, length).fill(32).set(json)
  new Uint32Array(file, 20 + length, 2).set([bytes.length, 0x004e4942])
  new Uint8Array(file, 28 + length).set(bytes)
  return file
}

it.each([
  { buffers: [{ byteLength: 128, uri: '../outside.bin' }] },
  { images: [{ uri: 'https://invalid.example/img.png' }] },
  { images: [{ uri: 'blob:other-image' }] },
  { extensionsUsed: ['KHR_draco_mesh_compression'] },
])('rejects GLB resources outside the embedded preview format: %j', async (extra) => {
  await expect(decodeModel(triangle(false, extra))).rejects.toThrow('Unsupported GLB resources')
})

it('fits the first pose to the floor, holds the final pose and can seek back without moving another copy', async () => {
  const source = await decodeModel(triangle(true))
  const a = source.place(true),
    b = source.place(false)
  const bounds = (model: typeof a, time: number) => {
    model.apply(sceneObject('角色'), time)
    model.root.updateMatrixWorld(true)
    return new Box3().setFromObject(model.root, true)
  }
  expect(a.fit).toEqual({ width: 2, height: 1, bound: true })
  expect(bounds(a, 0).min.toArray()).toEqual([-1, 0, 0])
  expect(bounds(a, 5).max.toArray()).toEqual([3, 1, 0])
  expect(bounds(b, 0).max.toArray()).toEqual([1, 1, 0])
  expect(bounds(a, 0.25).min.x).toBeCloseTo(-0.5)
  a.dispose()
  b.dispose()
  source.dispose()
})

it('previews the final orbit frame at output aspect and saves a dragged view as a frame-zero camera', () => {
  const spec = newScene()
  spec.width = 1280
  spec.height = 720
  spec.frame = spec.seconds * spec.fps - 1
  spec.camera = { position: [1, 2, 6], target: [1, 1, 2], orbit: 90, fov: 45 }
  const camera = new PerspectiveCamera()
  const target = new Vector3()
  frameCamera(spec, camera, target)
  expect(camera.position.x).toBeCloseTo(5)
  expect(camera.position.z).toBeCloseTo(2)
  expect(camera.aspect).toBeCloseTo(16 / 9)
  expect(camera.fov).toBe(45)
  camera.position.set(6, 3, 1)
  target.set(2, 1, 1)
  const changed = cameraEdit(spec, camera, target)
  expect(changed.camera).toEqual({ position: [2, 3, 5], target: [2, 1, 1], orbit: 90, fov: 45 })
  expect(spec.camera.position).toEqual([1, 2, 6])
})

it('uses the workshop surface for primitives without a material', async () => {
  const source = await decodeModel(triangle())
  const model = source.place(true)
  model.apply(sceneObject('模型'), 0)
  expect(model.meshes[0]!.material).toMatchObject({ roughness: 0.6, metalness: 0 })
  model.dispose()
  source.dispose()
})

it('overrides each packed surface channel independently and restores it on the same placement', () => {
  const packed = new Texture()
  const normal = new Texture()
  const albedo = new Texture()
  const source = new MeshStandardMaterial({
    roughness: 0.35,
    metalness: 0.75,
    roughnessMap: packed,
    metalnessMap: packed,
    aoMap: packed,
    normalMap: normal,
  })
  const mesh = new Mesh(new BufferGeometry(), source)
  mesh.geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2))
  const panel = surface(mesh)
  const settings = sceneObject('模型').material
  panel.update({ ...settings, metalness: 0 })
  expect(mesh.material).toMatchObject({ metalness: 0, metalnessMap: null, roughness: 0.35, roughnessMap: packed })
  panel.update({ ...settings, roughness: 0 }, albedo)
  expect(mesh.material).toMatchObject({ roughness: 0, roughnessMap: null, metalness: 0.75, metalnessMap: packed })
  expect(mesh.material.normalMap).toBe(normal)
  expect(mesh.material.aoMap).toBe(packed)
  panel.update({ ...settings, roughness: 0.6, metalness: 0, replaceSurface: true }, albedo)
  expect(mesh.material).toMatchObject({ roughness: 0.6, metalness: 0, roughnessMap: null, metalnessMap: null, normalMap: null })
  expect(source.roughnessMap).toBe(packed)
  panel.update(settings)
  expect(mesh.material).toMatchObject({ roughness: 0.35, metalness: 0.75, roughnessMap: packed, metalnessMap: packed, normalMap: normal })
  panel.dispose()
})

it('projects a replacement over a vertex-painted mesh and restores its painted relief without changing the source', () => {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3))
  geometry.setAttribute('color', new Float32BufferAttribute([1, 1, 1, 0, 0, 0, 1, 0, 0], 3))
  geometry.setIndex([0, 1, 2])
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ vertexColors: true, color: '#CC0000' }))
  const panel = surface(mesh)
  const settings = sceneObject('模型').material
  const map = new Texture()
  panel.update(settings, map)
  expect(mesh.material.map).toBe(map)
  expect(mesh.material.vertexColors).toBe(false)
  expect(mesh.material.color.getHexString()).toBe('ffffff')
  expect([...mesh.geometry.getAttribute('uv').array]).toEqual([0, 1, 1, 1, 0, 0])
  panel.update({ ...settings, relief: 1.5 })
  expect(mesh.material.vertexColors).toBe(true)
  expect(mesh.material.map).toBeNull()
  expect(mesh.material.normalMap).not.toBeNull()
  expect(mesh.material.normalScale.x).toBe(1.5)
  expect(mesh.material.color.getHexString()).toBe('cc0000')
  panel.update(settings)
  expect(mesh.geometry).toBe(geometry)
  expect(mesh.geometry.hasAttribute('uv')).toBe(false)
  expect(mesh.material.normalMap).toBeNull()
  panel.dispose()
  map.dispose()
})

it('keeps a baked vertex normal atlas separate from the projected albedo on subsequent replacements', () => {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3))
  const atlas = [0.25, 0.75, 0.75, 0.75, 0.25, 0.25]
  geometry.setAttribute('uv', new Float32BufferAttribute(atlas, 2))
  const normal = new Texture()
  const source = new MeshStandardMaterial({ vertexColors: true, normalMap: normal })
  const mesh = new Mesh(geometry, source)
  const panel = surface(mesh)
  const settings = sceneObject('模型').material
  const replacement = new Texture()
  panel.update(settings, replacement)
  expect(mesh.material.normalMap).toBe(normal)
  expect([...mesh.geometry.getAttribute('uv').array]).toEqual(atlas)
  expect(mesh.material.map!.channel).toBe(1)
  expect([...mesh.geometry.getAttribute('uv1').array]).toEqual([0, 1, 1, 1, 0, 0])
  expect(replacement.channel).toBe(0)
  const reopened = new Mesh(mesh.geometry, mesh.material)
  const next = surface(reopened)
  next.update(settings, new Texture())
  expect(reopened.material.map!.channel).toBe(1)
  expect(reopened.material.normalMap!.channel).toBe(0)
  next.dispose()
  panel.dispose()
})

it('drags a fitted joint in object space with one undoable edit and discards a cancelled camera drag', async () => {
  const ref = createRef<HTMLCanvasElement>()
  const page = mount(<canvas ref={ref} aria-label="视口" />)
  const element = ref.current!
  Object.assign(element, {
    clientHeight: 400,
    clientWidth: 400,
    getBoundingClientRect: () => ({ left: 0, top: 0, height: 400, width: 400 }),
  })
  const source = await decodeModel(triangle())
  const model = source.place(true)
  const spec = newScene()
  spec.camera.position = [0, 1, 4]
  spec.objects[0]!.scale = 2
  spec.objects[0]!.rig = defaultRig()
  model.apply(spec.objects[0]!, 0)
  const edits: SceneSpec[] = []
  const camera = new PerspectiveCamera()
  const world = new Scene().add(model.root)
  const controls = viewControls(world, camera, element, () => world.updateMatrixWorld(true))
  controls.show({ spec, media: [], mode: 'translate', time: 0, index: 0, joint: 0, change: (next) => edits.push(next) }, [model])
  controls.update()
  world.updateMatrixWorld(true)
  const pointer = (type: string, x: number) =>
    page.fire(type, '视口', {
      pointerId: 1,
      isPrimary: true,
      pointerType: 'mouse',
      button: type === 'pointermove' ? -1 : 0,
      clientX: x,
      clientY: 200,
    })
  await pointer('pointerdown', 30)
  await pointer('pointermove', 70)
  await pointer('pointercancel', 70)
  expect(camera.position.x).toBeCloseTo(0)
  await pointer('pointerdown', 200)
  await pointer('pointermove', 240)
  expect(edits).toEqual([])
  await pointer('pointerup', 240)
  expect(edits).toHaveLength(1)
  const object = edits[0]!.objects[0]!
  expect(object.rig!.joints[0]![0]).toBeCloseTo(0.138, 3)
  expect(object.position).toEqual([0, 0, 0])
  expect(spec.objects[0]!.rig!.joints).toEqual([])
  controls.dispose()
  model.dispose()
  source.dispose()
})

it('keeps native playback available without WebGL and recovers to the empty chooser when the input goes away', async () => {
  const video: StudioMedia = { kind: 'video', width: 640, height: 360, asset: 'a'.repeat(64) + '.webm', mesh: 'b'.repeat(64) + '.glb' }
  const page = mount(<SceneViewport spec={newScene()} media={[video]} />)
  expect(page.text()).toContain('无法启用 WebGL 2')
  expect(page.tagged('video')[0]).toMatchObject({ src: assetUrl(video.asset), controls: '' })
  await page.click('重新加载预览')
  expect(page.tagged('video')).toHaveLength(1)
  page.show(<SceneViewport spec={newScene()} media={[]} />)
  expect(page.text()).toContain('请选择带三维模型的成品')
  expect(page.tagged('video')).toEqual([])
})
