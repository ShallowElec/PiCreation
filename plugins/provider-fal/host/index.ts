/**
 * fal.ai: the models and calls are in provider.json. The hooks say two things the definition cannot: Wan takes a
 * video's length as a frame count, and FLUX answers a picture its safety check flagged with a black picture rather
 * than an error, which is dropped so the run reports the refusal.
 */
import type { Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

export const hooks: ProviderHooks = {
  // Wan makes 4n + 1 frames: 81 at 16 fps are its five seconds.
  variables: (variables, request) =>
    request.duration && request.fps ? { ...variables, frames: Math.round(request.duration * request.fps) + 1 } : variables,
  response: (_operation, answer) => {
    const { has_nsfw_concepts: flags, images } = (answer ?? {}) as { has_nsfw_concepts?: unknown; images?: Json[] }
    if (!Array.isArray(flags) || !Array.isArray(images)) return answer
    return { ...(answer as Record<string, Json>), images: images.filter((_, i) => flags[i] !== true) }
  },
}

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition, hooks))
}
