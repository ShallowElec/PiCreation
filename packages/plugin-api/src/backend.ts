/**
 * Image backends: what a plugin implements to make pictures. A backend says what it can offer now (its catalog), can
 * check a request before it runs, and makes one picture per request, reporting progress on the way. The app owns the
 * project, the queue and the files; a backend only reads the input files it is given and writes the one it is told to.
 */
import type { Library } from './library'

/** One thing a backend lets the user choose: the id it wants back, and the words the user reads. */
export interface Choice {
  id: string
  name: string
  /** A short remark, such as a file's precision or size. */
  note?: string
}

/** A model the user can pick, with the quality tiers it can run at, best first. */
export interface ModelChoice extends Choice {
  tiers: string[]
}

/** A control adapter, with the kinds of control image it understands (e.g. depth, color). */
export interface ControlChoice extends Choice {
  kinds: string[]
}

/** What a backend can offer right now. It changes as the backend starts, finds files, or loses its engine. */
export interface BackendCatalog {
  /** Whether it can make pictures now; when not, `problem` says why in words for the user, and what to do. */
  ready: boolean
  problem?: string
  /** What it is busy with that the user should know about, e.g. 正在识别模型文件 3/12. */
  busy?: string
  /** One sentence on what this backend is, for the models panel. */
  note?: string
  models: ModelChoice[]
  /** VAEs that can replace a model's own. An empty list means only the model's own. */
  vaes: Choice[]
  loras: Choice[]
  samplers: string[]
  schedulers: string[]
  /** Which kinds of input picture it takes: a picture to redraw, reference pictures, and control adapters. */
  inputs: { init: boolean; references: boolean; controls: ControlChoice[] }
}

/** One picture to make. Paths are absolute; input files are only read, `output` is the PNG to write. */
export interface GenerateRequest {
  prompt: string
  negative: string
  /** Ids from the catalog. `vae` is '' for the model's own. */
  model: string
  tier: string
  vae: string
  loras: { id: string; strength: number }[]
  sampler: string
  scheduler: string
  steps: number
  cfg: number
  shift: number
  /** `null` asks the backend to pick one; the one used comes back with the picture. */
  seed: number | null
  width: number
  height: number
  /** A picture to redraw, and how far the new one may move from it, 0–1. */
  init?: { path: string; strength: number }
  /** Inpainting, with `init`: a grayscale PNG the init's size. White is drawn again, black kept. */
  mask?: string
  references?: string[]
  /** A control image for one of the catalog's control adapters, active for the share `start`–`end` of the steps. */
  control?: { adapter: string; kind: string; path: string; strength: number; start: number; end: number }
  output: string
  /**
   * A PNG the backend may rewrite while it samples, with a coarse look at the picture so far; it says so each time with
   * `Progress.preview`. A backend that cannot preview leaves it alone.
   */
  preview?: string
}

export interface Progress {
  /** The share done, 0–1. */
  fraction: number
  /** What it is doing, in words for the user, e.g. 加载模型. */
  phase?: string
  etaSeconds?: number
  /** The request's `preview` file was just rewritten. The app reads it at once, since the next preview replaces it. */
  preview?: boolean
}

/** Whether a request would run, checked without running it. */
export interface CheckResult {
  ok: boolean
  /** Why not, in words for the user. */
  reason?: string
  /** About how long it would take. */
  seconds?: number
}

/** How a request is called off: the platform's AbortSignal, named here so plugin-api needs no DOM or Node types. */
export interface CancelSignal {
  readonly aborted: boolean
  readonly reason: unknown
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

export interface ImageBackend {
  /** Unique among backends, and declared in the plugin's manifest. */
  readonly id: string
  /** What it can download and what it was pointed at, when it manages its own engines and models. */
  readonly library?: Library
  catalog(): BackendCatalog
  /** Calls `listener` whenever the catalog changes; returns how to stop. */
  onCatalog(listener: () => void): () => void
  check?(request: GenerateRequest): Promise<CheckResult>
  /** Makes one picture at `request.output` and returns the seed used. Rejects when `signal` aborts. */
  generate(request: GenerateRequest, signal: CancelSignal, progress: (progress: Progress) => void): Promise<{ seed: number }>
}
