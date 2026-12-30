/** The two local, single-view INT8 branches of the native ComfyUI 3D workflow. No server-supplied graph or node packs. */
import type { GenerateRequest, ModelChoice, ModelEntry } from '@picreation/plugin-api'
import type { Comfy } from './client.ts'
import { choicesOf, isRecord, type NodeInfo, type ObjectInfo } from './editor.ts'
import { FOLDERS } from './managed.ts'
import type { ModelFile } from './templates.ts'
import { isLink, type Graph } from './workflows.ts'

export const MESH_MODELS = ['studio:trellis2', 'studio:pixal3d'] as const
export type MeshModel = (typeof MESH_MODELS)[number]
const [TRELLIS, PIXAL] = MESH_MODELS
export const isMeshModel = (id: string): id is MeshModel => id === TRELLIS || id === PIXAL

interface MeshWeight extends ModelFile {
  size: number
  sha256: string
  input: string
}
export interface MeshSetup {
  model: ModelChoice & { id: MeshModel }
  /** Canonical file name to the actual loader choice. The two VAEs share a directory. */
  names: Map<string, string>
  files: readonly MeshWeight[]
  missing: MeshWeight[]
  problem?: string
}

const TRELLIS_REPO = 'TRELLIS.2/resolve/430a9d09b2416687018c8fe8edced2ad4858a439'
const PIXAL_REPO = 'Pixal3D/resolve/18e1dedea2294d98e81a74897e6e760fb268ac07'
function weight(repo: string, directory: string, loader: string, input: string, name: string, size: number, sha256: string): MeshWeight {
  const url = `https://huggingface.co/Comfy-Org/${repo}/${directory}/${name}`
  return { directory, loader, input, name, size, sha256, url }
}
const diffusion = {
  [TRELLIS]: weight(
    TRELLIS_REPO,
    'diffusion_models',
    'UNETLoader',
    'unet_name',
    'trellis_2_int8_convrot.safetensors',
    5_253_048_192,
    'd01952ad137213f6a868f86b6b877026276f84af5eec23069217475a0bad3a31',
  ),
  [PIXAL]: weight(
    PIXAL_REPO,
    'diffusion_models',
    'UNETLoader',
    'unet_name',
    'pixal3d_int8_convrot.safetensors',
    5_584_555_824,
    '4621eac3b715484f79303c7152af641fe0b2b14f4d0e3d394fd6922d00f955ec',
  ),
}
const vision = weight(
  PIXAL_REPO,
  'clip_vision',
  'CLIPVisionLoader',
  'clip_name',
  'dino_v3_L_naf_fp32.safetensors',
  1_215_214_176,
  '4ad2ec4e0879a5b5b04cd97325cc37da954a7b6edca5170b86510f17f2b2290f',
)
const shape = weight(
  TRELLIS_REPO,
  'vae',
  'VAELoader',
  'vae_name',
  'trellis_2_shape_vae_bf16.safetensors',
  1_095_844_024,
  'de0cb4949a76c59ee5c091a995a69bcc8c51d5aeda939f0c641a50d2a72341f4',
)
const surface = weight(
  TRELLIS_REPO,
  'vae',
  'VAELoader',
  'vae_name',
  'trellis_2_texture_vae_bf16.safetensors',
  948_461_364,
  '714e5ebf094a610e12a8e3b5175c18a62f37f6ea4218acb6073644456b73ab0e',
)
const cutout = weight(
  'BiRefNet/resolve/884af709e9b795d89dafbf97f29c8d6a2386f5c6',
  'background_removal',
  'LoadBackgroundRemovalModel',
  'bg_removal_name',
  'birefnet.safetensors',
  444_473_596,
  '9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154',
)
const depth = weight(
  'MoGe/resolve/1484985258ba7ef45c314144fcf0e90924ffbf44',
  'geometry_estimation',
  'LoadMoGeModel',
  'model_name',
  'moge_2_vitl_normal_fp16.safetensors',
  661_859_924,
  'cb1a692d03235671e959e81360d7b4d9f44aefadb1f852d6ca6aa17799d5e31f',
)
const common = [vision, shape, surface, cutout]
const files = { [TRELLIS]: [diffusion[TRELLIS], ...common], [PIXAL]: [diffusion[PIXAL], ...common, depth] }

const licence = {
  name: 'MIT + DINOv3 License',
  commercial: true,
  url: 'https://github.com/facebookresearch/dinov3/blob/main/LICENSE.md',
  terms:
    '在本机运行，安装时从 https://huggingface.co/Comfy-Org 下载所选权重。TRELLIS.2、Pixal3D、BiRefNet 和 Pixal3D 使用的 MoGe 适用 MIT 许可，再分发须保留版权及许可声明。' +
    '两种建模方式都使用 Meta DINOv3，另须遵守 DINOv3 许可、隐私和贸易管制要求，不得逆向或用于军事、核、间谍、武器等受禁用途。分发 DINOv3 或其衍生物须附原协议，发表研究结果须注明使用 DINOv3。请确认有权使用输入图片并遵守上述许可。',
}

const WRONG_TOOL = '请用 TRELLIS.2 或 Pixal3D 的「图片建模」工具生成模型'
export function meshProblem(r: GenerateRequest): string | undefined {
  const spec = r.creation?.studio
  if (!isMeshModel(r.model) || r.kind !== 'image' || r.task || spec?.kind !== 'model3d') return WRONG_TOOL
  if (
    !Array.isArray(r.media) ||
    r.media.length !== 1 ||
    typeof r.media[0] !== 'string' ||
    !r.media[0] ||
    r.meshes?.length ||
    r.references?.length ||
    r.firstFrame ||
    r.lastFrame ||
    r.mask ||
    r.init ||
    r.control
  )
    return '图片建模只接受一张静态图片'
  if (r.width !== 768 || r.height !== 768) return '建模预览图尺寸应为 768 × 768'
  if (spec.resolution !== 1024 || spec.background !== 'remove' || ![1024, 2048].includes(spec.texture))
    return 'TRELLIS.2 与 Pixal3D 使用 1024 网格、自动去背景和 1024 或 2048 贴图'
  if (!Number.isFinite(spec.fill) || spec.fill < 0.5 || spec.fill > 1) return '建模主体占比应在 50% 到 100% 之间'
  if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '建模种子应为 0 到 4294967295 之间的整数'
  return undefined
}

export function meshGraph(r: GenerateRequest, seed: number | null, image: string, names: Map<string, string>): Graph {
  const spec = r.creation?.studio
  if (!isMeshModel(r.model) || spec?.kind !== 'model3d') throw new Error(WRONG_TOOL)
  return graphFor(r.model, seed, image, names, spec.fill, spec.texture)
}

function graphFor(id: MeshModel, seed: number | null, image: string, names: Map<string, string>, fill: number, texture: number): Graph {
  const pixal = id === PIXAL
  const model = pixal ? '319' : '40'
  const condition = pixal ? '298' : '299'
  const load = (file: MeshWeight, extra?: Record<string, string>) => ({
    class_type: file.loader,
    inputs: { [file.input]: names.get(file.name), ...extra },
  })
  const pair = (stage: string) => ({ positive: [stage, 0], negative: [stage, 1] })
  // Preserve the template's 56/42/42/43 offsets, wrapping within the recipe's unsigned seed range.
  const sample = (from: string, stage: string, offset: number, steps: number, cfg: number, scheduler = 'normal') => ({
    class_type: 'KSampler',
    inputs: {
      model: [from, 0],
      ...pair(stage),
      latent_image: stage === condition ? ['87', 0] : [stage, 2],
      seed: seed === null ? null : (seed - offset) >>> 0,
      steps,
      cfg,
      sampler_name: 'euler',
      scheduler,
      denoise: 1,
    },
  })
  const graph: Graph = {
    [model]: load(diffusion[id], { weight_dtype: 'default' }),
    '279': { class_type: 'CFGOverride', inputs: { model: [model, 0], cfg: 1, start_percent: 0.769, end_percent: 1 } },
    '126': { class_type: 'RescaleCFG', inputs: { model: ['279', 0], multiplier: 0.5 } },
    '15': load(vision),
    '122': { class_type: 'LoadImage', inputs: { image } },
    '193': load(cutout),
    // BiRefNet specifies its trained size. The pinned release doesn't take the optional size override.
    '192': { class_type: 'RemoveBackground', inputs: { bg_removal_model: ['193', 0], image: ['122', 0] } },
    '312': {
      class_type: 'ImageCropToMask',
      inputs: {
        images: ['122', 0],
        masks: ['192', 0],
        width: 1024,
        height: 1024,
        pad_factor: 1 / fill,
        grow_mask: 0,
        background: '#000000',
      },
    },
    [condition]: {
      class_type: pixal ? 'Pixal3DConditioning' : 'Trellis2Conditioning',
      inputs: { clip_vision_model: ['15', 0], image: ['312', 0], ...(pixal ? { camera_angle_x: ['242', 0] } : {}) },
    },
    '199': { class_type: 'CFGOverride', inputs: { model: [model, 0], cfg: 1, start_percent: 0.667, end_percent: 1 } },
    '125': { class_type: 'RescaleCFG', inputs: { model: ['199', 0], multiplier: 0.7 } },
    '108': { class_type: 'ModelSamplingSD3', inputs: { model: ['125', 0], shift: 5 } },
    '87': { class_type: 'EmptyTrellis2LatentStructure', inputs: { batch_size: 1 } },
    '3': sample('108', condition, 0, 12, 7.5),
    '117': load(shape),
    '119': { class_type: 'VaeDecodeStructureTrellis2', inputs: { samples: ['3', 0], vae: ['117', 0], resolution: '32' } },
    '91': { class_type: 'Trellis2ShapeStage', inputs: { ...pair(condition), voxel: ['119', 0] } },
    '18': sample('126', '91', 14, 20, 7.5),
    '94': {
      class_type: 'Trellis2UpsampleStage',
      inputs: { ...pair('91'), shape_latent: ['18', 0], vae: ['117', 0], target_resolution: 1024 },
    },
    '23': sample('126', '94', 14, 12, 7.5, 'simple'),
    '92': { class_type: 'VaeDecodeShapeTrellis', inputs: { samples: ['23', 0], vae: ['117', 0] } },
    '241': {
      class_type: 'RemeshMesh',
      inputs: {
        mesh: ['92', 0],
        resolution: 512,
        sign_mode: 'solid',
        'sign_mode.fill': 20,
        'sign_mode.qef': false,
        band: 1,
        project_back: 0,
        fix_poles: false,
        smooth_iters: 20,
        drop_small_components: 0.01,
        precluster_max_verts: 20_000_000,
      },
    },
    '186': { class_type: 'DecimateMesh', inputs: { mesh: ['241', 0], target_face_count: 180_000, placement_mode: 'midpoint' } },
    '238': { class_type: 'MeshSmoothNormals', inputs: { mesh: ['186', 0], crease_angle: 180 } },
    '196': {
      class_type: 'UnwrapMesh',
      inputs: { mesh: ['238', 0], segmenter: 'pec', resolution: texture, padding: 1, weld_distance: 0.0002 },
    },
    '98': { class_type: 'Trellis2TextureStage', inputs: { ...pair('94'), shape_latent: ['23', 0] } },
    '12': sample(model, '98', 13, 12, 1),
    '118': load(surface),
    '93': { class_type: 'VaeDecodeTextureTrellis', inputs: { samples: ['12', 0], vae: ['118', 0], shape_subdivides: ['92', 1] } },
    '147': {
      class_type: 'BakeTextureFromVoxel',
      inputs: { mesh: ['196', 0], voxel_colors: ['93', 0], reference_mesh: ['92', 0], texture_size: texture },
    },
    '233': {
      class_type: 'BakeAmbientOcclusion',
      inputs: {
        low_poly: ['196', 0],
        high_poly: ['241', 0],
        resolution: texture / 2,
        samples: 64,
        max_distance: 0.71,
        strength: 1,
        bias: 0.01,
      },
    },
    '224': {
      class_type: 'BakeNormalMapFromMesh',
      inputs: { low_poly: ['196', 0], high_poly: ['241', 0], resolution: texture, cage_distance: 0.05, ignore_backfaces: true },
    },
    '210': {
      class_type: 'ApplyTextureToMesh',
      inputs: {
        mesh: ['196', 0],
        base_color: ['147', 0],
        metallic: ['147', 1],
        roughness: ['147', 2],
        occlusion: ['233', 0],
        normal_map: ['224', 0],
      },
    },
    '260': { class_type: 'MeshSmoothNormals', inputs: { mesh: ['210', 0], crease_angle: 180 } },
    '285': { class_type: 'MeshToFile3D', inputs: { mesh: ['260', 0] } },
    '322': {
      class_type: 'Save3DAdvanced',
      inputs: { filename_prefix: 'PiCreation/mesh', viewport_state: '', width: 1024, height: 1024, model_3d: ['285', 0] },
    },
    '323': { class_type: 'RenderMesh', inputs: { mesh: ['260', 0], mode: 'auto', width: 768, height: 768, background: '#808080' } },
    '324': { class_type: 'PreviewImage', inputs: { images: ['323', 0] } },
  }
  if (pixal) {
    graph['55'] = load(depth)
    graph['56'] = {
      class_type: 'MoGeInference',
      inputs: {
        moge_model: ['55', 0],
        image: ['312', 0],
        resolution_level: 9,
        fov_x_degrees: 0,
        batch_size: 4,
        force_projection: true,
        apply_mask: true,
        refine_steps: 3,
      },
    }
    graph['242'] = { class_type: 'MoGeGeometryToFOV', inputs: { moge_geometry: ['56', 0], axis: 'horizontal', unit: 'degrees' } }
  }
  return graph
}

const STAGES = 'comfy_extras.nodes_trellis2'
const MESH = 'comfy_extras.nodes_mesh_postprocess'
const CORE: Record<string, string> = {
  LoadImage: 'nodes',
  PreviewImage: 'nodes',
  UNETLoader: 'nodes',
  CLIPVisionLoader: 'nodes',
  VAELoader: 'nodes',
  KSampler: 'nodes',
  LoadBackgroundRemovalModel: 'comfy_extras.nodes_bg_removal',
  RemoveBackground: 'comfy_extras.nodes_bg_removal',
  ImageCropToMask: 'comfy_extras.nodes_images',
  LoadMoGeModel: 'comfy_extras.nodes_moge',
  MoGeInference: 'comfy_extras.nodes_moge',
  MoGeGeometryToFOV: 'comfy_extras.nodes_moge',
  CFGOverride: 'comfy_extras.nodes_custom_sampler',
  RescaleCFG: 'comfy_extras.nodes_model_advanced',
  ModelSamplingSD3: 'comfy_extras.nodes_model_advanced',
  Trellis2Conditioning: STAGES,
  Pixal3DConditioning: STAGES,
  EmptyTrellis2LatentStructure: STAGES,
  VaeDecodeStructureTrellis2: STAGES,
  Trellis2ShapeStage: STAGES,
  Trellis2UpsampleStage: STAGES,
  Trellis2TextureStage: STAGES,
  VaeDecodeShapeTrellis: STAGES,
  VaeDecodeTextureTrellis: STAGES,
  RemeshMesh: MESH,
  DecimateMesh: MESH,
  MeshSmoothNormals: MESH,
  UnwrapMesh: MESH,
  BakeTextureFromVoxel: MESH,
  BakeNormalMapFromMesh: MESH,
  BakeAmbientOcclusion: MESH,
  ApplyTextureToMesh: MESH,
  RenderMesh: MESH,
  MeshToFile3D: 'comfy_extras.nodes_save_3d',
  Save3DAdvanced: 'comfy_extras.nodes_save_3d',
}

function accepts(port: unknown[], key: string, value: unknown): boolean {
  const [type, settings] = port
  const config = isRecord(settings) ? settings : {}
  if (key === 'sign_mode' || key === 'placement_mode') {
    const options = config['options']
    if (type !== 'COMFY_DYNAMICCOMBO_V3' || !Array.isArray(options)) return false
    const choice = options.find((o) => isRecord(o) && o['key'] === value) as { inputs?: NodeInfo['input'] } | undefined
    const args = choice?.inputs?.required
    return !!choice && (key !== 'sign_mode' || (args?.['fill']?.[0] === 'FLOAT' && args?.['qef']?.[0] === 'BOOLEAN'))
  }
  if (typeof value === 'number') {
    const { min, max } = config
    return (
      (type === 'FLOAT' || (type === 'INT' && Number.isInteger(value))) &&
      !(typeof min === 'number' && value < min) &&
      !(typeof max === 'number' && value > max)
    )
  }
  if (typeof value === 'boolean') return type === 'BOOLEAN'
  if (key === 'background') return type === 'COLOR'
  if (key === 'viewport_state') return type === 'LOAD_3D'
  if (key === 'filename_prefix') return type === 'STRING'
  // Uploaded images and installed weights are resolved separately, not fixed template choices.
  if (key === 'image' || value === undefined) return Array.isArray(type) || (type === 'COMBO' && Array.isArray(config['options']))
  return choicesOf(port)?.includes(String(value)) ?? false
}

const UPDATE = '请在「引擎与平台」切换到兼容的预览版，或连接本机 ComfyUI v0.49.3'

/** Check the same ports and links we send, including optional PBR inputs and the selected dynamic remesher. */
function incompatible(info: ObjectInfo, id: MeshModel): string | undefined {
  const graph = graphFor(id, 56, '', new Map(), 0.5, 2048)
  const nodes = Object.values(graph)
  for (const { class_type: name } of nodes) {
    const node = info[name]
    if (!node) return `缺少原生节点 ${name}，${UPDATE}，无需安装第三方节点包`
    if (node.api_node || !CORE[name] || node.python_module !== CORE[name])
      return `图片建模拒绝使用非本机原生节点 ${name}，请检查 ComfyUI 节点来源`
  }
  for (const { class_type: name, inputs } of nodes) {
    const node = info[name]!
    const required = node.input?.required
    const why = `图片建模节点 ${name} 接口不兼容，${UPDATE}`
    if (!required || Object.keys(required).some((key) => !Object.hasOwn(inputs, key))) return why
    if ((name === 'Save3DAdvanced' || name === 'PreviewImage') && !node.output_node) return why
    if (name === 'MeshToFile3D' && node.output?.[0] !== 'FILE_3D_GLB') return why
    for (const [key, value] of Object.entries(inputs)) {
      if (key.startsWith('sign_mode.')) continue
      const port = required[key] ?? node.input?.optional?.[key]
      if (!Array.isArray(port)) return why
      if (isLink(value)) {
        const from = graph[value[0]]!.class_type
        const output = info[from]!.output?.[value[1]]
        if (typeof output !== 'string' || typeof port[0] !== 'string' || !port[0].split(',').includes(output))
          return `图片建模节点 ${from} 与 ${name} 接口不兼容，${UPDATE}`
      } else if (!accepts(port, key, value)) return why
    }
  }
  return undefined
}

type Stats = {
  system?: { ram_total?: number; ram_free?: number; pytorch_version?: string }
  devices?: { type?: string; vram_total?: number; vram_free?: number }[]
}

const GiB = 2 ** 30

// Admission floors, not peak estimates. Pixal3D additionally runs MoGe and retains projected image features.
function pressure(stats: Stats | null, id: MeshModel): string | undefined {
  const ram = stats?.system?.ram_free
  const minimum = id === PIXAL ? 6 : 4
  if (typeof ram === 'number' && ram < minimum * GiB)
    return `系统内存不足：建模前至少要有 ${minimum} GiB 可用内存。请关闭占用内存的程序后重试`
  // vram_free already includes reusable torch allocator blocks.
  const vram = stats?.devices?.[0]?.vram_free
  if (typeof vram === 'number' && vram < 4 * GiB) return '显存不足：建模前至少要有 4 GiB 可用显存。请关闭占用显卡的程序后重试'
}

function hardware(stats: Stats | null): string | undefined {
  const gpu = stats?.devices?.[0]
  if (gpu?.type !== 'cuda' || stats?.system?.pytorch_version?.includes('+rocm'))
    return '图片建模需要本机 CUDA 显卡，当前 ComfyUI 未使用 CUDA'
  if (typeof gpu.vram_total !== 'number' || gpu.vram_total < 12e9) return '图片建模需要至少 12 GB 显存，请检查 ComfyUI 的主显卡'
  const ram = stats?.system?.ram_total
  if (typeof ram !== 'number' || ram < 12e9) return '图片建模需要至少 12 GB 系统内存'
  return undefined
}

const leaf = (path: string) => path.split(/[\\/]/).at(-1)!

// The managed model folder is also visible to CheckpointLoaderSimple. These denoisers have no text encoder.
export function meshCheckpoints(models?: ModelEntry[]): ReadonlySet<string> {
  const names = new Set([diffusion[TRELLIS].name, diffusion[PIXAL].name])
  if (models)
    for (const m of models) {
      if (m.sha256 !== diffusion[TRELLIS].sha256 && m.sha256 !== diffusion[PIXAL].sha256) continue
      names.add(leaf(m.path))
      for (const copy of m.copies) names.add(leaf(copy))
    }
  return names
}

function locate(file: MeshWeight, info: ObjectInfo, models?: ModelEntry[]): { selected?: string; problem?: string } {
  const { directory, name, loader, input, sha256, size } = file
  const listed = choicesOf(info[loader]?.input?.required?.[input]) ?? []
  const known = models?.filter((m) => m.format !== 'folder' && FOLDERS[m.kind]?.includes(directory))
  const same = known?.find((m) => m.sha256 === sha256)
  const names = same ? [name, ...[same.path, ...same.copies].map(leaf)] : [name]
  const conflict = known?.find(
    (m) => (m.sha256 !== sha256 || m.size !== size) && [m.path, ...m.copies].some((p) => names.includes(leaf(p))),
  )
  if (conflict)
    return {
      problem: conflict.sha256
        ? `模型库的 ${name} 与图片建模要求的大小或 SHA-256 不符，请检查同名文件`
        : `模型库尚未校验 ${name} 的 SHA-256，请在校验完成后刷新引擎`,
    }
  const found = listed.filter(
    (path) =>
      !/^[/\\]|:|[\r\n]/.test(path) &&
      !path.includes('\0') &&
      /\.safetensors$/i.test(path) &&
      names.includes(leaf(path)) &&
      !path.split(/[\\/]/).includes('..'),
  )
  const selected = found.find((path) => path === name) ?? (found.length === 1 ? found[0] : undefined)
  if (selected) return { selected }
  if (found.length) return { problem: `ComfyUI 中有多个同名文件 ${name}，请在 models/${directory} 根目录保留一份` }
  if (same) return { problem: `模型库已有 ${name}，但 ComfyUI 未列出，请在当前任务结束后刷新引擎` }
  return {}
}

/** Only a catalog probe may share /object_info. Check transient pressure only after obtaining the GPU lease. */
export async function inspectMeshes(
  comfy: Comfy,
  models: ModelEntry[] | undefined,
  signal: AbortSignal,
  probe?: ObjectInfo | 'run',
): Promise<MeshSetup[]> {
  const [info, stats] = await Promise.all([
    !probe || probe === 'run' ? comfy.objectInfo(signal, Object.keys(CORE)) : probe,
    comfy.json<Stats | null>('/system_stats', undefined, signal),
  ])
  return MESH_MODELS.map((id): MeshSetup => {
    const pixal = id === PIXAL
    const names = new Map<string, string>()
    const missing: MeshWeight[] = []
    let unfit = incompatible(info, id) ?? hardware(stats)
    for (const file of files[id]) {
      if (unfit) break
      const { selected, problem } = locate(file, info, models)
      if (problem) unfit = problem
      else if (selected) names.set(file.name, selected)
      else missing.push(file)
    }
    const note = missing.length
      ? models
        ? `还缺 ${missing.length} 个建模文件，可在「图片建模」或「获取模型」中下载`
        : `缺少建模文件：${missing.map((f) => `${f.directory}/${f.name}`).join('、')}。请放入本机 ComfyUI 的 models 文件夹后刷新`
      : undefined
    return {
      names,
      files: files[id],
      missing: unfit ? [] : missing,
      problem: unfit ?? note ?? (probe === 'run' ? pressure(stats, id) : undefined),
      model: {
        id,
        name: pixal ? 'Pixal3D · 忠实还原' : 'TRELLIS.2 · 高质量建模',
        tiers: [],
        takes: ['seed'],
        capabilities: ['studio-image'],
        creative: { studio: { kind: 'model3d', reconstruction: pixal ? 'pixal3d' : 'trellis2', maxInputs: 1 } },
        limits: { sizes: [{ width: 768, height: 768 }] },
        licence,
        ...(unfit
          ? { unfit }
          : note
            ? { note, lacking: missing.map((f) => `模型文件 ${f.name}`) }
            : { note: '本机 · 单图推测形状和材质，背面与遮挡处可能不准确。输出带 PBR 贴图的 GLB 和 768 × 768 预览图。' }),
      },
    }
  })
}
