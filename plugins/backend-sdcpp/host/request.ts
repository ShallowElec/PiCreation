/** The app's request in the terms of sd-server's native API, and what its jobs say in the app's. */
import { basename } from 'node:path'
import type { GenerateRequest, Progress } from '@picreation/plugin-api'
import { angleWords } from './angle.ts'
import type { JobProgress } from './client.ts'
import type { Model } from './models.ts'

/** The samplers the catalog offers, by the names the app's other backends use, and sd.cpp's name for each. */
const SAMPLERS: Record<string, string> = {
  euler: 'euler',
  euler_a: 'euler_a',
  heun: 'heun',
  dpm2: 'dpm2',
  dpmpp_2s_a: 'dpm++2s_a',
  dpmpp_2m: 'dpm++2m',
  dpmpp_2m_sde: 'dpm++2m_sde',
  ipndm: 'ipndm',
  lcm: 'lcm',
  ddim: 'ddim_trailing',
  tcd: 'tcd',
  lms: 'lms',
}

/** Euler first, as it is the first the app falls back to, and what sd.cpp samples Flux, SD 3 and Wan with. */
export const SAMPLER_NAMES = Object.keys(SAMPLERS)

/** `automatic` sends none, so sd.cpp uses the schedule each model was made with; the rest are sd.cpp's own names. */
export const SCHEDULER_NAMES = ['automatic', 'discrete', 'karras', 'exponential', 'ays', 'gits', 'sgm_uniform', 'simple', 'beta']

/**
 * Wan's frame count for `duration` seconds at `fps`: its VAE packs 4 frames into each latent one after the first, so a
 * count is 4k + 1, rounded up as sd.cpp rounds it, so the video is no shorter than asked.
 */
export function frames(duration: number, fps: number): number {
  return 4 * Math.max(0, Math.ceil((Math.round(duration * fps) - 1) / 4)) + 1
}

/** Wan's own length, 81 frames at 16 a second, for a request that gives none. */
const WAN_SECONDS = 5
const WAN_FPS = 16

/** What a request sends beside what `GenerateRequest` holds: its seed, its input pictures in base64, and its output. */
export interface Extras {
  seed: number
  init?: string
  mask?: string
  references?: string[]
  /** Whether to ask for a preview of the latents at each step, by sd.cpp's projection, which needs no VAE. */
  preview: boolean
  /** For a video: the container sd-server encodes it in. */
  format?: 'webm' | 'avi'
}

export interface Submission {
  route: 'img_gen' | 'vid_gen'
  body: Record<string, unknown>
  width: number
  height: number
}

/**
 * The size nearest `width` × `height` that `model` draws, in multiples of its grid, or the one under it where the nearest
 * has more pixels than it draws at once.
 */
function sizeOn({ grid, pixels = Infinity }: Model, width: number, height: number): { width: number; height: number } {
  const on = (round: (n: number) => number) => ({
    width: Math.max(grid, round(width / grid) * grid),
    height: Math.max(grid, round(height / grid) * grid),
  })
  const nearest = on(Math.round)
  return nearest.width * nearest.height > pixels ? on(Math.floor) : nearest
}

/** How `r` samples on `model`: as the recipe says, or, for a model distilled to a few steps, with those and no CFG. */
function sampling(r: GenerateRequest, model: Model): object {
  if (model.steps !== undefined) {
    const shift = model.shift ? { flow_shift: model.shift } : {}
    return { sample_method: 'euler', sample_steps: model.steps, ...shift, guidance: { txt_cfg: 1 } }
  }
  const sampler = SAMPLERS[r.sampler]
  if (!sampler) throw new Error(`stable-diffusion.cpp 没有采样器「${r.sampler}」`)
  if (!SCHEDULER_NAMES.includes(r.scheduler)) throw new Error(`stable-diffusion.cpp 没有调度器「${r.scheduler}」`)
  return {
    sample_method: sampler,
    ...(r.scheduler === 'automatic' ? {} : { scheduler: r.scheduler }),
    sample_steps: r.steps,
    // 0 leaves the model's own shift, as Wan's 3 at 480p.
    ...(r.shift > 0 ? { flow_shift: r.shift } : {}),
    guidance: model.distilled ? { txt_cfg: 1, distilled_guidance: r.cfg } : { txt_cfg: r.cfg },
  }
}

/**
 * The job for `r` on `model`. The seed is always sent, so the one used is known; sd-server's default RNG is `cuda`
 * (A1111's Philox, which sd.cpp computes on the CPU), so a seed gives the same noise on every build and as A1111 does,
 * not as ComfyUI does. Throws for a sampler or scheduler sd.cpp does not have.
 *
 * Another angle is asked for in its LoRA's words, and drawn at the size the model draws best at, as a task comes with
 * the size of the picture it is on, such as a photo's 12 megapixels.
 */
export function submission(r: GenerateRequest, model: Model, extras: Extras): Submission {
  const angle = r.task === 'camera-angle'
  const scale = angle && model.pixels ? Math.sqrt(model.pixels / (r.width * r.height)) : 1
  const { width, height } = sizeOn(model, r.width * scale, r.height * scale)
  const loras = (model.loras ?? []).filter((l) => !l.task || l.task === r.task)
  const body: Record<string, unknown> = {
    prompt: angle ? angleWords(r.params) : r.prompt,
    // Without CFG it is never read, and a recipe keeps the one it had for another model.
    negative_prompt: model.steps === undefined ? r.negative : '',
    width,
    height,
    seed: extras.seed,
    sample_params: sampling(r, model),
    preview: extras.preview ? 'proj' : 'none',
  }
  if (model.kind === 'video') {
    const fps = r.fps ?? WAN_FPS
    return {
      route: 'vid_gen',
      body: { ...body, video_frames: frames(r.duration ?? WAN_SECONDS, fps), fps, output_format: extras.format ?? 'webm' },
      width,
      height,
    }
  }
  return {
    route: 'img_gen',
    body: {
      ...body,
      batch_count: 1,
      ...(r.init && extras.init ? { init_image: extras.init, strength: r.init.strength } : {}),
      ...(extras.init && extras.mask ? { mask_image: extras.mask } : {}),
      ...(extras.references?.length ? { ref_images: extras.references } : {}),
      // By their paths in the folder the server was started with.
      ...(loras.length ? { lora: loras.map((l) => ({ path: basename(l.file), multiplier: l.strength })) } : {}),
      output_format: 'png',
      // The app writes its own recipe into what it keeps; sd.cpp's text would be a second, differently worded one.
      embed_image_metadata: false,
    },
    width,
    height,
  }
}

/** Sampling is nearly all of a run; the VAE's decode and the encoding come after it. */
const SAMPLING = 0.9

const PHASES: Record<string, [phase: string, fraction?: number]> = {
  queued: ['排队中'],
  waiting: ['排队中'],
  preparing: ['加载模型'],
  conditioning: ['处理提示词'],
  vae_decode: ['解码', SAMPLING],
  encoding: ['编码', 0.95],
}

/**
 * A job's progress in the app's terms. sd.cpp counts the steps of the pass it samples, so a run of one pass, as every
 * request here is, reads as the share of its steps.
 */
export function progressOf(p: JobProgress | undefined): Progress {
  if (p?.stage === 'sampling' && p.total) return { phase: '生成中', fraction: (SAMPLING * (p.completed ?? 0)) / p.total }
  const [phase, fraction] = PHASES[p?.stage ?? 'queued'] ?? ['生成中']
  return { phase, ...(fraction === undefined ? {} : { fraction }) }
}
