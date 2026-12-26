import { copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, ModelChoice, PluginContext, StudioKind } from '@picreation/plugin-api'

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
}

export function activate(context: PluginContext) {
  const models: ModelChoice[] = (Object.keys(tools) as StudioKind[]).map((kind) => ({
    id: `test-studio-${kind}`,
    name: '本机 ' + kind,
    tiers: [],
    capabilities: tools[kind],
    creative: { studio: { kind, ...(['reference', 'lip', 'separate'].includes(kind) ? { audio: true, video: true } : {}) } },
  }))
  const backend: Backend = {
    id: 'studio',
    catalog: () => ({
      ready: true,
      local: true,
      models,
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: () => () => {},
    check: async (r) =>
      `test-studio-${r.creation?.studio?.kind}` === r.model && r.media?.length
        ? { ok: true }
        : { ok: false, reason: '缺少本机素材或请求类型错误' },
    async generate(r) {
      const source = r.media![0]!
      const spec = r.creation!.studio!
      const clip = async (name: string, input = source) => {
        const file = join(r.dir, name + '.mp4')
        await copyFile(input, file)
        return { kind: 'video' as const, file, mime: 'video/mp4', width: 144, height: 96, duration: 1, fps: 12 }
      }
      if (spec.kind === 'separate') {
        const wav = async (name: string) => {
          const file = join(r.dir, name + '.wav')
          await copyFile(source, file)
          return { kind: 'audio' as const, file, mime: 'audio/wav', duration: 1 }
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
