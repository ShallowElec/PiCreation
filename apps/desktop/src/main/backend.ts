/**
 * Image backends and the mock one the app uses until real backends arrive as plugins. The mock paints a small seaside
 * scene whose look follows words in the description and the parameters, so every control visibly does something.
 */
import type { BackendInfo } from '../shared/api'
import type { Input, Recipe } from '../shared/image'
import { encodePng } from './png'

/** One run: a node's recipe and inputs as they were when the run was asked for. */
export interface Job {
  node: string
  recipe: Recipe
  inputs: Input[]
}

export interface Generated {
  bytes: Uint8Array
  width: number
  height: number
  seed: number
}

export interface ImageBackend {
  readonly info: BackendInfo
  /** Makes `recipe.count` pictures. Rejects when `signal` aborts. `progress` gets the share done, 0–1. */
  generate(job: Job, signal: AbortSignal, progress: (fraction: number) => void): Promise<Generated[]>
}

/** Megapixels per run the mock accepts, so a too-large request fails the way a real out-of-memory does. */
const BUDGET_MP = 4

export class MockBackend implements ImageBackend {
  readonly info: BackendInfo = {
    id: 'mock',
    name: 'Mock',
    note: '演示用的后端：按描述里的词和参数画一张示意图，不读输入图，也不用显卡。',
    models: [
      { id: 'moss-image-sft', name: 'MOSS-Image SFT', tiers: ['reference', 'high', 'turbo'] },
      { id: 'moss-image-base', name: 'MOSS-Image Base', tiers: ['reference', 'high'] },
    ],
    loras: [
      { id: 'film', name: '胶片' },
      { id: 'lighthouse', name: '灯塔' },
      { id: 'watercolor', name: '水彩' },
    ],
    samplers: ['euler', 'ab2', 'dpmpp_2m'],
    schedulers: ['normal', 'karras', 'exponential'],
    vaes: [
      { id: 'auto', name: '跟随模型' },
      { id: 'clear', name: '清透' },
    ],
  }

  readonly #stepMs: number

  /** `stepMs` is how long one sampling step pretends to take; 0 makes runs finish at once. */
  constructor(stepMs: number) {
    this.#stepMs = stepMs
  }

  async generate(job: Job, signal: AbortSignal, progress: (fraction: number) => void): Promise<Generated[]> {
    const { recipe } = job
    await wait(this.#stepMs * 3, signal)
    const mp = (recipe.width * recipe.height * recipe.count) / 1e6
    if (mp > BUDGET_MP) {
      throw new Error(`显存不足：${recipe.count} 张 ${recipe.width}×${recipe.height} 共 ${mp.toFixed(1)} MP，超过 ${BUDGET_MP} MP`)
    }
    const out: Generated[] = []
    for (let i = 0; i < recipe.count; i++) {
      for (let step = 0; step < recipe.steps; step++) {
        await wait(this.#stepMs, signal)
        progress((i * recipe.steps + step + 1) / (recipe.count * recipe.steps))
      }
      const seed = recipe.seed === null ? Math.floor(Math.random() * 2 ** 31) : recipe.seed + i
      out.push({ bytes: encodePng(paint(recipe, seed), recipe.width, recipe.height), width: recipe.width, height: recipe.height, seed })
    }
    return out
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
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

type Rgb = [number, number, number]
interface Look {
  sky: [Rgb, Rgb, Rgb]
  sea: [Rgb, Rgb]
  sun: Rgb
  /** Where the light sits: x across the width, y down the sky. */
  at: [number, number]
  fog: number
  stars: boolean
  land: Rgb
}

const looks: [RegExp, Look][] = [
  [
    /夜|星|night|star/i,
    {
      sky: [
        [7, 11, 26],
        [18, 28, 58],
        [44, 62, 102],
      ],
      sea: [
        [24, 33, 60],
        [5, 8, 15],
      ],
      sun: [210, 220, 255],
      at: [0.27, 0.22],
      fog: 0.08,
      stars: true,
      land: [4, 6, 12],
    },
  ],
  [
    /黄昏|夕阳|日落|dusk|sunset/i,
    {
      sky: [
        [22, 27, 54],
        [74, 63, 110],
        [208, 138, 118],
      ],
      sea: [
        [70, 63, 94],
        [18, 20, 40],
      ],
      sun: [255, 168, 128],
      at: [0.3, 0.85],
      fog: 0.12,
      stars: false,
      land: [12, 13, 24],
    },
  ],
  [
    /雾|阴|fog|mist|overcast/i,
    {
      sky: [
        [107, 117, 125],
        [170, 180, 182],
        [220, 223, 216],
      ],
      sea: [
        [127, 139, 140],
        [71, 82, 79],
      ],
      sun: [255, 250, 236],
      at: [0.78, 0.6],
      fog: 0.5,
      stars: false,
      land: [42, 48, 47],
    },
  ],
  [
    /冷|蓝|cold|blue/i,
    {
      sky: [
        [20, 40, 70],
        [70, 110, 150],
        [170, 200, 220],
      ],
      sea: [
        [60, 90, 120],
        [10, 25, 45],
      ],
      sun: [220, 240, 255],
      at: [0.65, 0.5],
      fog: 0.2,
      stars: false,
      land: [10, 20, 32],
    },
  ],
  [
    /晨|早|dawn|morning/i,
    {
      sky: [
        [58, 63, 88],
        [185, 163, 166],
        [240, 210, 182],
      ],
      sea: [
        [138, 140, 154],
        [44, 49, 70],
      ],
      sun: [255, 222, 186],
      at: [0.62, 0.75],
      fog: 0.35,
      stars: false,
      land: [26, 28, 40],
    },
  ],
]

function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function lookFor(prompt: string, random: () => number): Look {
  const found = looks.find(([words]) => words.test(prompt))
  if (found) return found[1]
  const h = random() * 360
  const c = (l: number, s: number, hue = h): Rgb => hsl(hue, s, l)
  return {
    sky: [c(0.12, 0.4), c(0.4, 0.35), c(0.75, 0.45, h + 30)],
    sea: [c(0.35, 0.3), c(0.08, 0.3)],
    sun: c(0.9, 0.8, h + 30),
    at: [0.3 + random() * 0.4, 0.5 + random() * 0.3],
    fog: 0.2,
    stars: false,
    land: c(0.06, 0.2),
  }
}

function hsl(h: number, s: number, l: number): Rgb {
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
  }
  return [f(0), f(8), f(4)]
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

/** Paints the mock's picture as RGBA. It runs on main's thread and holds it for a moment per picture: fine for a mock. */
function paint(recipe: Recipe, seed: number): Uint8Array {
  const { width: W, height: H } = recipe
  const random = rng(seed)
  const look = lookFor(recipe.prompt, random)
  const lora = (id: string) => recipe.loras.find((l) => l.id === id)?.strength ?? 0
  const film = lora('film')
  const watercolor = lora('watercolor')
  const tower = /灯塔|lighthouse/i.test(recipe.prompt) || lora('lighthouse') > 0
  const hz = H * (0.55 + random() * 0.1)
  const [sx, sy] = [look.at[0] * W, look.at[1] * hz]
  // A ridge of land along the right, from a few random heights smoothly joined.
  const peaks = Array.from({ length: 9 }, () => random())
  const landFrom = W * (0.45 + random() * 0.2)
  const ridge = (x: number) => {
    const t = ((x - landFrom) / (W - landFrom)) * (peaks.length - 1)
    const i = Math.min(peaks.length - 2, Math.max(0, Math.floor(t)))
    const f = (1 - Math.cos((t - i) * Math.PI)) / 2
    const p = (peaks[i] ?? 0) * (1 - f) + (peaks[i + 1] ?? 0) * f
    return hz - H * (0.025 + 0.09 * p) * Math.min(1, (x - landFrom) / (W * 0.08))
  }
  const towerX = landFrom + (W - landFrom) * 0.45
  const towerBase = ridge(towerX)
  const towerW = W * 0.012
  const towerH = H * 0.15
  // Few steps leave noise behind, as a real sampler would; the film LoRA adds grain of its own.
  const grain = 5 + 70 * Math.max(0, (20 - recipe.steps) / 20) + 18 * film
  // Skipping text-encoder layers loosens the hold on the description; the schedule and the VAE shape the tones.
  const saturation = Math.max(0.4, Math.min(1.7, recipe.cfg / 4.5)) * (1 - 0.35 * watercolor) * (1 - 0.12 * (recipe.clipSkip - 1))
  const contrast = recipe.scheduler === 'karras' ? 1.15 : recipe.scheduler === 'exponential' ? 0.88 : 1
  const lift = recipe.vae === 'clear' ? 18 : 0
  const out = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let c: Rgb
      if (y < hz) {
        const t = y / hz
        c = t < 0.6 ? mix(look.sky[0], look.sky[1], t / 0.6) : mix(look.sky[1], look.sky[2], (t - 0.6) / 0.4)
        const d = Math.hypot(x - sx, y - sy) / (W * 0.3)
        c = mix(c, look.sun, Math.exp(-d * d * 3) * 0.85)
        if (look.stars && random() < 0.0015) c = mix(c, [255, 255, 255], 0.4 + random() * 0.6)
      } else {
        const t = (y - hz) / (H - hz)
        c = mix(look.sea[0], look.sea[1], t)
        const spread = W * 0.05 * (1 + t * 3)
        const streak = Math.exp(-(((x - sx) / spread) ** 2)) * (random() < 0.5 ? 0.55 : 0.15) * (1 - t * 0.6)
        c = mix(c, look.sun, streak)
      }
      if (x > landFrom && y > ridge(x) && y < hz + H * 0.03) c = look.land
      if (tower && Math.abs(x - towerX) < towerW && y > towerBase - towerH && y < towerBase) c = look.land
      if (tower) {
        const d = Math.hypot(x - towerX, y - (towerBase - towerH)) / (H * 0.05)
        c = mix(c, [255, 236, 200], Math.exp(-d * d) * 0.9)
      }
      const fog = look.fog * Math.exp(-(((y - hz) / (H * 0.12)) ** 2))
      c = mix(c, [232, 232, 238], fog)
      const lum = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]
      const n = (random() - 0.5) * grain
      const v = 1 - 0.38 * (((x - W / 2) / W) ** 2 + ((y - H / 2) / H) ** 2) * 2
      const i = (y * W + x) * 4
      for (let k = 0; k < 3; k++) {
        const tone = (lum + ((c[k] ?? 0) - lum) * saturation - 128) * contrast + 128
        out[i + k] = Math.max(0, Math.min(255, (tone + n) * v + lift))
      }
      out[i + 3] = 255
    }
  }
  return out
}
