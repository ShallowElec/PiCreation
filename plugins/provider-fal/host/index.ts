/**
 * fal.ai: the models and calls are in provider.json. The hooks say what the definition cannot: H3 Max takes a video's
 * resolution in capitals (768P), RIFE the frames to add between two rather than the multiplier, SAM 2 a click as a label
 * of 1 or 0, MMAudio a length of 1 to 30 s and a seed below 65536, and FLUX answers a picture its safety check flagged
 * with a black picture rather than an error, which is dropped so the run reports the refusal.
 */
import type { Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

/** A click on the picture as `segment` asks for it: `{ x, y, include }` in the picture's pixels. */
interface Point {
  x: number
  y: number
  include: boolean
}

export const hooks: ProviderHooks = {
  variables: (variables, request) => {
    const more: Record<string, unknown> = {}
    // H3 Max takes 480P, 768P or 1080P: the shorter side, as the kit's `resolution` (768p) is, but in capitals.
    more['resolutionUpper'] = `${Math.min(request.width, request.height)}P`
    // MMAudio refuses a length outside 1–30 s or a seed outside 0–65535 with a 422, after the video is uploaded.
    if (request.duration !== undefined) more['soundLength'] = Math.min(30, Math.max(1, request.duration))
    if (request.seed !== null) more['soundSeed'] = request.seed % 65536
    const multiplier = request.params?.['multiplier']
    if (typeof multiplier === 'number') more['between'] = multiplier - 1
    const points = request.params?.['points']
    if (Array.isArray(points))
      more['points'] = (points as unknown as Point[]).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), label: p.include ? 1 : 0 }))
    return { ...variables, ...more }
  },
  response: (_operation, answer) => {
    const { has_nsfw_concepts: flags, images } = (answer ?? {}) as { has_nsfw_concepts?: unknown; images?: Json[] }
    if (!Array.isArray(flags) || !Array.isArray(images)) return answer
    return { ...(answer as Record<string, Json>), images: images.filter((_, i) => flags[i] !== true) }
  },
}

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition, hooks))
}
