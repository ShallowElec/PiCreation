/**
 * Google's Gemini API: the models and calls are in provider.json. The hook keeps only the model's own steps of an
 * interaction, since its answer also repeats the pictures it was given, which are not results.
 */
import type { Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

export const hooks: ProviderHooks = {
  response: (operation, answer) => {
    const steps = (answer as { steps?: Json[] } | null)?.steps
    if (operation !== 'video' || !Array.isArray(steps)) return answer
    return { ...(answer as Record<string, Json>), steps: steps.filter((s) => (s as { type?: unknown } | null)?.type === 'model_output') }
  },
}

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition, hooks))
}
