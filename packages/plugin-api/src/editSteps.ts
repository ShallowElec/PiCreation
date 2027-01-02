/**
 * Edit steps: what a plugin's host code implements for each step its manifest declares under `contributes.editSteps`.
 * A step reads one picture or video (the output of the step before it) and writes one or more variants of its own into
 * a folder the app gives it; the user picks one. The app owns the row of states, the panel and the overlay tools; a
 * runner only plans and runs. Files are exchanged by path; `image` has the app decode, encode and resize pixels, so a
 * plugin's process needs no native code of its own.
 */
import type { CancelSignal, Cost, JobState, Made, Progress } from './backend'

/** Decoded pixels, RGBA, 4 bytes a pixel, row by row. */
export interface Bitmap {
  width: number
  height: number
  data: Uint8Array
}

/** A picture, which stands upright, or a video, by its absolute path. */
export interface StepMedia {
  path: string
  kind: 'image' | 'video'
  width: number
  height: number
  /** For a video: seconds, and frames per second. */
  duration?: number
  fps?: number
}

/** One step to plan or run. */
export interface StepCall {
  /** The step's settings, valid for its contribution's fields and at its current version. */
  settings: Record<string, unknown>
  input: StepMedia
  /** The picture's own description ('' for an imported one): what a redraw draws when the step says nothing. */
  description: string
  /** Absolute path of each asset-valued setting (e.g. a mask), by setting key. */
  assets: Record<string, string>
}

/** One engine call a run would make, so the app can tell whether a backend offers it and what it costs. */
export interface EngineCall {
  /**
   * 'image-to-image' or 'inpaint' for a `redraw`, which the app checks as it runs one: on `model` or else the recipe's,
   * with every tile it would draw counted. 'instruct-edit' for one in instruct mode, checked at the size its model
   * draws the region at. 'erase' for one in erase mode, which gets the whole picture.
   */
  task: string
  /** For a redraw, the size of the picture it draws again. */
  width: number
  height: number
  duration?: number
  /** Variants it makes in one call. */
  count?: number
  /** Pictures sent in `TaskRequest.media` per engine request. Set to zero for none; omit when not known. */
  inputPictures?: number
  /** A redraw through a mask; `mask`, when known, is that mask's file, which tells the region it draws. */
  masked?: boolean
  /** A redraw in `extend` mode. */
  extend?: boolean
  mask?: string
  /**
   * For a redraw through a mask the run has yet to write: the box, in this call's size, of what that mask redraws
   * (its pixels that are not black). Left out with no `mask`, all of the picture counts as the region.
   */
  region?: { x: number; y: number; width: number; height: number }
  /** A model id from a catalog; left out, the app picks one that offers `task`. */
  model?: string
}

/** What a run would do, worked out without an engine. */
export interface StepPlan {
  /** Why it cannot run as it is, in words for the user. */
  blocker?: string
  output: { width: number; height: number; duration?: number }
  calls: EngineCall[]
}

/** A redraw through the app: it picks the region, the size the engine draws at and the tiles, and blends the result back. */
export interface RedrawRequest {
  input: string
  /** A grayscale PNG the input's size: white is redrawn, black kept. Left out, the whole picture; an erase needs one. */
  mask?: string
  prompt: string
  /** How far the redrawn area may move from what is there, 0–1; an instruction edit does not use it. */
  strength: number
  /**
   * For a redraw through a mask, how far what is drawn fades into the picture past the mask's edge: 0–0.2 of the shorter
   * side of the part drawn. 0 and left out change exactly what the mask says. A model that takes no mask
   * (`ModelChoice.selection`) does not use it.
   */
  feather?: number
  /** `null` lets the engine pick one. */
  seed: number | null
  /**
   * 'redraw' (init + strength), 'instruct' (picture as reference + instruction, model with task 'instruct-edit') or
   * 'erase' (what the mask marks goes, model with task 'erase'), which makes one picture and uses no prompt, strength
   * or seed. 'extend' is a redraw of a picture made wider, `input` holding the old one within new margins: what is all
   * white in the mask is margin, and gray is how the new fades into the old.
   */
  mode?: 'redraw' | 'instruct' | 'erase' | 'extend'
  model?: string
  count?: number
}

/** One picture a redraw made, in the run's folder. */
export interface Drawn {
  file: string
  width: number
  height: number
  seed?: number
  cost?: Cost
}

/** Any other engine task, such as remove-background or video-interpolate. */
export interface TaskRequest {
  /** Input files, by absolute path. */
  media?: string[]
  prompt?: string
  /** What the task takes beyond these, as the backend's catalog describes it. */
  params?: Record<string, JobState>
  model?: string
  width?: number
  height?: number
  duration?: number
  seed?: number | null
}

/** What a run gets besides its call. */
export interface StepRunContext {
  /** Aborts when the user cancels; the runner then stops and rejects. */
  readonly signal: CancelSignal
  progress(p: Progress): void
  /** An empty folder of this run's own; outputs are written here. */
  readonly dir: string
  /** Pictures the run may read: its input, the files its settings name and those in `dir`, where alone it writes. */
  readonly image: {
    read(path: string): Promise<Bitmap>
    /** Encodes by the path's extension. */
    write(b: Bitmap, path: string): Promise<void>
    resize(b: Bitmap, w: number, h: number): Promise<Bitmap>
  }
  /** The app's redraw: region at native size, grid, tiles past the model's limit, tone match, blend through the mask. */
  redraw(r: RedrawRequest): Promise<Drawn[]>
  /** Any other engine task (remove-background, segment, video-interpolate, …) through the backends. */
  engine(task: string, r: TaskRequest): Promise<Made>
}

/** What a run made: at least one variant, each a file in the run's folder. */
export interface StepMade {
  outputs: (StepMedia & { seed?: number; cost?: Cost; poster?: string })[]
}

/** What a plugin registers for each edit step it declares. */
export interface EditStepRunner {
  /**
   * Fast, no engine: output size, blocker, and the engine calls a run would make (for cost and availability). The app
   * waits 3 s at most. `call.input.path` is '' while the step before has not run yet; the sizes are always there.
   */
  plan(call: StepCall): StepPlan | Promise<StepPlan>
  run(call: StepCall, ctx: StepRunContext): Promise<StepMade>
  /** Brings settings stored at version `from` to the contribution's current version. */
  migrate?(settings: Record<string, unknown>, from: number): Record<string, unknown>
}
