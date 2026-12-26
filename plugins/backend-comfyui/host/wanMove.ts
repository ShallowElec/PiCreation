/** The local, non-distilled branch of Comfy-Org/workflow_templates' video_wanmove_480p, not a graph supplied by a server. */
import type { GenerateRequest, ModelChoice, ModelEntry, StudioSpec } from '@picreation/plugin-api'
import type { Comfy } from './client.ts'
import { choicesOf, type ObjectInfo } from './editor.ts'
import { FOLDERS, RELEASE } from './managed.ts'
import type { ModelFile } from './templates.ts'
import type { Graph } from './workflows.ts'

export const MOVE = 'studio:wan-move-480p'
export const LOCAL_ONLY =
  'Wan-Move 只在本机运行：请安装托管的 ComfyUI，或在插件中明确填写受信任的本机回环地址（例如 http://127.0.0.1:8188）'
export const NEED_MOVE = `缺少 Wan-Move 原生节点：请安装或更新到 ComfyUI ${RELEASE.tag}，并检查 WanMoveTracksFromCoords 和 WanMoveTrackToVideo 是否已加载`
const NAME = 'Wan-Move 14B · 轨迹生成'
const LENGTH = 81
const FPS = 16
const SIZES = [
  { width: 832, height: 480 },
  { width: 480, height: 832 },
]
type Move = Extract<StudioSpec, { kind: 'move' }>

/** Never send studio data to a discovered port, a URL with a proxy path or login, or an address that needs DNS. */
export function moveOrigin(base: string, managed: boolean, saved: string | undefined): string | undefined {
  if (managed ? saved : !saved || saved.replace(/\/+$/, '') !== base.replace(/\/+$/, '')) return
  const url = URL.parse(base)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    return
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return url.origin
}

// Only the loaders and operators used below. In particular WanTrackToVideo (121 samples) is a different model.
const CORE: Record<string, string> = {
  LoadImage: 'nodes',
  ImageScale: 'nodes',
  UNETLoader: 'nodes',
  CLIPLoader: 'nodes',
  VAELoader: 'nodes',
  CLIPVisionLoader: 'nodes',
  CLIPVisionEncode: 'nodes',
  CLIPTextEncode: 'nodes',
  KSampler: 'nodes',
  VAEDecode: 'nodes',
  PrimitiveStringMultiline: 'comfy_extras.nodes_primitive',
  WanMoveTracksFromCoords: 'comfy_extras.nodes_wanmove',
  WanMoveTrackToVideo: 'comfy_extras.nodes_wanmove',
  ModelSamplingSD3: 'comfy_extras.nodes_model_advanced',
  CreateVideo: 'comfy_extras.nodes_video',
  SaveVideo: 'comfy_extras.nodes_video',
}

/** SHA-256 of the LFS objects in the two Apache-2.0 repositories linked from ComfyUI's Wan-Move tutorial. */
const WAN = 'https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/ddc3310a3aea914622253a6ef0f14b114ef62f3d/split_files'
const KJ = 'https://huggingface.co/Kijai/WanVideo_comfy_fp8_scaled/resolve/033a4e487f60220b3d6e469599a6aebc46e13cee/WanMove'
interface Weight extends ModelFile {
  size: number
  input: string
  sha256: string
}
function weight(directory: string, loader: string, input: string, name: string, size: number, sha256: string): Weight {
  const folder = directory === 'diffusion_models' ? KJ : `${WAN}/${directory}`
  return { directory, loader, input, name, size, sha256, url: `${folder}/${name}` }
}
const WEIGHTS = [
  weight(
    'diffusion_models',
    'UNETLoader',
    'unet_name',
    'Wan21-WanMove_fp8_scaled_e4m3fn_KJ.safetensors',
    16402832658,
    '88aa449ce87dae29f3e6c1ec1c6107ba1a2d5057e6547ac1720d75c71eac32e9',
  ),
  weight(
    'text_encoders',
    'CLIPLoader',
    'clip_name',
    'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    6735906897,
    'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68',
  ),
  weight(
    'clip_vision',
    'CLIPVisionLoader',
    'clip_name',
    'clip_vision_h.safetensors',
    1264219396,
    '64a7ef761bfccbadbaa3da77366aac4185a6c58fa5de5f589b42a65bcc21f161',
  ),
  weight(
    'vae',
    'VAELoader',
    'vae_name',
    'wan_2.1_vae.safetensors',
    253815318,
    '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b',
  ),
]

type Stats = { system?: { ram_total?: number }; devices?: { type?: string; vram_total?: number }[] }
export interface MoveSetup {
  model: ModelChoice
  names: Map<string, string>
  missing: Weight[]
  problem?: string
}

function incompatible(info: ObjectInfo): string | undefined {
  const absent = Object.keys(CORE).filter((name) => !info[name])
  if (absent.length) return `缺少原生节点：${absent.join('、')}，请更新到 ComfyUI ${RELEASE.tag}，无需安装第三方节点包`
  for (const [name, module] of Object.entries(CORE)) {
    const node = info[name]!
    if (node.api_node || node.python_module !== module) return `Wan-Move 拒绝使用非本机原生节点 ${name}，请检查 ComfyUI 节点来源`
  }
  const coords = info['WanMoveTracksFromCoords']!
  const move = info['WanMoveTrackToVideo']!
  const sampler = info['KSampler']!.input?.required
  if (
    coords.input?.optional?.['track_coords']?.[0] !== 'STRING' ||
    coords.output?.[0] !== 'TRACKS' ||
    move.input?.optional?.['tracks']?.[0] !== 'TRACKS' ||
    move.input.required?.['start_image']?.[0] !== 'IMAGE' ||
    move.input.required?.['strength']?.[0] !== 'FLOAT' ||
    move.output?.join() !== 'CONDITIONING,CONDITIONING,LATENT' ||
    !choicesOf(sampler?.['sampler_name'])?.includes('er_sde') ||
    !choicesOf(sampler?.['scheduler'])?.includes('simple') ||
    !choicesOf(info['CLIPLoader']!.input?.required?.['type'])?.includes('wan')
  )
    return `Wan-Move 的轨迹、编码器或采样节点接口不兼容，请使用 ComfyUI ${RELEASE.tag}`
  return undefined
}

// Conservative admission policy for the FP8 14B graph with model offload; torch_vram_total is reserved memory, not capacity.
function hardware(stats: Stats | null): string | undefined {
  const gpu = stats?.devices?.[0]
  if (gpu?.type !== 'cuda') return 'Wan-Move 14B 需要本机 CUDA 显卡，当前 ComfyUI 未使用 CUDA'
  const ram = stats?.system?.ram_total
  if (typeof gpu.vram_total !== 'number' || gpu.vram_total < 12e9) return 'Wan-Move 14B 需要至少 12 GB 显存，请检查 ComfyUI 的主显卡'
  if (typeof ram !== 'number' || ram < 32e9) return 'Wan-Move 14B 需要至少 32 GB 系统内存，用于在显卡和内存间调度模型'
  return undefined
}

const leaf = (path: string) => path.split(/[\\/]/).at(-1)!

/** Check the actual instance again before an upload. Only a managed instance sees the app's model library. */
export async function inspectMove(comfy: Comfy, models: ModelEntry[] | undefined, signal: AbortSignal): Promise<MoveSetup> {
  const [info, stats] = await Promise.all([
    comfy.objectInfo(signal, Object.keys(CORE)),
    comfy.json<Stats | null>('/system_stats', undefined, signal),
  ])
  const names = new Map<string, string>()
  const missing: Weight[] = []
  let unfit = incompatible(info) ?? hardware(stats)
  if (!unfit)
    for (const file of WEIGHTS) {
      const { loader, input, directory, name, sha256 } = file
      const listed = choicesOf(info[loader]?.input?.required?.[input]) ?? []
      const known = models?.filter((m) => m.format !== 'folder' && FOLDERS[m.kind]?.includes(directory))
      const same = known?.find((m) => m.sha256 === sha256)
      const aliases = same ? [same.path, ...same.copies].map(leaf) : []
      const found = listed.filter(
        (path) =>
          !/^[/\\]|:|[\r\n]/.test(path) &&
          !path.split(/[\\/]/).includes('..') &&
          /\.safetensors$/i.test(path) &&
          (leaf(path) === name || aliases.includes(leaf(path))),
      )
      const selected = found.find((path) => path === name) ?? (found.length === 1 ? found[0] : undefined)
      if (selected && known?.some((m) => m.sha256 && m.sha256 !== sha256 && [m.path, ...m.copies].some((p) => leaf(p) === leaf(selected))))
        unfit = `模型库的 ${leaf(selected)} 与 Wan-Move 要求的 SHA-256 不符，请检查同名文件`
      else if (selected) names.set(directory, selected)
      else if (found.length) unfit = `ComfyUI 中有多个同名文件 ${name}，请在 models/${directory} 根目录保留一份`
      else if (same) unfit = `模型库已有 ${name}，但 ComfyUI 未列出，请在当前任务结束后刷新引擎`
      else missing.push(file)
    }
  const note = missing.length
    ? `缺少 Wan-Move 模型文件：${missing.map((f) => `${f.directory}/${f.name}`).join('、')}。${models ? '请在「引擎与平台」中下载' : '请放入本机 ComfyUI 的 models 文件夹后刷新'}`
    : undefined
  return {
    names,
    missing,
    problem: unfit ?? note,
    model: {
      id: MOVE,
      name: NAME,
      tiers: [],
      takes: ['prompt', 'seed', 'steps'],
      capabilities: ['studio-video'],
      creative: { studio: { kind: 'move' } },
      limits: { sizes: SIZES, durations: [LENGTH / FPS], fps: [FPS], steps: { min: 1, max: 60 } },
      ...(unfit
        ? { unfit }
        : note
          ? { note, lacking: missing.map((file) => `模型文件 ${file.name}`) }
          : { note: '本机 · 480p · 81 帧 · 16 fps' }),
    },
  }
}

const unit = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1
export function moveProblem(r: GenerateRequest): string | undefined {
  const spec = r.creation?.studio
  if (r.model !== MOVE || spec?.kind !== 'move' || r.kind !== 'video' || r.task) return '请使用 Wan-Move 的「轨迹生成」工具生成视频'
  if (!r.prompt.trim()) return '请描述轨迹视频的内容'
  if (
    !Array.isArray(r.media) ||
    r.media.length !== 1 ||
    typeof r.media[0] !== 'string' ||
    !r.media[0] ||
    r.references?.length ||
    r.firstFrame ||
    r.lastFrame ||
    r.mask ||
    r.init ||
    r.control
  )
    return '轨迹生成只接受一张起始图片'
  if (!SIZES.some(({ width, height }) => width === r.width && height === r.height) || r.fps !== FPS || r.duration !== LENGTH / FPS)
    return 'Wan-Move 只支持 832×480 或 480×832、81 帧、16 fps'
  if (!Number.isInteger(spec.steps) || spec.steps < 1 || spec.steps > 60) return '轨迹生成需要 1–60 个采样步'
  if (!Array.isArray(spec.tracks) || !spec.tracks.length || spec.tracks.length > 8) return '请绘制 1–8 条轨迹'
  for (const track of spec.tracks) {
    if (
      !track ||
      typeof track.name !== 'string' ||
      !track.name.trim() ||
      track.name.length > 120 ||
      !unit(track.radius) ||
      track.radius > 0.25
    )
      return '请给轨迹命名，半径不能超过画面短边的 25%'
    const { points } = track
    if (
      !Array.isArray(points) ||
      points.length < 2 ||
      points.length > 256 ||
      points[0]?.t !== 0 ||
      points.at(-1)?.t !== 1 ||
      points.some((p, i) => !p || !unit(p.x) || !unit(p.y) || !unit(p.t) || (i > 0 && p.t <= points[i - 1]!.t))
    )
      return '每条轨迹需要 2–256 个画面内的点，时间从 0 到 1 严格递增'
  }
  return undefined
}

type Pixel = { x: number; y: number }
/** Core samples every fourth frame and maps 8×8 pixels to one latent cell. Keep screen axes (right, down). */
function trackCoords(tracks: Move['tracks'], width: number, height: number): string {
  const paths: Pixel[][] = []
  const inside = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height
  for (const { points, radius } of tracks) {
    let segment = 1
    const center = Array.from({ length: LENGTH }, (_, i) => {
      const t = i / (LENGTH - 1)
      while (points[segment]!.t < t) segment++
      const a = points[segment - 1]!,
        b = points[segment]!
      const u = (t - a.t) / (b.t - a.t)
      return { x: Math.round((a.x + (b.x - a.x) * u) * (width - 1)), y: Math.round((a.y + (b.y - a.y) * u) * (height - 1)) }
    })
    paths.push(center)
    // Translate a bounded disk of source features with the center. An invalid source cell would index the opposite edge.
    const pixels = Math.round(radius * Math.min(width, height))
    if (!pixels) continue
    const rings = Math.min(4, Math.ceil(pixels / 8))
    for (let row = -rings; row <= rings; row++)
      for (let col = -rings; col <= rings; col++) {
        if ((!row && !col) || row * row + col * col > rings * rings) continue
        const dx = Math.round((col * pixels) / rings),
          dy = Math.round((row * pixels) / rings)
        if (!inside(center[0]!.x + dx, center[0]!.y + dy)) continue
        // WanMoveTracksFromCoords defaults to all visible. Its mask is per-frame, not per-point; create_pos_embeddings
        // treats out-of-frame positions as invisible independently, including when the same point re-enters later.
        paths.push(center.map(({ x, y }) => (inside(x + dx, y + dy) ? { x: x + dx, y: y + dy } : { x: -1, y: -1 })))
      }
  }
  return JSON.stringify(paths)
}

/** Node ids shared with the official template. Only the sampler's video is saved, never a rendered track overlay. */
export function moveGraph(r: GenerateRequest, seed: number | null, image: string, names: ReadonlyMap<string, string>): Graph {
  const spec = r.creation?.studio
  if (spec?.kind !== 'move') throw new Error(NEED_MOVE)
  const { width, height } = r
  return {
    '238': { class_type: 'LoadImage', inputs: { image } },
    '228': { class_type: 'ImageScale', inputs: { image: ['238', 0], upscale_method: 'lanczos', crop: 'center', width, height } },
    '232': { class_type: 'UNETLoader', inputs: { unet_name: names.get('diffusion_models'), weight_dtype: 'default' } },
    '61': { class_type: 'ModelSamplingSD3', inputs: { model: ['232', 0], shift: 8 } },
    '193': { class_type: 'CLIPLoader', inputs: { clip_name: names.get('text_encoders'), type: 'wan', device: 'default' } },
    '10': { class_type: 'VAELoader', inputs: { vae_name: names.get('vae') } },
    '84': { class_type: 'CLIPVisionLoader', inputs: { clip_name: names.get('clip_vision') } },
    '83': { class_type: 'CLIPVisionEncode', inputs: { clip_vision: ['84', 0], image: ['228', 0], crop: 'center' } },
    '151': { class_type: 'CLIPTextEncode', inputs: { text: r.prompt, clip: ['193', 0] } },
    '34': {
      class_type: 'CLIPTextEncode',
      inputs: { text: 'blurry, frozen frame, low quality, distorted anatomy, artifacts, subtitles', clip: ['193', 0] },
    },
    '259': { class_type: 'PrimitiveStringMultiline', inputs: { value: trackCoords(spec.tracks, width, height) } },
    '258': { class_type: 'WanMoveTracksFromCoords', inputs: { track_coords: ['259', 0] } },
    '195': {
      class_type: 'WanMoveTrackToVideo',
      inputs: {
        positive: ['151', 0],
        negative: ['34', 0],
        vae: ['10', 0],
        tracks: ['258', 0],
        strength: 1,
        width,
        height,
        length: LENGTH,
        batch_size: 1,
        start_image: ['228', 0],
        clip_vision_output: ['83', 0],
      },
    },
    '144': {
      class_type: 'KSampler',
      inputs: {
        model: ['61', 0],
        positive: ['195', 0],
        negative: ['195', 1],
        latent_image: ['195', 2],
        seed,
        steps: spec.steps,
        cfg: 6,
        sampler_name: 'er_sde',
        scheduler: 'simple',
        denoise: 1,
      },
    },
    '131': { class_type: 'VAEDecode', inputs: { samples: ['144', 0], vae: ['10', 0] } },
    '234': { class_type: 'CreateVideo', inputs: { images: ['131', 0], fps: FPS } },
    '235': {
      class_type: 'SaveVideo',
      inputs: { video: ['234', 0], filename_prefix: 'video/PiCreation_WanMove', format: 'mp4', 'format.codec': 'auto' },
    },
  }
}
