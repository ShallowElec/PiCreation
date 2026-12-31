/**
 * The video pipelines the diffusers server runs, by the `_class_name` of a diffusers folder's model_index.json, and
 * how a request becomes the frames and size each one takes. The facts come from the diffusers documentation of the
 * release in python/uv.lock (0.43), https://huggingface.co/docs/diffusers/v0.43.0/en/api/pipelines/<page> with the
 * page named on each row, and from the configs of the checkpoints it names.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Capability, GenerateRequest } from '@picreation/plugin-api'

type Size = { width: number; height: number }
type Config = Record<string, unknown>

/** What the server needs to know of a video folder's pipeline to make a request, and what the app may ask of it. */
export interface VideoRow {
  /** How the user reads the model's family, e.g. Wan 2.1. */
  name: string
  /** The pipeline class the server loads, the folder's own. */
  cls: string
  /** The class to load instead when a request starts from a picture, for a folder whose own only draws from text. */
  fromImage?: string
  capabilities: Capability[]
  limits: { sizes: Size[]; fps: number[]; durations: number[] }
  /**
   * The frame counts it takes, `mult` × k + `plus` between `min` and `max`: its VAE packs `mult` frames into one
   * latent frame after the first.
   */
  frames: { mult: number; plus: number; min: number; max: number }
  /** Width and height are multiples of this: the VAE's spatial factor times the transformer's patch. */
  grid: number
  /**
   * How a flow shift applies: `none` where its scheduler takes none or computes it (CogVideoX's DDIM and DPM, LTX's
   * dynamic shifting), `own` where the folder's scheduler config holds the right default, else the defaults by size.
   * A default applies only to a recipe whose shift is 0, which the recipe bar cannot set: a new recipe's is 5, and the
   * recipe's wins.
   */
  shift: 'none' | 'own' | { sd: number; hd: number }
  /** What this very folder starts from, as its configs tell it apart from the others of its family. */
  samplingDefaults?: { steps?: number; cfg?: number }
  /** What its note says of video memory, when loading in groups of layers does not make it fit a small card. */
  needs?: string
}

const sizes = (...pairs: [number, number][]): Size[] =>
  pairs.flatMap(([w, h]) => [
    { width: w, height: h },
    { width: h, height: w },
  ])
const WAN_480 = sizes([832, 480])
const WAN_720 = sizes([1280, 720])
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/**
 * wan: Wan 2.1 and 2.2 draw 4k+1 frames at 16 fps, 81 at most, on a grid of 16. Wan-AI's diffusers model cards set
 * the flow shift to 3.0 for 480p and 5.0 for 720p.
 */
const WAN: Omit<VideoRow, 'name' | 'cls' | 'capabilities'> = {
  limits: { sizes: WAN_480, fps: [16], durations: range(1, 5) },
  frames: { mult: 4, plus: 1, min: 5, max: 81 },
  grid: 16,
  shift: { sd: 3, hd: 5 },
}

/**
 * The Wan row for a WanPipeline or WanImageToVideoPipeline folder. Wan 2.2 TI2V 5B (Wan-AI/Wan2.2-TI2V-5B-Diffusers)
 * is a WanPipeline with its own VAE (z_dim 48, 16x spatial, so a grid of 32) that draws 1280×704 at 24 fps, up to 121
 * frames, and starts from a picture through WanImageToVideoPipeline. The 14B transformers (40 attention heads) and
 * Wan 2.2's two-expert A14B (`transformer_2`) also draw 720p; the 1.3B one (12 heads) was trained at 480p. An
 * image-to-video transformer with a `pos_embed_seq_len` is the FLF2V one (Wan2.1-FLF2V-14B-720P), which also ends on a
 * picture and draws 720p only.
 */
function wan(cls: string, c: FolderConfig): VideoRow {
  // model_index.json names each component as [library, class], and one a pipeline goes without as [null, null].
  const second = c.index['transformer_2']
  const name = Array.isArray(second) && second[0] ? 'Wan 2.2' : 'Wan 2.1'
  if (c.vae?.['z_dim'] === 48)
    return {
      ...WAN,
      name: 'Wan 2.2',
      cls,
      fromImage: 'WanImageToVideoPipeline',
      capabilities: ['text-to-video', 'image-to-video'],
      limits: { sizes: sizes([1280, 704]), fps: [24], durations: range(1, 5) },
      frames: { ...WAN.frames, max: 121 },
      grid: 32,
    }
  const hd = name === 'Wan 2.2' || Number(c.transformer?.['num_attention_heads']) >= 40
  const big = { ...WAN.limits, sizes: hd ? [...WAN_480, ...WAN_720] : WAN_480 }
  if (cls === 'WanPipeline') return { ...WAN, name, cls, capabilities: ['text-to-video'], limits: big }
  if (c.transformer?.['pos_embed_seq_len'])
    return { ...WAN, name, cls, capabilities: ['image-to-video', 'last-frame'], limits: { ...WAN.limits, sizes: WAN_720 } }
  return { ...WAN, name, cls, capabilities: ['image-to-video'], limits: { ...WAN.limits, sizes: [...WAN_480, ...WAN_720] } }
}

/**
 * ltx_video: LTX-Video 0.9.x draws 8k+1 frames at 24 fps on a grid of 32, best below 720×1280 and 257 frames; its
 * scheduler shifts by sequence length itself. Lightricks/LTX-Video is an LTXPipeline, which starts from a picture
 * through LTXImageToVideoPipeline; 0.9.5 and later are LTXConditionPipeline folders, which take a first and a last
 * frame.
 */
const LTX: Omit<VideoRow, 'cls' | 'capabilities'> = {
  name: 'LTX-Video',
  limits: { sizes: sizes([768, 512], [1216, 704]), fps: [24], durations: range(1, 10) },
  frames: { mult: 8, plus: 1, min: 9, max: 257 },
  grid: 32,
  shift: 'none',
}

/**
 * hunyuan_video: HunyuanVideo (hunyuanvideo-community/HunyuanVideo) draws 129 frames of 720p or 544p at 24 fps, 4k+1,
 * on a grid of 16; HunyuanVideoImageToVideoPipeline is its image-to-video model at 720p.
 */
const HUNYUAN: Omit<VideoRow, 'cls' | 'capabilities'> = {
  name: 'HunyuanVideo',
  limits: { sizes: sizes([1280, 720], [960, 544]), fps: [24], durations: range(1, 5) },
  frames: { mult: 4, plus: 1, min: 5, max: 129 },
  grid: 16,
  shift: 'own',
}

/**
 * hunyuan_video15: HunyuanVideo-1.5 draws up to 121 frames, 4k+1, at 24 fps, on a grid of 16 (16x VAE, patch 1);
 * text-to-video and image-to-video are separate folders. Each checkpoint was trained at one resolution, which only its
 * transformer's `target_size` tells: 640 in the 480p folders (hunyuanvideo-community/HunyuanVideo-1.5-Diffusers-480p_t2v),
 * 960 in the 720p ones. Its guider states its guidance, 1 in a distilled folder; one distilled for few steps
 * (`use_meanflow`) is made for 12, which no config states. A folder without `target_size` is offered both.
 * Its transformer attends with a mask over all its tokens, whose memory grows with the square of size × length and stays
 * on the GPU however the weights are placed: 848×480 at 121 frames needs about 23 GB in groups of layers
 * (python/placement.py).
 */
function hunyuan15(cls: string, c: FolderConfig): VideoRow {
  const target = c.transformer?.['target_size']
  const cfg = c.guider?.['guidance_scale']
  return {
    name: 'HunyuanVideo 1.5',
    cls,
    capabilities: [cls === 'HunyuanVideo15Pipeline' ? 'text-to-video' : 'image-to-video'],
    limits: {
      sizes: target === 640 ? sizes([848, 480]) : target === 960 ? sizes([1280, 720]) : sizes([848, 480], [1280, 720]),
      fps: [24],
      durations: range(1, 5),
    },
    frames: { mult: 4, plus: 1, min: 5, max: 121 },
    grid: 16,
    shift: 'own',
    samplingDefaults: { ...(c.transformer?.['use_meanflow'] === true ? { steps: 12 } : {}), ...(typeof cfg === 'number' ? { cfg } : {}) },
    needs: '所需显存随尺寸和时长迅速增加，分批加载也无法让小显存显卡运行',
  }
}

/**
 * cogvideox: CogVideoX 2B and 5B draw 49 frames of 720×480 at 8 fps, the size and length their transformer config
 * samples (THUDM/CogVideoX-5b); CogVideoX 1.5, whose transformer patches time too (`patch_size_t`), draws 1360×768 at
 * 16 fps, 81 frames (THUDM/CogVideoX1.5-5B). Their schedulers take no flow shift.
 */
function cogvideox(cls: string, c: FolderConfig): VideoRow {
  const capabilities: Capability[] = [cls === 'CogVideoXPipeline' ? 'text-to-video' : 'image-to-video']
  if (c.transformer?.['patch_size_t'])
    return {
      name: 'CogVideoX 1.5',
      cls,
      capabilities,
      limits: { sizes: [{ width: 1360, height: 768 }], fps: [16], durations: range(1, 5) },
      frames: { mult: 4, plus: 1, min: 5, max: 81 },
      grid: 16,
      shift: 'none',
    }
  return {
    name: 'CogVideoX',
    cls,
    capabilities,
    limits: { sizes: [{ width: 720, height: 480 }], fps: [8], durations: [6] },
    frames: { mult: 4, plus: 1, min: 49, max: 49 },
    grid: 16,
    shift: 'none',
  }
}

/** The rows by pipeline class; a class not here, such as Wan's VACE and Animate or LTX-2, is not offered. */
const TABLE: Record<string, (cls: string, c: FolderConfig) => VideoRow> = {
  WanPipeline: wan,
  WanImageToVideoPipeline: wan,
  LTXPipeline: (cls) => ({ ...LTX, cls, fromImage: 'LTXImageToVideoPipeline', capabilities: ['text-to-video', 'image-to-video'] }),
  LTXImageToVideoPipeline: (cls) => ({ ...LTX, cls, capabilities: ['image-to-video'] }),
  LTXConditionPipeline: (cls) => ({ ...LTX, cls, capabilities: ['text-to-video', 'image-to-video', 'last-frame'] }),
  HunyuanVideoPipeline: (cls) => ({ ...HUNYUAN, cls, capabilities: ['text-to-video'] }),
  HunyuanVideoImageToVideoPipeline: (cls) => ({
    ...HUNYUAN,
    cls,
    capabilities: ['image-to-video'],
    limits: { ...HUNYUAN.limits, sizes: sizes([1280, 720]) },
  }),
  HunyuanVideo15Pipeline: hunyuan15,
  HunyuanVideo15ImageToVideoPipeline: hunyuan15,
  CogVideoXPipeline: cogvideox,
  CogVideoXImageToVideoPipeline: cogvideox,
}

/** The configs of a diffusers folder that tell its pipeline apart; a sub-config is absent when the folder has none. */
export interface FolderConfig {
  index: Config
  vae?: Config
  transformer?: Config
  guider?: Config
}

/** The row of a folder, or null when its pipeline is not a video one the server runs. */
export function videoRow(c: FolderConfig): VideoRow | null {
  const cls = c.index['_class_name']
  const row = typeof cls === 'string' && Object.hasOwn(TABLE, cls) ? TABLE[cls]! : undefined
  return row ? row(cls as string, c) : null
}

/** A JSON object in `file`, or undefined when there is no such file; a file that is not one throws. */
async function json(file: string): Promise<Config | undefined> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (text === undefined) return undefined
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} 不是 JSON 对象`)
  return value as Config
}

/** The configs of the diffusers folder at `dir`, or null when it has no model_index.json. */
export async function readFolder(dir: string): Promise<FolderConfig | null> {
  const [index, vae, transformer, guider] = await Promise.all(
    ['model_index.json', join('vae', 'config.json'), join('transformer', 'config.json'), join('guider', 'guider_config.json')].map((f) =>
      json(join(dir, f)),
    ),
  )
  if (!index) return null
  return { index, ...(vae ? { vae } : {}), ...(transformer ? { transformer } : {}), ...(guider ? { guider } : {}) }
}

/** What the server is asked to make of a video request on a row's model. */
export interface VideoShape {
  /** The pipeline to load. */
  cls: string
  frames: number
  fps: number
  width: number
  height: number
  /** The scheduler's flow shift, or null to keep the folder's. */
  flowShift: number | null
}

/** The frame count nearest `wanted` that the row takes. */
export function snapFrames(wanted: number, { mult, plus, min, max }: VideoRow['frames']): number {
  const frames = mult * Math.round((wanted - plus) / mult) + plus
  return Math.min(max, Math.max(min, frames))
}

/** `side` down to the row's grid, and at least one cell of it. */
export const snapSide = (side: number, grid: number): number => Math.max(grid, Math.floor(side / grid) * grid)

/**
 * The frames, size and shift of `r` on `row`: its length at the row's frame rate (the recipe's, when the row offers
 * it) snapped to a count the model takes, so 5 s at 16 fps is 81 frames and a longer one the row's most; its size down
 * to the grid; the recipe's shift when it is above 0 and the scheduler takes one, else the row's default.
 */
export function videoShape(r: GenerateRequest, row: VideoRow): VideoShape {
  const fps = r.fps !== undefined && row.limits.fps.includes(r.fps) ? r.fps : row.limits.fps[0]!
  const width = snapSide(r.width, row.grid)
  const height = snapSide(r.height, row.grid)
  const { shift } = row
  const flowShift =
    shift === 'none' ? null : r.shift > 0 ? r.shift : shift === 'own' ? null : Math.min(width, height) > 480 ? shift.hd : shift.sd
  return {
    cls: r.firstFrame && row.fromImage ? row.fromImage : row.cls,
    frames: snapFrames(Math.round((r.duration ?? 0) * fps), row.frames),
    fps,
    width,
    height,
    flowShift,
  }
}
