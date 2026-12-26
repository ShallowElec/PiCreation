import { autoJoints, type SceneSpec, type Vec3 } from '@picreation/kernel/shared/scene3d'
import { jointParents } from '@picreation/plugin-api'
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  SkinnedMesh,
  SphereGeometry,
  Vector2,
  Vector3,
  type PerspectiveCamera,
  type Scene,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import type { Placement } from './sceneViewModel'
import type { ViewInput } from './SceneViewport'

const up = new Vector3(0, 1, 0)
const angle = (spec: SceneSpec) => MathUtils.degToRad((spec.camera.orbit * spec.frame) / Math.max(1, spec.seconds * spec.fps - 1))
const rounded = (x: number) => +x.toFixed(5)
const coords = (v: Vector3): Vec3 => [rounded(v.x), rounded(v.y), rounded(v.z)]

export function frameCamera(spec: SceneSpec, camera: PerspectiveCamera, target: Vector3) {
  const { position: p, target: t, fov } = spec.camera
  camera.fov = fov
  camera.aspect = spec.width / spec.height
  camera.updateProjectionMatrix()
  // Leave the last usable view up while a numeric edit passes through a vertical view direction.
  if (Math.hypot(p[0] - t[0], p[2] - t[2]) <= 0.0001) return
  target.fromArray(t)
  camera.position.fromArray(p).sub(target).applyAxisAngle(up, angle(spec)).add(target)
  camera.lookAt(target)
  camera.updateMatrixWorld()
}

/** The recipe stores frame zero, even when the user moves the camera at the end of an orbit. */
export function cameraEdit(spec: SceneSpec, camera: PerspectiveCamera, target: Vector3): SceneSpec {
  const position = camera.position.clone().sub(target).applyAxisAngle(up, -angle(spec)).add(target).clampScalar(-20, 20)
  const point = target.clone().clampScalar(-20, 20)
  if (Math.hypot(position.x - point.x, position.z - point.z) < 0.0002) position.z = point.z + (point.z > 0 ? -0.001 : 0.001)
  return { ...spec, camera: { ...spec.camera, position: coords(position), target: coords(point) } }
}

function skeletonGuide() {
  const group = new Group()
  const shape = new SphereGeometry(1, 12, 8)
  const dot = new MeshBasicMaterial({ color: '#e2edf9', depthTest: false, depthWrite: false, transparent: true })
  const active = dot.clone()
  active.color.set('#fff0be')
  const points = jointParents.map(() => new Mesh(shape, dot))
  const links = new BufferGeometry()
  const positions = new BufferAttribute(new Float32Array(3 * points.length), 3)
  links.setAttribute('position', positions)
  links.setIndex(jointParents.flatMap((parent, i) => (parent < 0 ? [] : [parent, i])))
  const lines = new LineSegments(links, new LineBasicMaterial({ color: '#a3b6ce', depthTest: false, depthWrite: false, transparent: true }))
  lines.frustumCulled = false
  lines.renderOrder = 1
  group.add(lines, ...points)
  return {
    group,
    points,
    attach(model: Placement, joints: Vec3[], joint?: number) {
      const pose = joints.length ? joints : autoJoints(model.fit.height, model.fit.width)
      points.forEach((point, i) => {
        point.position.fromArray(pose[i]!)
        point.material = i === joint ? active : dot
        point.renderOrder = i === joint ? 3 : 2
      })
      model.root.add(group)
    },
    update(camera: PerspectiveCamera, height: number) {
      if (!group.parent) return
      // TransformControls can precede the model in render order; the joint's parent must already be current.
      group.updateWorldMatrix(true, false)
      const unit =
        (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)) * camera.position.distanceTo(group.parent.position)) /
        (height * group.parent.scale.x)
      points.forEach((point, i) => {
        point.scale.setScalar(unit * (point.material === active ? 6 : 4))
        positions.setXYZ(i, point.position.x, point.position.y, point.position.z)
      })
      positions.needsUpdate = true
    },
    dispose() {
      group.removeFromParent()
      shape.dispose()
      dot.dispose()
      active.dispose()
      links.dispose()
      lines.material.dispose()
    },
  }
}

export function viewControls(scene: Scene, camera: PerspectiveCamera, canvas: HTMLCanvasElement, invalidate: () => void) {
  // The studio dialog stops pointer events before document. Drive OrbitControls on the captured canvas instead.
  const orbit = new OrbitControls(camera)
  orbit.domElement = canvas
  orbit.minDistance = 0.03
  orbit.maxDistance = 70
  orbit.minPolarAngle = 0.01
  orbit.maxPolarAngle = Math.PI - 0.01
  const tool = new TransformControls(camera, canvas)
  tool.setColors('#ef8b85', '#87cba1', '#83b4ef', '#fff0be')
  tool.addEventListener('change', invalidate)
  scene.add(tool.getHelper())
  const guide = skeletonGuide()
  const ray = new Raycaster()
  const events = new AbortController()
  const { signal } = events
  let input: ViewInput | undefined
  let placements: Placement[] = []
  let drag: { id: number; x: number; y: number; button: number; tool: boolean; moved: boolean } | undefined
  let second: { id: number; x: number; y: number } | undefined
  function releaseSecond() {
    if (second && canvas.hasPointerCapture(second.id)) canvas.releasePointerCapture(second.id)
    second = undefined
  }

  function cancel() {
    const prior = drag
    if (!prior) return
    drag = undefined
    releaseSecond()
    if (prior.tool) {
      tool.reset()
      tool.pointerUp(null)
    } else orbit.reset()
    if (canvas.hasPointerCapture(prior.id)) canvas.releasePointerCapture(prior.id)
    invalidate()
  }
  function commitView() {
    if (input?.change) input.change(cameraEdit(input.spec, camera, orbit.target))
    invalidate()
  }
  function commitObject(view: ViewInput) {
    const { index = 0, joint, spec, change } = view
    const { root } = placements[index]!
    const objects = spec.objects.slice()
    const object = objects[index]!
    if (joint !== undefined && object.rig) {
      const { width, height } = placements[index]!.fit
      const rest = object.rig.joints.length ? object.rig.joints : autoJoints(height, width)
      const joints = rest.with(joint, coords(guide.points[joint]!.position))
      objects[index] = { ...object, rig: { ...object.rig, joints } }
    } else if (tool.mode === 'translate') objects[index] = { ...object, position: coords(root.position) }
    else if (tool.mode === 'scale') objects[index] = { ...object, scale: rounded(root.scale.x) }
    else {
      const { x, y, z } = root.rotation
      objects[index] = { ...object, rotation: coords(new Vector3(x, y, z).multiplyScalar(180 / Math.PI)) }
    }
    change?.({ ...spec, objects })
  }
  tool.addEventListener('objectChange', () => {
    if (!input || !drag?.tool) return
    drag.moved = true
    const index = input.index ?? 0
    const root = placements[index]!.root
    if (tool.mode === 'scale') {
      const s = root.scale.getComponent(tool.axis === 'Z' ? 2 : tool.axis === 'Y' ? 1 : 0)
      root.scale.setScalar(Number.isFinite(s) ? MathUtils.clamp(s, 0.01, 10) : input.spec.objects[index]!.scale)
    } else if (input.joint !== undefined) guide.points[input.joint]!.position.clampScalar(-3, 3)
    else root.position.clampScalar(-20, 20)
  })
  function pick(event: PointerEvent, view: ViewInput, gizmo: boolean) {
    if (!view.change) return
    const rect = canvas.getBoundingClientRect()
    const pointer = new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2)
    ray.setFromCamera(pointer, camera)
    if (guide.group.parent) {
      const point = ray.intersectObjects(guide.points, false)[0]?.object
      if (point) return view.selectJoint?.(guide.points.findIndex((p) => p === point))
    }
    if (gizmo) return
    const meshes = placements.flatMap((p) => p.meshes)
    for (const mesh of meshes) if (mesh instanceof SkinnedMesh) mesh.boundingSphere = null
    const hit = ray.intersectObjects(meshes, false)[0]?.object
    view.selectJoint?.(undefined)
    if (hit) view.select?.(placements.findIndex((model) => model.meshes.some((mesh) => mesh === hit)))
  }
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      if (drag && !drag.tool && !second && !e.isPrimary && e.pointerType === 'touch') {
        second = { id: e.pointerId, x: e.clientX, y: e.clientY }
        canvas.setPointerCapture(e.pointerId)
      }
      if (!input || !e.isPrimary || drag) e.stopImmediatePropagation()
    },
    { capture: true, signal },
  )
  // TransformControls also listens on the canvas. A second finger must never take over a joint drag.
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (second && drag && (e.pointerId === second.id || e.pointerId === drag.id)) {
        const finger = e.pointerId === second.id ? second : drag
        const distance = Math.hypot(drag.x - second.x, drag.y - second.y)
        orbit.pan((e.clientX - finger.x) / 2, (e.clientY - finger.y) / 2)
        finger.x = e.clientX
        finger.y = e.clientY
        const next = Math.hypot(drag.x - second.x, drag.y - second.y)
        if (distance > 1 && next > 1) orbit.dollyIn(distance / next)
        drag.moved = true
        invalidate()
        e.stopImmediatePropagation()
      } else if (!e.isPrimary) e.stopImmediatePropagation()
    },
    { capture: true, signal },
  )
  canvas.addEventListener(
    'pointerup',
    (e) => {
      if (second?.id === e.pointerId || drag?.id === e.pointerId) releaseSecond()
      if (!e.isPrimary) e.stopImmediatePropagation()
    },
    { capture: true, signal },
  )
  canvas.addEventListener(
    'pointerdown',
    (e) => {
      canvas.focus({ preventScroll: true })
      canvas.setPointerCapture(e.pointerId)
      orbit.saveState()
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, button: e.button, tool: tool.dragging, moved: false }
    },
    { signal },
  )
  canvas.addEventListener(
    'pointermove',
    (e) => {
      if (!drag || drag.id !== e.pointerId || drag.tool) return
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y
      if (!drag.moved && Math.hypot(dx, dy) < 3) return
      drag.moved = true
      drag.x = e.clientX
      drag.y = e.clientY
      if (drag.button === 1) orbit.dollyIn(Math.exp(dy / 150))
      else if (drag.button === 2 || e.shiftKey) orbit.pan(dx, dy)
      else {
        orbit.rotateLeft((dx * Math.PI) / canvas.clientHeight)
        orbit.rotateUp((dy * Math.PI) / canvas.clientHeight)
      }
      invalidate()
    },
    { signal },
  )
  canvas.addEventListener(
    'pointerup',
    (e) => {
      if (!input || !drag || e.pointerId !== drag.id) return
      const finished = drag
      drag = undefined
      if (!finished.moved) {
        if (finished.button === 0) pick(e, input, finished.tool)
      } else if (finished.tool) commitObject(input)
      else commitView()
    },
    { signal },
  )
  const interrupted = (e: PointerEvent) => {
    if (e.pointerId === drag?.id || e.pointerId === second?.id) cancel()
  }
  canvas.addEventListener('pointercancel', interrupted, { signal })
  canvas.addEventListener('lostpointercapture', interrupted, { signal })
  canvas.addEventListener('blur', cancel, { signal })
  canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal })
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!input || drag || document.activeElement !== canvas || e.ctrlKey || e.metaKey) return
      e.preventDefault()
      orbit.dollyIn(Math.exp(MathUtils.clamp(e.deltaY * (e.deltaMode ? 16 : 1), -300, 300) / 750))
      commitView()
    },
    { passive: false, signal },
  )
  canvas.addEventListener(
    'keydown',
    (e) => {
      if (!input || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'Escape' && drag) {
        cancel()
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (drag) return
      const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
      const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
      if (dx || dy) {
        if (e.shiftKey) orbit.pan(16 * dx, 16 * dy)
        else if (dx) orbit.rotateLeft((dx * Math.PI) / 36)
        else orbit.rotateUp((dy * Math.PI) / 36)
      } else if (e.key === '+' || e.key === '=') orbit.dollyIn(0.9)
      else if (e.key === '-') orbit.dollyOut(0.9)
      else return
      e.preventDefault()
      e.stopPropagation()
      commitView()
    },
    { signal },
  )

  return {
    cancel,
    refresh(next: ViewInput) {
      input = next
    },
    clear() {
      cancel()
      input = undefined
      placements = []
      guide.group.removeFromParent()
      tool.enabled = false
      tool.detach()
    },
    show(next: ViewInput, models: Placement[]) {
      const { index = 0, spec, joint, mode } = next
      if (!input || input.spec !== spec || input.change) frameCamera(spec, camera, orbit.target)
      input = next
      placements = models
      guide.group.removeFromParent()
      const model = placements[index]
      const rig = spec.objects[index]?.rig
      tool.enabled = !!(model && next.change && (mode !== 'inspect' || joint !== undefined))
      if (!model || !tool.enabled) return void tool.detach()
      if (rig) guide.attach(model, rig.joints, joint)
      const point = rig && joint !== undefined ? guide.points[joint] : undefined
      tool.setMode(point || mode === 'inspect' ? 'translate' : mode)
      tool.setSpace(point ? 'local' : 'world')
      tool.setSize(point ? 0.58 : 0.94)
      tool.showXY = tool.showYZ = tool.showXZ = tool.mode !== 'scale'
      tool.attach(point ?? model.root)
    },
    update: () => guide.update(camera, canvas.clientHeight),
    focus() {
      const model = placements[input?.index ?? 0]
      if (!input || !model) return
      if (!input.change) frameCamera(input.spec, camera, orbit.target)
      else {
        model.root.updateMatrixWorld(true)
        const box = new Box3().setFromObject(model.normalized, true)
        const direction = camera.position.clone().sub(orbit.target).normalize()
        const fov = MathUtils.degToRad(camera.fov / 2)
        const halfAngle = Math.min(fov, Math.atan(Math.tan(fov) * camera.aspect))
        const distance = (0.54 * box.getSize(new Vector3()).length()) / Math.sin(halfAngle)
        box.getCenter(orbit.target)
        camera.position.copy(orbit.target).addScaledVector(direction, distance)
        camera.lookAt(orbit.target)
      }
      commitView()
      canvas.focus({ preventScroll: true })
    },
    dispose() {
      events.abort()
      cancel()
      orbit.dispose()
      tool.dispose()
      guide.dispose()
    },
  }
}
