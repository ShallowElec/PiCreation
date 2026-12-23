/**
 * Google's Gemini API: the models and calls are in provider.json. The hook keeps only the model's own steps of an
 * interaction, since its answer also repeats the pictures it was given, which are not results.
 */
import type { Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

/** The image API can finish normally without a picture; name its documented reason instead of a vague empty-result error. */
function imageFailure(answer: Json): string | undefined {
  const response = answer as {
    candidates?: ({ content?: { parts?: ({ inlineData?: { data?: unknown } } | null)[] }; finishReason?: unknown } | null)[]
  } | null
  if (!Array.isArray(response?.candidates)) return undefined
  const reasons = new Set<unknown>()
  for (const candidate of response.candidates) {
    const parts = candidate?.content?.parts
    if (Array.isArray(parts) && parts.some((part) => typeof part?.inlineData?.data === 'string')) return undefined
    reasons.add(candidate?.finishReason)
  }
  if (reasons.has('MAX_TOKENS')) return '平台未返回图片：输出达到长度上限，请缩短提示词后重试'
  if (reasons.has('IMAGE_OTHER')) return '平台未返回图片：模型未能生成图片，请稍后重试'
  return undefined
}

export const hooks: ProviderHooks = {
  response: (operation, answer) => {
    if (operation === 'image') {
      const failure = imageFailure(answer)
      if (failure) throw new Error(failure)
    }
    const steps = (answer as { steps?: Json[] } | null)?.steps
    if (operation !== 'video' || !Array.isArray(steps)) return answer
    return { ...(answer as Record<string, Json>), steps: steps.filter((s) => (s as { type?: unknown } | null)?.type === 'model_output') }
  },
}

export function activate(context: PluginContext): void {
  context.backends.register(context.providers.define(definition, hooks))
}
