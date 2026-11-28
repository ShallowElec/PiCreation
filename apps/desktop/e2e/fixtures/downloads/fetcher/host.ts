import type { PluginContext } from '@picreation/plugin-api'

/** Queues the file the test serves, which `PICREATION_TEST_DOWNLOAD` names as `{ url, size, sha256 }`. */
export function activate(context: PluginContext): void {
  context.commands.register('fetch', async () => {
    const { url, size, sha256 } = JSON.parse(process.env['PICREATION_TEST_DOWNLOAD'] ?? '{}') as {
      url: string
      size: number
      sha256: string
    }
    await context.downloads.enqueue({ urls: [url], file: 'model.safetensors', into: 'data', name: '测试模型', size, sha256 })
  })
}
