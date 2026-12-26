import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, PluginContext } from '@picreation/plugin-api'

// 16x16, from left to right: clear, translucent and blue. Read the actual output back on the canvas.
const stripes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAKUlEQVQ4jWMQEhJiQMaKZVsbkLFz9c7/+DDDqAH/R8Ng52gYVA+LMAAAfqu7kOIGRnoAAAAASUVORK5CYII=',
  'base64',
)
const drawing = ['text-to-image', 'control']
const kinds = ['depth', 'pose', 'scribble', 'canny'] as const

export function activate(context: PluginContext): void {
  const backend: Backend = {
    id: 'drawing',
    catalog: () => ({
      ready: true,
      local: true,
      models: [
        {
          id: 'poster',
          name: '海报排版',
          tiers: [],
          capabilities: ['text-to-image', 'references'],
          creative: { layout: { modes: ['generate'], style: true, palette: { global: 16, region: 5 } }, background: { matchFirst: true } },
        },
        {
          id: 'draw',
          family: 'z',
          name: '草图绘画',
          tiers: [],
          capabilities: drawing,
          creative: { drawing: { kinds: [...kinds], fullRange: true } },
        },
        {
          id: 'cutout',
          family: 'q',
          name: '透明素材',
          tiers: [],
          capabilities: drawing,
          creative: { transparent: true, drawing: { kinds: [...kinds, 'lineart'], fullRange: true } },
        },
        { id: 'clip', name: '镜头练习', tiers: [], capabilities: ['text-to-video'], creative: { motion: { mode: 'prompt' } } },
      ],
      capabilities: ['text-to-image'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [
        { id: 'control-z', name: '草图控制', family: 'z', kinds: [...kinds], matchSize: true },
        { id: 'control-q', name: '素材控制', family: 'q', kinds: [...kinds, 'lineart'], matchSize: true },
      ],
    }),
    onCatalog: () => () => {},
    check: async () => ({ ok: true, seconds: 1 }),
    async generate(r) {
      const file = join(r.dir, 'proof.png')
      const control = r.control
      if (control && (control.adapter !== (r.model === 'draw' ? 'control-z' : 'control-q') || control.start !== 0 || control.end !== 1))
        throw new Error('控制模型或生效范围不正确')
      const map = control && (await readFile(control.path))
      if (map && (map.readUInt32BE(16) !== r.width || map.readUInt32BE(20) !== r.height)) throw new Error('控制图尺寸不正确')
      const transparent = r.creation?.transparent
      if (transparent && r.model !== 'cutout') throw new Error('透明参数不适用于所选模型')
      const image = transparent
        ? stripes
        : (map ?? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==', 'base64'))
      await writeFile(file, image)
      return {
        outputs: [{ kind: 'image', file, mime: 'image/png', width: image.readUInt32BE(16), height: image.readUInt32BE(20) }],
        seed: r.seed ?? 0,
      }
    },
  }
  context.backends.register(backend)
}
