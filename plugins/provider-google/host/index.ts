/** The requests are in provider.json. Google may return intermediate thoughts or repeat the inputs alongside the result. */
import type { GenerateRequest, Json, PluginContext, ProviderHooks } from '@picreation/plugin-api'
import definition from '../provider.json' with { type: 'json' }

function imageResult(answer: Json): Json {
  type Part = { thought?: boolean; inlineData?: Record<string, Json> }
  const response = answer as {
    candidates?: ({ content?: { parts?: (Part | null)[] }; finishReason?: unknown } | null)[]
    usageMetadata?: {
      promptTokenCount?: number
      candidatesTokenCount?: number
      thoughtsTokenCount?: number
      candidatesTokensDetails?: { modality: string; tokenCount: number }[]
    }
  } | null
  if (!Array.isArray(response?.candidates)) return answer
  const pictures: Json[] = []
  const reasons = new Set<unknown>()
  for (const candidate of response.candidates) {
    const parts = candidate?.content?.parts
    if (Array.isArray(parts)) {
      for (const part of parts) if (!part?.thought && typeof part?.inlineData?.['data'] === 'string') pictures.push(part.inlineData)
    }
    reasons.add(candidate?.finishReason)
  }
  if (!pictures.length) {
    if (reasons.has('MAX_TOKENS')) throw new Error('平台未返回图片：输出达到长度上限，请缩短提示词后重试')
    if (reasons.has('IMAGE_OTHER')) throw new Error('平台未返回图片：模型未能生成图片，请稍后重试')
  }

  // A partial token breakdown must not replace the picture estimate with just the input charge.
  const result: Record<string, Json> = { ...(answer as Record<string, Json>), pictures }
  const {
    promptTokenCount: input,
    candidatesTokenCount: output,
    thoughtsTokenCount = 0,
    candidatesTokensDetails,
  } = response.usageMetadata ?? {}
  const images = Array.isArray(candidatesTokensDetails)
    ? candidatesTokensDetails.find((c) => c?.modality === 'IMAGE')?.tokenCount
    : undefined
  if (typeof input === 'number' && typeof output === 'number' && typeof images === 'number' && output >= images)
    result['tokens'] = { input, images, text: output - images + thoughtsTokenCount }
  return result
}

const banana = definition.models.find((m) => m.id === 'gemini-nano-banana-3')!
const editSide = 2048

/** Edit steps give the source dimensions, not a generation preset. Quote the 2K budget without imposing a square crop. */
function forGoogle(request: GenerateRequest): GenerateRequest | string {
  if (request.model !== banana.id) return request
  const { width, height } = request
  if (request.mask || request.task === 'inpaint') {
    if (!request.init || !request.mask) return 'Nano Banana 3 局部重绘需要原图和同尺寸的 PNG 蒙版'
    const shorter = Math.min(width, height)
    if (shorter < 512 || width * height > editSide ** 2 || Math.max(width, height) > 8 * shorter)
      return `Nano Banana 3 的蒙版重绘区域 ${width}×${height} 不合适：短边至少 512 像素，总像素不超过 2048×2048，长宽比不超过 8:1`
  } else if (request.task !== 'remove-background') {
    // The kit allows arbitrary redraw sizes, but the workbench needs the tile back at exactly the size it sent.
    if (request.init && !banana.limits.sizes.some((s) => s.width === width && s.height === height))
      return `Nano Banana 3 不支持 ${width}×${height} 的整图重绘，请选择预设尺寸或改用指令编辑`
    return request
  }
  return { ...request, width: editSide, height: editSide }
}

const hooks: ProviderHooks = {
  variables: (variables, { model, width, height, tier, task, mask, media, creation }) => {
    if (model !== banana.id) return variables
    // Resolution is an area budget, not a side length: even a 2816×352 panorama is 1K.
    const imageSize = width === 4096 && height === 4096 ? '4K' : width * height > 2048 * 1024 ? '2K' : '1K'
    const ratio = Math.max(width, height) / Math.min(width, height)
    const aspect = ratio === 4 || ratio === 8 ? (width > height ? `${ratio}:1` : `1:${ratio}`) : variables['aspect']
    const thinkingLevel = tier === 'high' ? 'HIGH' : tier === 'turbo' ? 'MINIMAL' : 'MEDIUM'
    const cutout = task === 'remove-background'
    if (cutout && media?.length !== 1) throw new Error('Nano Banana 3 抠图需要一张原图')
    return {
      ...variables,
      imageSize,
      aspect: mask || cutout ? undefined : aspect,
      thinkingConfig: { thinkingLevel },
      background: cutout || creation?.transparent ? 'TRANSPARENT' : undefined,
      ...(cutout && {
        cutout: true,
        prompt:
          'Extract the main foreground subject onto a transparent background. Keep its original position, scale, colors and edge detail.',
      }),
    }
  },
  response: (operation, answer) => {
    if (operation === 'image') return imageResult(answer)
    const steps = (answer as { steps?: Json[] } | null)?.steps
    if (operation !== 'video' || !Array.isArray(steps)) return answer
    return { ...(answer as Record<string, Json>), steps: steps.filter((s) => (s as { type?: unknown } | null)?.type === 'model_output') }
  },
}

export function activate(context: PluginContext): void {
  const provider = context.providers.define(definition, hooks)
  const catalog = provider.catalog()
  const model = catalog.models.find((m) => m.id === banana.id)!
  model.creative = { transparent: true }
  model.takes = ['prompt', 'size']
  // Some presets have odd sides. A full 4K redraw is one request; only a hard mask reduces that budget.
  model.limits = { ...model.limits, grid: 1, pixels: { native: 1024 ** 2, max: 4096 ** 2, inpaint: editSide ** 2 } }
  context.backends.register({
    ...provider,
    catalog: () => catalog,
    check: async (request, credentials) => {
      const prepared = forGoogle(request)
      return typeof prepared === 'string' ? { ok: false, reason: prepared } : provider.check!(prepared, credentials)
    },
    generate: async (request, job) => {
      const prepared = forGoogle(request)
      if (typeof prepared === 'string') throw new Error(prepared)
      return provider.generate(prepared, job)
    },
  })
}
