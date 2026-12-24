import type { Backend, PluginContext } from '@picreation/plugin-api'

/** An engine that finds out only while it works that its model does not fit, as a real one on a small card does. */
export function activate(context: PluginContext): void {
  const backend: Backend = {
    id: 'weak',
    catalog: () => ({
      ready: true,
      models: [{ id: 'fine-matte', name: '精细抠图', tiers: ['high'], capabilities: ['remove-background'] }],
      capabilities: ['remove-background'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: () => () => {},
    check: async () => ({ ok: true, seconds: 1 }),
    async generate() {
      throw new Error('显存不足：需要 6 GB，可用 4 GB')
    },
  }
  context.backends.register(backend)
}
