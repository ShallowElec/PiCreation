import { access, constants, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { GenerateRequest, ModelChoice, ModelEntry, PluginContext } from '@picreation/plugin-api'

export interface Setup {
  model: ModelChoice
  family: 'trellis' | 'pixal'
  weights: string[]
  problem?: string
}

const models = [
  { id: 'pi3d:trellis2', family: 'trellis', name: 'TRELLIS.2 · Pi3D.cpp', reconstruction: 'trellis2' },
  { id: 'pi3d:pixal3d', family: 'pixal', name: 'Pixal3D · Pi3D.cpp', reconstruction: 'pixal3d' },
] as const

interface Weight {
  file: string
  size: number
  sha256: string
  family?: Setup['family']
}

// The same Comfy-Org INT8 releases as backend-comfyui's single-view workflow.
const files: Weight[] = [
  {
    family: 'trellis',
    file: 'diffusion_models/trellis_2_int8_convrot.safetensors',
    size: 5_253_048_192,
    sha256: 'd01952ad137213f6a868f86b6b877026276f84af5eec23069217475a0bad3a31',
  },
  {
    family: 'pixal',
    file: 'diffusion_models/pixal3d_int8_convrot.safetensors',
    size: 5_584_555_824,
    sha256: '4621eac3b715484f79303c7152af641fe0b2b14f4d0e3d394fd6922d00f955ec',
  },
  {
    file: 'clip_vision/dino_v3_L_naf_fp32.safetensors',
    size: 1_215_214_176,
    sha256: '4ad2ec4e0879a5b5b04cd97325cc37da954a7b6edca5170b86510f17f2b2290f',
  },
  {
    file: 'vae/trellis_2_shape_vae_bf16.safetensors',
    size: 1_095_844_024,
    sha256: 'de0cb4949a76c59ee5c091a995a69bcc8c51d5aeda939f0c641a50d2a72341f4',
  },
  {
    file: 'vae/trellis_2_texture_vae_bf16.safetensors',
    size: 948_461_364,
    sha256: '714e5ebf094a610e12a8e3b5175c18a62f37f6ea4218acb6073644456b73ab0e',
  },
  {
    file: 'background_removal/birefnet.safetensors',
    size: 444_473_596,
    sha256: '9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154',
  },
  {
    family: 'pixal',
    file: 'geometry_estimation/moge_2_vitl_normal_fp16.safetensors',
    size: 661_859_924,
    sha256: 'cb1a692d03235671e959e81360d7b4d9f44aefadb1f852d6ca6aa17799d5e31f',
  },
]

const licence = {
  name: 'MIT + DINOv3 License',
  commercial: true,
  url: 'https://github.com/facebookresearch/dinov3/blob/main/LICENSE.md',
  terms:
    '仅在本机使用 https://huggingface.co/Comfy-Org 发布的权重。TRELLIS.2、Pixal3D、BiRefNet 和 Pixal3D 使用的 MoGe 适用 MIT 许可，再分发须保留版权及许可声明。' +
    '两种建模方式都使用 Meta DINOv3，另须遵守 DINOv3 许可、隐私和贸易管制要求，不得逆向或用于军事、核、间谍、武器等受禁用途。分发 DINOv3 或其衍生物须附原协议，发表研究结果须注明使用 DINOv3。请确认有权使用输入图片并遵守上述许可。',
}

async function locate(weight: Weight, roots: string[], entries: ModelEntry[]): Promise<string | undefined> {
  const paths = new Set(roots.map((root) => join(root, weight.file)))
  // A known path must match by hash even when it also has the canonical name in a selected folder.
  for (const entry of entries) {
    if (entry.sha256 === weight.sha256 && entry.size === weight.size && entry.format === 'safetensors') {
      paths.add(entry.path)
      for (const copy of entry.copies) paths.add(copy)
    } else {
      paths.delete(entry.path)
      for (const copy of entry.copies) paths.delete(copy)
    }
  }
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size !== weight.size) continue
      await access(path, constants.R_OK)
      return path
    } catch (error) {
      // Unavailable roots and stale library paths must not hide a usable copy.
      if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(String(error.code))))
        throw error
    }
  }
}

export async function setups(host: PluginContext, roots: string[]): Promise<Setup[]> {
  const entries = host.models.list()
  const dirs = [...roots, host.models.dir].filter(isAbsolute)
  const found = await Promise.all(files.map(async (weight) => ({ weight, path: await locate(weight, dirs, entries) })))
  return models.map(({ id, family, name, reconstruction }): Setup => {
    const weights: string[] = []
    const missing: string[] = []
    for (const { weight, path } of found) {
      if (weight.family && weight.family !== family) continue
      if (path) weights.push(`${basename(weight.file)}=${path}`)
      else missing.push(weight.file)
    }
    const unfit = missing.length
      ? `缺少或无法校验建模权重：${missing.join('、')}。请在「模型库」导入对应版本并等待 SHA-256 校验，或在 Pi3D.cpp 设置中选择包含这些文件的 models 目录`
      : undefined
    return {
      family,
      weights,
      ...(unfit && { problem: unfit }),
      model: {
        id,
        name,
        tiers: [],
        takes: ['seed'],
        capabilities: ['studio-image'],
        creative: { studio: { kind: 'model3d', reconstruction, maxInputs: 1 } },
        limits: { sizes: [{ width: 768, height: 768 }] },
        licence,
        ...(unfit ? { unfit } : { note: '本机 · 单图生成带 PBR 贴图的 GLB 和 768 × 768 预览图，背面与遮挡处可能不准确。' }),
      },
    }
  })
}

export function problem(r: GenerateRequest): string | undefined {
  const { creation } = r
  if (!models.some(({ id }) => id === r.model) || r.kind !== 'image' || r.task !== undefined || creation?.studio?.kind !== 'model3d')
    return '请用 Pi3D.cpp 的「图片建模」工具生成模型'
  if (
    !Array.isArray(r.media) ||
    r.media.length !== 1 ||
    typeof r.media[0] !== 'string' ||
    !r.media[0].trim() ||
    r.meshes?.length ||
    r.meshPlacements?.length ||
    r.references?.length ||
    r.firstFrame ||
    r.lastFrame ||
    r.mask ||
    r.init ||
    r.control
  )
    return '图片建模只接受一张静态图片'
  if (
    r.vae ||
    r.loras.length ||
    r.duration !== undefined ||
    r.fps !== undefined ||
    r.params ||
    Object.keys(creation).some((k) => k !== 'studio')
  )
    return '图片建模不支持替换 VAE、LoRA、视频参数或其他创作工具'
  if (r.width !== 768 || r.height !== 768) return '建模预览图尺寸应为 768 × 768'
  const spec = creation.studio
  if (spec.resolution !== 1024 || spec.background !== 'remove' || ![1024, 2048].includes(spec.texture))
    return 'Pi3D.cpp 使用 1024 网格、自动去背景和 1024 或 2048 贴图'
  if (!Number.isFinite(spec.fill) || spec.fill < 0.5 || spec.fill > 1) return '建模主体占比应在 50% 到 100% 之间'
  if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '建模种子应为 0 到 4294967295 之间的整数'
  return undefined
}
