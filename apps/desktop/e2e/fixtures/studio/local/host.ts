import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, ModelChoice, PluginContext, StudioKind } from '@picreation/plugin-api'
import { recording } from './recording.ts'

const tools: Record<StudioKind, string[]> = {
  annotate: ['text-to-image', 'references'],
  layerd: ['studio-image'],
  layered: ['studio-image'],
  track: ['studio-video'],
  move: ['studio-video'],
  portrait: ['studio-image', 'studio-video'],
  relight: ['studio-image'],
  direct: ['text-to-video', 'image-to-video'],
  reference: ['text-to-video', 'references'],
  ocr: ['studio-image'],
  retype: ['studio-image'],
  concept: ['studio-image'],
  fusion: ['references'],
  colorize: ['studio-image'],
  spatial: ['studio-video'],
  videoEdit: ['studio-video'],
  remake: ['studio-video'],
  retarget: ['studio-video'],
  separate: ['studio-audio'],
  lip: ['studio-video'],
  ink: ['studio-image'],
  pins: ['studio-video'],
  vector: ['studio-image'],
  align: ['studio-audio'],
  voice: ['studio-audio'],
  grade: ['studio-image', 'studio-video'],
  tryon: ['studio-image'],
  matte: ['studio-video'],
  clean: ['studio-video'],
  manga: ['studio-image'],
  tween: ['studio-video'],
  keyer: ['studio-video'],
  model3d: ['studio-image'],
  scene3d: ['studio-image', 'studio-video'],
}

export function activate(context: PluginContext) {
  const licence = {
    name: 'Studio-Review',
    url: 'https://example.org/licence',
    terms: '仅供创作工具箱交互测试，请确认可用于本项目。',
    commercial: false,
  }
  const listeners = new Set<() => void>()
  const subscribe = (changed: () => void) => {
    listeners.add(changed)
    return () => {
      listeners.delete(changed)
    }
  }
  let installed = false
  const models: ModelChoice[] = (Object.keys(tools) as StudioKind[]).map((kind) => ({
    id: `test-studio-${kind}`,
    name: '本机 ' + kind,
    tiers: [],
    capabilities: tools[kind],
    ...(kind === 'ink' || kind === 'clean' ? { licence } : {}),
    creative: { studio: { kind, ...(['reference', 'lip', 'separate', 'align'].includes(kind) ? { audio: true, video: true } : {}) } },
  }))
  const backend: Backend = {
    id: 'studio',
    library: {
      state: () => ({
        items: [
          {
            id: 'test-studio-ink',
            name: '测试提线包',
            kind: 'model',
            capabilities: ['studio-image'],
            state: installed ? 'installed' : 'available',
            licence,
          },
        ],
      }),
      onChange: subscribe,
      download(id) {
        if (id !== 'test-studio-ink') throw new Error('未知的测试模型')
        installed = true
        listeners.forEach((l) => l())
      },
      cancel() {
        throw new Error('本地测试资源无需传输')
      },
      async remove() {
        throw new Error('测试模型不可删除')
      },
      async refresh() {
        listeners.forEach((l) => l())
      },
    },
    catalog: () => ({
      ready: true,
      local: true,
      models: models.map((m) => (m.id === 'test-studio-ink' && !installed ? { ...m, lacking: ['测试提线包'] } : m)),
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: subscribe,
    check: async (r) =>
      `test-studio-${r.creation?.studio?.kind}` === r.model &&
      (r.creation?.studio?.kind === 'voice' ? !r.media?.length && r.prompt && r.duration === undefined : r.media?.length)
        ? { ok: true }
        : { ok: false, reason: '缺少本机素材或请求类型错误' },
    async generate(r) {
      const spec = r.creation!.studio!
      if (spec.kind === 'voice') {
        const file = join(r.dir, 'spoken.wav')
        await writeFile(file, recording())
        return { outputs: [{ kind: 'audio', mime: 'audio/wav', file, duration: 1 }] }
      }
      const source = r.media![0]!
      if (spec.kind === 'model3d' || spec.kind === 'scene3d') {
        const mesh = join(r.dir, 'scene.glb')
        const file = join(r.dir, 'render.png')
        if (spec.kind === 'scene3d' && (r.meshes?.length !== spec.objects.length || !r.meshes[0]!.endsWith('.glb')))
          throw new Error('场景需要对应的三维模型')
        await copyFile(r.meshes?.[0] ?? new URL('./sample.glb', import.meta.url), mesh)
        await copyFile(new URL('./render.png', import.meta.url), file)
        return { mesh, outputs: [{ kind: 'image', file, mime: 'image/png', width: 768, height: 768 }] }
      }
      const clip = async (name: string, input = source) => {
        const file = join(r.dir, name + '.mp4')
        await copyFile(input, file)
        return { kind: 'video' as const, file, mime: 'video/mp4', width: 144, height: 96, duration: 1, fps: 12 }
      }
      if (spec.kind === 'pins') {
        const pinFrames = Array.from({ length: 12 }, (_, i) => spec.points.map((pt) => [pt.x, pt.y, i !== 5] as [number, number, boolean]))
        return { outputs: [await clip('points')], studioData: { pinFrames } }
      }
      if (spec.kind === 'matte' || spec.kind === 'keyer')
        return { outputs: [await clip('cutout'), await clip('alpha'), await clip('foreground')] }
      if (spec.kind === 'clean') return { outputs: [await clip('clean')] }
      if (spec.kind === 'separate' || spec.kind === 'align') {
        const wav = async (name: string) => {
          const file = join(r.dir, name + '.wav')
          await copyFile(source, file)
          return { kind: 'audio' as const, file, mime: 'audio/wav', duration: 1 }
        }
        if (spec.kind === 'align')
          return {
            outputs: [await wav('timed')],
            studioData: {
              words: [
                { text: '海', start: 0.1, end: 0.35 },
                { text: '面', start: 0.36, end: 0.75 },
              ],
            },
          }
        return { outputs: [await wav('target'), await wav('residual')] }
      }
      if (spec.kind === 'retarget') return { outputs: [await clip('performance', r.media![1]!)] }
      if (spec.kind === 'lip' || spec.kind === 'videoEdit' || spec.kind === 'remake') return { outputs: [await clip('edit')] }
      if (spec.kind === 'track') {
        return {
          outputs: [await clip('effect'), await clip('mask')],
          trajectory: [
            { x: 0.2, y: 0.2, t: 0 },
            { x: 0.8, y: 0.8, t: 1 },
          ],
        }
      }
      const image = async (name: string, input = source) => {
        const file = join(r.dir, name + '.png')
        await copyFile(input, file)
        const bytes = await readFile(file)
        return { kind: 'image' as const, file, mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
      }
      const box: [number, number, number, number] = [0.1, 0.2, 0.7, 0.52]
      if (spec.kind === 'tryon') return { outputs: [await image('outfit', r.media![1]!)] }
      if (spec.kind === 'ink' && installed) return { outputs: await Promise.all(r.media!.map((m, i) => image(`ink-${i}`, m))) }
      if (spec.kind === 'manga') {
        const originals = r.media!.slice(0, r.media!.length - spec.names.length)
        const pages = originals.map(() => ({
          panels: [box],
          dialogue: [{ text: '出发吧', panel: 0, box, speaker: '小舟' }],
          characters: [{ box, name: '小舟' }],
        }))
        return { outputs: await Promise.all(originals.map((m, i) => image(`page-${i}`, m))), studioData: { pages } }
      }
      if (spec.kind === 'vector')
        return {
          outputs: [await image('vector')],
          studioData: {
            art: spec.art ?? {
              width: 144,
              height: 96,
              paths: [{ d: 'M 24 24 L 120 24 L 70 80 Z', fill: '#34aabb', stroke: '#222222', weight: 1, opacity: 1, rule: 'nonzero' }],
            },
          },
        }
      if (spec.kind === 'grade')
        return { outputs: [await image('graded')], studioData: { lut: spec.lut ?? Buffer.alloc(29478).toString('base64') } }
      if (spec.kind === 'ocr') return { outputs: [await image('read')], studioData: { lines: [{ text: '海而', box, score: 0.8 }] } }
      if (spec.kind === 'retype') {
        const lines = spec.edits.map((e) => ({ ...e, score: 0.99 }))
        return { outputs: [await image('fixed')], ...(spec.verify && { studioData: { lines, passes: 1 } }) }
      }
      if (spec.kind === 'concept')
        return {
          outputs: [await image('selection'), await image('subject'), await image('mask')],
          studioData: { instances: [{ box, score: 0.93 }] },
        }
      if (spec.kind === 'fusion' && spec.roles.every((role, i) => r.prompt.includes(`Image ${i + 1}: ${role}`)))
        return { outputs: [await image('fused')] }
      if (spec.kind === 'colorize') return { outputs: await Promise.all(r.media!.slice(2).map((m, i) => image(`frame-${i}`, m))) }
      if (spec.kind === 'layerd' || spec.kind === 'layered')
        return { outputs: [await image('composite'), await image('bottom'), await image('top')] }
      if (spec.kind === 'annotate' && r.media?.length === 2 && r.prompt.includes('参考图 2')) return { outputs: [await image('marked')] }
      if (spec.kind === 'portrait' || spec.kind === 'relight') return { outputs: [await image('picture')] }
      throw new Error('该测试不运行模型')
    },
  }
  context.backends.register(backend)
}
