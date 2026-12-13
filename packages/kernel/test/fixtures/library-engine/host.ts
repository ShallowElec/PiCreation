import { copyFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, BackendCatalog, Choice, PluginContext } from '@picreation/plugin-api'

/** What every run answers: what is drawn does not matter, only which ids reached the engine. */
const PICTURE = fileURLToPath(new URL('picture.png', import.meta.url))

/**
 * An engine that names its choices by its machine's paths, as the built-in ones do: every file of the model library is
 * offered as a model, a LoRA, a VAE and a ControlNet, each named by its path, and a workflow of no file by a path in
 * the plugin's own folder.
 */
export function activate(context: PluginContext): void {
  const catalog = (): BackendCatalog => {
    const files = context.models.list().map((e): Choice => ({ id: e.path, name: basename(e.path), file: e.path }))
    return {
      ready: true,
      models: [
        ...files.map((c) => ({ ...c, tiers: ['standard'] })),
        { id: `workflow:${join(context.dataDir, 'flows', 'a.json')}`, name: 'a', tiers: ['standard'] },
      ],
      capabilities: ['text-to-image', 'control'],
      vaes: files,
      loras: files,
      samplers: [],
      schedulers: [],
      controls: files.map((c) => ({ ...c, kinds: ['depth'] })),
    }
  }
  const backend: Backend = {
    id: 'library',
    catalog,
    onCatalog: (listener) => context.models.onChange(listener),
    check: async () => ({ ok: true, seconds: 1 }),
    async generate(r) {
      const file = join(r.dir, 'picture.png')
      await copyFile(PICTURE, file)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 1, height: 1 }], seed: r.seed ?? 0 }
    },
  }
  context.backends.register(backend)
}
