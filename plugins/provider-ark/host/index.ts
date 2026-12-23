/** Volcengine Ark's Seedream and Seedance models; the models and calls are in provider.json. */
import type { Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

/** Ark can answer 200 with an item error rather than an image. */
export const hooks: ProviderHooks = {
  response: (operation, answer) => {
    if (operation !== 'image') return answer
    const data = (answer as { data?: Json[] } | null)?.data
    if (!Array.isArray(data)) return answer
    // An item error must not discard paid pictures in the same batch.
    let hasItemError = false
    for (const item of data) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const image = item['b64_json']
      if (typeof image === 'string' && image.length) return answer
      if (item['error'] !== undefined && item['error'] !== null) hasItemError = true
    }
    if (hasItemError) throw new Error('平台未返回图片：方舟未能生成图片，请修改提示词或稍后重试')
    return answer
  },
}

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition, hooks))
}
