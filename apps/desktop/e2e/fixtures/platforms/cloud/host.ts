import type { PluginContext } from '@picreation/plugin-api'

/**
 * A platform that answers without the network: it takes a key that starts with `good-`, with a balance, and refuses any
 * other, as a platform's balance call does.
 */
export function activate(context: PluginContext): void {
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
      if (!credentials['apiKey']?.startsWith('good-')) throw new Error('API 密钥无效或没有权限')
      return { amount: 5, currency: 'USD' }
    },
  })
}
