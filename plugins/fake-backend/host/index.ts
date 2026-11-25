/**
 * A stand-in backend for tests and for trying the app without a GPU. It offers made-up models and LoRAs, takes every
 * kind of input (it mixes its scene into a PNG picture to redraw, within the mask, and ignores the others), pretends
 * each sampling step takes PICREATION_MOCK_STEP_MS, previews the picture at a quarter, half and three quarters of the
 * steps, fails a request over 4 MP the way a real engine runs out of memory, and logs each picture it draws.
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Backend, BackendCatalog, CancelSignal, GenerateRequest, PluginContext } from '@picreation/plugin-api'
import { withInit } from './init.ts'
import { paint } from './paint.ts'
import { encodePng } from './png.ts'

/** Megapixels per picture the stand-in accepts. */
const BUDGET_MP = 4

const catalog: BackendCatalog = {
  ready: true,
  note: '用于演示的后端：根据描述与参数绘制示意图，并按重绘强度与蒙版混合输入图片，无需显卡。',
  models: [
    { id: 'moss-image-sft', name: 'MOSS-Image SFT', tiers: ['reference', 'high', 'turbo'] },
    { id: 'moss-image-base', name: 'MOSS-Image Base', tiers: ['reference', 'high'] },
  ],
  capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'references', 'control'],
  vaes: [{ id: 'clear', name: '清透' }],
  loras: [
    { id: 'film', name: '胶片' },
    { id: 'lighthouse', name: '灯塔' },
    { id: 'watercolor', name: '水彩' },
  ],
  samplers: ['euler', 'ab2', 'dpmpp_2m'],
  schedulers: ['moss', 'normal', 'karras', 'exponential'],
  controls: [{ id: 'color-depth', name: '颜色和深度', kinds: ['depth', 'color'] }],
}

const overBudget = (r: GenerateRequest) => (r.width * r.height) / 1e6 > BUDGET_MP

export function activate(context: PluginContext): void {
  const stepMs = Number(process.env['PICREATION_MOCK_STEP_MS'] ?? 60)
  const backend: Backend = {
    id: 'fake',
    catalog: () => catalog,
    onCatalog: () => () => {},
    check: async (r) =>
      overBudget(r)
        ? { ok: false, reason: `显存不足：${r.width}×${r.height} 超过 ${BUDGET_MP} MP` }
        : { ok: true, seconds: ((r.steps + 3) * stepMs) / 1000 },
    async generate(r, { signal, progress }) {
      if (r.kind !== 'image') throw new Error('演示后端只会生成图片')
      await wait(stepMs * 3, signal)
      if (overBudget(r))
        throw new Error(`显存不足：${r.width}×${r.height} 共 ${((r.width * r.height) / 1e6).toFixed(1)} MP，超过 ${BUDGET_MP} MP`)
      const seed = r.seed ?? Math.floor(Math.random() * 2 ** 31)
      const picture = await withInit(paint(r, seed), r)
      const previews = new Map([0.25, 0.5, 0.75].map((share) => [Math.max(1, Math.round(share * r.steps)), share]))
      for (let step = 1; step <= r.steps; step++) {
        await wait(stepMs, signal)
        const share = r.preview ? previews.get(step) : undefined
        if (r.preview && share !== undefined)
          await writeFile(r.preview, encodePng(coarse(picture, r.width, r.height, share), r.width, r.height))
        progress({
          fraction: step / r.steps,
          phase: '采样',
          etaSeconds: ((r.steps - step) * stepMs) / 1000,
          ...(share !== undefined ? { preview: true } : {}),
        })
      }
      const file = join(r.dir, 'picture.png')
      await writeFile(file, encodePng(picture, r.width, r.height))
      context.log(`drew "${r.prompt}" at ${r.width}×${r.height}, seed ${seed}`)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: r.width, height: r.height }], seed }
    },
  }
  context.backends.register(backend)
}

/**
 * The picture as a preview `share` of the way through: in blocks and dark early, finer and lighter later, the way a real
 * engine's previews sharpen.
 */
function coarse(rgba: Uint8Array, width: number, height: number, share: number): Uint8Array {
  const block = Math.max(1, Math.round((Math.min(width, height) * (1 - share)) / 16))
  const light = 0.4 + 0.6 * share
  const out = new Uint8Array(rgba.length)
  for (let by = 0; by < height; by += block) {
    for (let bx = 0; bx < width; bx += block) {
      const [x1, y1] = [Math.min(width, bx + block), Math.min(height, by + block)]
      const sum = [0, 0, 0]
      for (let y = by; y < y1; y++)
        for (let x = bx; x < x1; x++) for (let c = 0; c < 3; c++) sum[c] = (sum[c] ?? 0) + (rgba[(y * width + x) * 4 + c] ?? 0)
      const n = (x1 - bx) * (y1 - by)
      for (let y = by; y < y1; y++)
        for (let x = bx; x < x1; x++) {
          const i = (y * width + x) * 4
          for (let c = 0; c < 3; c++) out[i + c] = ((sum[c] ?? 0) / n) * light
          out[i + 3] = 255
        }
    }
  }
  return out
}

function wait(ms: number, signal: CancelSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason as Error)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}
