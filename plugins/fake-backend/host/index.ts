/**
 * A stand-in backend for tests and for trying the app without a GPU or an account. It offers made-up models and
 * LoRAs, takes every kind of input (it mixes its scene into a PNG picture to redraw, within the mask, and ignores the
 * others), pretends each sampling step takes PICREATION_MOCK_STEP_MS, previews the picture at a quarter, half and three
 * quarters of the steps, fails a request over 4 MP the way a real engine runs out of memory, and logs each picture it
 * draws. Its picture models also cut a subject out, select an object and edit by instruction (`tasks.ts`), and
 * interpolate, enlarge and continue its own videos and give them sound (`video.ts`).
 *
 * Its video model behaves like a provider's: a request is submitted as a job that takes 30 steps' time, polled until it
 * is done and charged for, and can be picked up from its state after a restart. The pretend provider keeps nothing, so
 * the state says when the job is ready and with which seed; the video is drawn when it is collected.
 *
 * Its workflow model has fields of its own, and its importer reads workflow files that name it (`workflow.ts`); its
 * pretend engine has a page of its own, which `edit` hands back.
 */
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CancelSignal,
  Cost,
  GenerateRequest,
  JobContext,
  JobState,
  Made,
  PluginContext,
} from '@picreation/plugin-api'
import { readSized, withInit } from './init.ts'
import { encodeMp4 } from './mp4.ts'
import { paint } from './paint.ts'
import { encodePng } from './png.ts'
import { runTask, TASKS } from './tasks.ts'
import { runVideoTask, sweep, VIDEO_TASKS } from './video.ts'
import { FLOW_MODEL, readWorkflow } from './workflow.ts'

/** Megapixels per picture the stand-in accepts. */
const BUDGET_MP = 4
/** How long a video job takes, in sampling steps' time. */
const JOB_STEPS = 30
/** How often a video job is polled, at most, in ms. */
const POLL_MS = 200
/** What a second of video costs at the pretend provider. */
const PRICE = { perSecond: 0.25, currency: 'CNY' }
const VIDEO = 'fake-video'
/** The address its pretend engine's own page would have; nothing listens there. */
const PAGE = 'http://127.0.0.1:8188/'

const catalog = (jobSeconds: number): BackendCatalog => ({
  ready: true,
  note: '用于演示的后端：根据描述与参数绘制示意图，并按重绘幅度与蒙版混合输入图片；也能生成演示视频。无需显卡和账号。',
  models: [
    { id: 'moss-image-sft', name: 'MOSS-Image SFT', tiers: ['reference', 'high', 'turbo'] },
    { id: 'moss-image-base', name: 'MOSS-Image Base', tiers: ['reference', 'high'] },
    {
      id: VIDEO,
      name: '演示视频',
      // Two tiers at one price, so a run can be made with a second priced model, as with several cloud models.
      tiers: ['high', 'turbo'],
      capabilities: ['text-to-video', 'image-to-video', 'last-frame'],
      limits: {
        sizes: [
          { width: 320, height: 180 },
          { width: 180, height: 320 },
          { width: 240, height: 240 },
        ],
        durations: [2, 4],
        fps: [8, 12],
      },
      seconds: jobSeconds,
      prices: ['high', 'turbo'].map((tier) => ({ tier, per: 'second' as const, amount: PRICE.perSecond, currency: PRICE.currency })),
    },
    FLOW_MODEL,
  ],
  capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'references', 'control', ...TASKS, ...VIDEO_TASKS],
  vaes: [{ id: 'clear', name: '清透' }],
  loras: [
    { id: 'film', name: '胶片' },
    { id: 'lighthouse', name: '灯塔' },
    { id: 'watercolor', name: '水彩' },
  ],
  samplers: ['euler', 'ab2', 'dpmpp_2m'],
  schedulers: ['moss', 'normal', 'karras', 'exponential'],
  controls: [{ id: 'color-depth', name: '颜色和深度', kinds: ['depth', 'color'] }],
  engine: { name: '演示引擎', version: '1.0.0', page: PAGE },
})

const overBudget = (r: GenerateRequest) => (r.width * r.height) / 1e6 > BUDGET_MP
const priceOf = (r: GenerateRequest): Cost => ({ amount: (r.duration ?? 0) * PRICE.perSecond, currency: PRICE.currency })

/** A video job at the pretend provider, as its state keeps it. */
type VideoJob = {
  id: string
  seed: number
  /** When it is done, in ms since the epoch. */
  ready: number
}

function videoJob(state: JobState): VideoJob {
  const s = state as Partial<VideoJob> | null
  if (typeof s?.id !== 'string' || typeof s.seed !== 'number' || typeof s.ready !== 'number') throw new Error('这个视频任务的记录不完整')
  return { id: s.id, seed: s.seed, ready: s.ready }
}

export function activate(context: PluginContext): void {
  const stepMs = Number(process.env['PICREATION_MOCK_STEP_MS'] ?? 60)
  const jobMs = stepMs * JOB_STEPS

  /** Polls the pretend provider until the job is done, then collects the video. */
  async function collect(r: GenerateRequest, job: VideoJob, { signal, progress }: JobContext): Promise<Made> {
    for (let now = Date.now(); now < job.ready; now = Date.now()) {
      progress({ phase: now < job.ready - jobMs / 2 ? '排队中' : '云端生成中' })
      await wait(Math.min(POLL_MS, job.ready - now), signal)
    }
    const fps = r.fps ?? 8
    const frames = await videoFrames(r, job.seed, Math.max(2, Math.round((r.duration ?? 2) * fps)))
    const [file, poster] = [join(r.dir, 'video.mp4'), join(r.dir, 'poster.png')]
    await writeFile(file, encodeMp4(frames, r.width, r.height, fps))
    await writeFile(poster, encodePng(frames[0] ?? new Uint8Array(r.width * r.height * 4), r.width, r.height))
    context.log(`made a ${r.duration} s video of "${r.prompt}", job ${job.id}`)
    return {
      outputs: [{ kind: 'video', file, mime: 'video/mp4', width: r.width, height: r.height, duration: frames.length / fps, fps, poster }],
      seed: job.seed,
      cost: priceOf(r),
    }
  }

  const backend: Backend = {
    id: 'fake',
    catalog: () => catalog(jobMs / 1000),
    onCatalog: () => () => {},
    check: async (r) => {
      if (r.task && [...TASKS, ...VIDEO_TASKS].includes(r.task)) return { ok: true }
      if (r.kind === 'video') return { ok: true, seconds: jobMs / 1000, cost: priceOf(r) }
      return overBudget(r)
        ? { ok: false, reason: `显存不足：${r.width}×${r.height} 超过 ${BUDGET_MP} MP` }
        : { ok: true, seconds: ((r.steps + 3) * stepMs) / 1000 }
    },
    balance: async (credentials) => {
      if (!credentials['apiKey']) throw new Error('填写 API 密钥后才能查看余额')
      return { amount: 100, currency: PRICE.currency }
    },
    resume: (r, state, job) => collect(r, videoJob(state), job),
    // As an engine with an editor of its own would save the request there first; the pretend one keeps nothing.
    edit: async () => ({ url: PAGE }),
    async generate(r, job) {
      if (r.task && TASKS.includes(r.task)) return runTask(r)
      if (r.task && VIDEO_TASKS.includes(r.task)) return runVideoTask(r)
      const seed = r.seed ?? Math.floor(Math.random() * 2 ** 31)
      if (r.kind === 'video') {
        const submitted: VideoJob = { id: randomUUID(), seed, ready: Date.now() + jobMs }
        await job.submitted(submitted)
        return collect(r, submitted, job)
      }
      if (r.kind !== 'image') throw new Error('演示引擎只会生成图片和视频')
      const { signal, progress } = job
      await wait(stepMs * 3, signal)
      if (overBudget(r))
        throw new Error(`显存不足：${r.width}×${r.height} 共 ${((r.width * r.height) / 1e6).toFixed(1)} MP，超过 ${BUDGET_MP} MP`)
      const picture = await withInit(paint(r, seed), r)
      const previews = new Map([0.25, 0.5, 0.75].map((share) => [Math.max(1, Math.round(share * r.steps)), share]))
      for (let step = 1; step <= r.steps; step++) {
        await wait(stepMs, signal)
        const share = r.preview ? previews.get(step) : undefined
        if (r.preview && share !== undefined)
          await writeFile(r.preview, encodePng(coarse(picture, r.width, r.height, share), r.width, r.height))
        progress({
          fraction: step / r.steps,
          phase: '生成中',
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
  context.importers.register('fake-workflow', { read: (file) => readWorkflow(file) })

  // A tool for agents, so the app's tests reach a plugin's agent tool through its process.
  context.agentTools.register('name_pictures', async (args, { document }) => {
    const { items, name } = args as { items: string[]; name: string }
    for (const id of items) await document.execute('node.setParams', { id, params: { name } })
    return { text: `Named ${items.length} pictures "${name}".` }
  })
}

/**
 * The frames of a video: from its first frame (the picture given, else the painted scene) to its last (the picture
 * given, else the first).
 */
async function videoFrames(r: GenerateRequest, seed: number, count: number): Promise<Uint8Array[]> {
  const first = (r.firstFrame && (await readSized(r.firstFrame, r.width, r.height))) || paint(r, seed)
  const last = (r.lastFrame && (await readSized(r.lastFrame, r.width, r.height))) || first
  return sweep(first, last, r.width, r.height, count)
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
