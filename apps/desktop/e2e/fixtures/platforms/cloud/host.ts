import type { PluginContext } from '@picreation/plugin-api'

/**
 * A platform that answers without the network: it takes a key that starts with `good-`, with a balance, and refuses
 * any other the first time it is asked about it, as a platform's balance call does, in provider-kit's words. Asked
 * again, it cannot be reached, as through a proxy that does not answer; asked about a key that starts with `offline-`,
 * it cannot be reached at all.
 */
export function activate(context: PluginContext): void {
  const refused = new Set<string>()
  context.backends.register({
    id: 'test-cloud',
    catalog: () => ({
      ready: true,
      cloud: true,
      models: [{ id: 'cloud-image', name: '云端图片', tiers: ['standard'] }],
      capabilities: ['text-to-image'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }),
    onCatalog: () => () => {},
    generate: () => Promise.reject(new Error('测试平台不生成图片')),
    balance: async (credentials) => {
      const key = credentials['apiKey'] ?? ''
      if (key.startsWith('good-')) return { amount: 5, currency: 'USD' }
      if (key.startsWith('offline-') || refused.has(key)) throw new Error('无法连接平台：检查网络或代理后重试')
      refused.add(key)
      throw new Error('API 密钥无效或无权限')
    },
  })
}
