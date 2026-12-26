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
}

export function activate(context: PluginContext) {
  const models: ModelChoice[] = (Object.keys(tools) as StudioKind[]).map((kind) => ({
    id: `test-studio-${kind}`,
    name: '本机 ' + kind,
    tiers: [],
    capabilities: tools[kind],
    creative: { studio: { kind, ...(kind === 'reference' ? { audio: true, video: true } : {}) } },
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
      if (spec.kind === 'track') {
        const clip = async (name: string) => {
          const file = join(r.dir, name + '.mp4')
          await copyFile(source, file)
          return { kind: 'video' as const, file, mime: 'video/mp4', width: 96, height: 64, duration: 1, fps: 12 }
        }
        return {
          outputs: [await clip('effect'), await clip('mask')],
          trajectory: [
            { x: 0.2, y: 0.2, t: 0 },
            { x: 0.8, y: 0.8, t: 1 },
          ],
        }
      }
      const image = async (name: string) => {
        const file = join(r.dir, name + '.png')
        await copyFile(source, file)
        const bytes = await readFile(file)
        return { kind: 'image' as const, file, mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
      }
      if (spec.kind === 'layerd' || spec.kind === 'layered')
        return { outputs: [await image('composite'), await image('bottom'), await image('top')] }
      if (spec.kind === 'annotate' && r.media?.length === 2 && r.prompt.includes('参考图 2')) return { outputs: [await image('marked')] }
      if (spec.kind === 'portrait' || spec.kind === 'relight') return { outputs: [await image('picture')] }
      throw new Error('该测试不运行模型')
    },
  }
  context.backends.register(backend)
}
