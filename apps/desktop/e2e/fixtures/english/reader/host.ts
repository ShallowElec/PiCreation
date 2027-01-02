import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, PluginContext } from '@picreation/plugin-api'

/** A picture of one grey pixel: what is drawn does not matter, only what it was asked for. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==', 'base64')

/** A backend whose one model reads English prompts only. */
export function activate(context: PluginContext): void {
  const backend: Backend = {
    id: 'reader',
    catalog: () => ({
      ...{ ready: true, local: true, capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
      models: [{ id: 'reads-english', name: 'Reads English', tiers: [], promptLanguages: ['en'] }],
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
