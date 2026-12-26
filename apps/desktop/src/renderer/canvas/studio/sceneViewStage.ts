import {
  AmbientLight,
  Color,
  DirectionalLight,
  DoubleSide,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGLRenderer,
} from 'three'
import { viewControls } from './sceneViewControls'
import { viewAssets, type Placement } from './sceneViewModel'
import type { ViewInput, ViewStatus } from './SceneViewport'

export function openView(canvas: HTMLCanvasElement, context: WebGL2RenderingContext, status: (value: ViewStatus) => void) {
  const renderer = new WebGLRenderer({ canvas, context })
  renderer.debug.onShaderError = () => {
    throw new Error('Shader unavailable')
  }
  const scene = new Scene()
  const background = new Color()
  scene.background = background
  const camera = new PerspectiveCamera(38, 1, 0.01, 1000)
  camera.position.set(0, 1.4, 4)
  const ambient = new AmbientLight()
  const lights = Array.from({ length: 3 }, () => new DirectionalLight())
  const floor = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: '#808080', roughness: 0.8, side: DoubleSide }))
  floor.rotation.x = -Math.PI / 2
  scene.add(ambient, ...lights, floor)
  const assets = viewAssets()
  let frame = 0
  let disposed = false
  let input: ViewInput
  let models: Placement[] = []
  let request: AbortController | undefined
  let sourceKey = ''
  let ready = false
  let loaded = false
  const controls = viewControls(scene, camera, canvas, invalidate)
  const observer = new ResizeObserver(invalidate)
  observer.observe(canvas)
  canvas.addEventListener('webglcontextlost', lost)

  function clear() {
    request?.abort()
    cancelAnimationFrame(frame)
    frame = 0
    loaded = ready = false
    controls.clear()
    for (const model of models) model.dispose()
    models = []
  }
  function lost(event: Event) {
    event.preventDefault()
    clear()
    status({ state: 'lost' })
  }
  function invalidate() {
    if (!frame && loaded && !disposed) frame = requestAnimationFrame(draw)
  }
  function draw() {
    frame = 0
    const { clientWidth, clientHeight } = canvas
    if (!clientWidth || !clientHeight) return
    const ratio = Math.min(window.devicePixelRatio, 2)
    const width = Math.round(clientWidth * ratio),
      height = Math.round(clientHeight * ratio)
    try {
      if (canvas.width !== width || canvas.height !== height) renderer.setSize(width, height, false)
      controls.update()
      renderer.render(scene, camera)
      if (!ready) {
        ready = true
        status({ state: 'ready', duration: Math.max(...models.map((model) => model.duration)) })
      }
    } catch {
      clear()
      status({ state: 'render' })
    }
  }
  function apply() {
    const { spec, media, change, time } = input
    controls.cancel()
    floor.visible = spec.floor
    background.set(spec.background)
    ambient.intensity = spec.ambient * Math.PI
    lights.forEach((light, i) => {
      const source = spec.lights[i]
      light.visible = !!source && Math.hypot(...source.position) > 0.0001
      if (source && light.visible) {
        light.position.fromArray(source.position)
        light.color.set(source.color)
        light.intensity = source.power
      }
    })
    models.forEach((model, i) => {
      const object = spec.objects[i]!
      const id = object.material.texture
      model.apply(object, change ? spec.frame / spec.fps : time, assets.texture(id === undefined ? undefined : media[id]))
    })
    controls.show(input, models)
    invalidate()
  }
  async function load(ids: string[], signal: AbortSignal) {
    try {
      const maps = input.spec.objects.map(({ material }) => {
        if (material.texture === undefined) return
        const texture = input.media[material.texture]
        if (!texture) throw new Error('Missing texture')
        return texture
      })
      await assets.load(ids, maps, signal)
      if (signal.aborted) return
      for (const id of ids) {
        const model = assets.place(id, !!input.change)
        models.push(model)
        scene.add(model.root)
      }
      loaded = true
      apply()
      input.onFit?.(models.map((model) => model.fit))
    } catch {
      if (signal.aborted) return
      clear()
      status({ state: 'asset' })
    }
  }
  return {
    show(next: ViewInput) {
      const previous = input
      input = next
      const ids = next.spec.objects.map((_, i) => next.media[i]!.mesh!)
      const key = `${!!next.change}:${ids.join(',')}:${next.spec.objects.map(({ material }) => (material.texture === undefined ? '' : (next.media[material.texture]?.asset ?? '?'))).join(',')}`
      if (key !== sourceKey) {
        clear()
        sourceKey = key
        status({ state: 'loading' })
        request = new AbortController()
        void load(ids, request.signal)
      } else if (loaded) {
        if (
          previous.spec === next.spec &&
          previous.index === next.index &&
          previous.joint === next.joint &&
          previous.mode === next.mode &&
          previous.time === next.time
        ) {
          controls.refresh(next)
          return
        }
        try {
          apply()
        } catch {
          clear()
          status({ state: 'render' })
        }
      }
    },
    focus: controls.focus,
    dispose() {
      disposed = true
      observer.disconnect()
      canvas.removeEventListener('webglcontextlost', lost)
      clear()
      controls.dispose()
      assets.dispose()
      floor.geometry.dispose()
      floor.material.dispose()
      renderer.dispose()
      if (!context.isContextLost()) renderer.forceContextLoss()
    },
  }
}
