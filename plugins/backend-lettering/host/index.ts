import type { Backend, Library, PluginContext } from '@picreation/plugin-api'
import { classify, ENGINES, missing, offer, type Tool, weights } from './models.ts'
import { environment, generate, prepare, probe } from './runtime.ts'

function register(context: PluginContext, tool: Tool) {
  const { id, name, model } = ENGINES[tool]
  const gpu = tool === 'retype'
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  let found = weights(context.models)
  let reason: string | undefined = '正在检查文字处理环境'
  let unfit: string | undefined
  let revision = 0
  let checking: AbortController | undefined
  let refused: string | undefined
  const refresh = () => {
    found = weights(context.models)
    changed()
  }
  async function inspect() {
    const current = ++revision
    const env = await environment(context, tool)
    if (current !== revision) return
    reason = env.problem
    unfit = env.unfit
    refused = undefined
    changed()
  }

  const base = context.models.offers(() => [offer(tool, found.files)])
  // The queue owns downloads, retries and shared OCR files. Only the cancellable preflight is ours.
  const library: Library = {
    ...base,
    state() {
      const state = base.state()
      if (unfit) state.unsupported = unfit
      const item = state.items[0]
      if (item && item.state !== 'installed') {
        if (checking) Object.assign(item, { state: 'downloading', note: '正在验证 CUDA 与字体排版' })
        else if (refused) Object.assign(item, { state: 'failed', problem: refused })
      }
      return state
    },
    onChange(listener) {
      listeners.add(listener)
      const off = base.onChange(listener)
      return () => {
        listeners.delete(listener)
        off()
      }
    },
    download(wanted) {
      if (wanted !== model || checking) return
      if (unfit) throw new Error(unfit)
      if (!gpu || found.files.pixtext) return base.download(wanted)
      refused = undefined
      const controller = (checking = new AbortController())
      changed()
      void probe(context, controller.signal)
        .then(
          () => {
            if (!controller.signal.aborted) base.download(wanted)
          },
          (error: unknown) => {
            if (!controller.signal.aborted) refused = error instanceof Error ? error.message : '请检查 PixText 改字环境'
          },
        )
        .finally(() => {
          if (checking === controller) checking = undefined
          changed()
        })
    },
    cancel(wanted) {
      if (wanted !== model) return
      if (checking) {
        checking.abort()
        checking = undefined
        changed()
      } else base.cancel(wanted)
    },
    async refresh() {
      refresh()
      await inspect()
    },
  }
  const backend: Backend = {
    id,
    library,
    catalog() {
      const need = missing(found.files, tool)
      const problem = reason ?? need
      const entry = found[tool]
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(!reason && need && { noModels: true }),
        note: gpu
          ? '用 PixText MeanFlow 改字，复检使用 PP-OCRv6。默认采用 Go Noto CJK 字形引导。'
          : '在处理器上识别图片文字并逐行校对，不需要显卡。',
        models: [
          {
            id: model,
            name,
            tiers: [],
            takes: gpu ? ['seed'] : [],
            capabilities: ['studio-image'],
            creative: { studio: { kind: tool, maxInputs: 1 } },
            ...(!gpu && { processorOnly: true }),
            ...(unfit && { unfit }),
            ...(entry && { file: entry.path, sha256: entry.sha256 }),
            ...(need && { lacking: [name], note: need }),
          },
        ],
        capabilities: ['studio-image'],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      }
    },
    onCatalog(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async check(r) {
      const result = await prepare(context, tool, r, false)
      return typeof result === 'string' ? { ok: false, reason: result } : { ok: true }
    },
    generate: (r, job) => generate(context, tool, r, job),
  }
  context.backends.register(backend)
  context.models.onChange(refresh)
  context.python.onChange(id, () => void inspect())
  void inspect()
}

export function activate(context: PluginContext): void {
  classify(context.models)
  register(context, 'ocr')
  register(context, 'retype')
}
