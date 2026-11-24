/** Volcengine Ark's Seedream and Seedance models; the models and calls are in provider.json. */
import type { PluginContext } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition))
}
