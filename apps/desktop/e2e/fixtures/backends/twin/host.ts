import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, PluginContext } from '@picreation/plugin-api'

/** A picture of one grey pixel: what is drawn does not matter, only which backend drew it. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==', 'base64')

/** A second backend offering a model the demo backend offers too, so that model can run in two places. */
export function activate(context: PluginContext): void {
  const backend: Backend = {
    id: 'twin',
    library: context.models.offers(() => [
      {
        id: 'moss-q4',
        name: 'MOSS-Image SFT Q4',
        files: [
          {
            name: 'MOSS-Image SFT Q4',
            file: 'moss-q4.gguf',
            into: 'models',
            urls: ['https://example.invalid/moss-q4.gguf'],
            size: 1_500_000_000,
            sha256: 'a'.repeat(64),
          },
        ],
      },
    ]),
    catalog: () => ({
      ready: true,
      local: true,
      models: [
        {
          id: 'moss-image-sft',
          name: 'MOSS-Image SFT',
          tiers: ['reference', 'high', 'turbo'],
          creative: { layout: { modes: ['generate'] } },
        },
      ],
      capabilities: ['text-to-image'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: () => () => {},
    check: async () => ({ ok: true, seconds: 1 }),
    async generate(r) {
      const file = join(r.dir, 'picture.png')
      await writeFile(file, PIXEL)
      context.log(`drew "${r.prompt}"`)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 1, height: 1 }], seed: r.seed ?? 0 }
    },
  }
  context.backends.register(backend)
}
