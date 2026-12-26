import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { Capability, ModelOffer, OfferedFile, PluginContext } from '@picreation/plugin-api'

export const MODEL = 'one-to-all-v2'
export const NAME = 'One-to-All Animation 1.3B-v2'
const ANIMATION = ['MochunniaN1/One-to-All-1.3b_2', 'ca7559df87ca932818f704972b0b738a2e312a37'] as const
const WAN = ['Wan-AI/Wan2.1-T2V-1.3B-Diffusers', '0fad780a534b6463e45facd96134c9f345acfa5b'] as const
const POSE = ['yzd-v/DWPose', '1a7144101628d69ee7a3768d1ee3a094070dc388'] as const
export const POSE_FILES = ['dw-ll_ucoco_384.onnx', 'yolox_l.onnx']

// The library hashes a folder's sorted weight names and digests (not its config files). Reuse an imported
// full Wan 2.1 release, but never require its original transformer: both v2 shards replace that transformer.
const WAN_FOLDER = 'd4888946cfc1d5c44c3a615d71d3d3c3c34543ff375445b23a63b435d9c7502d'
const POSE_FOLDER = '592fa6f36583bf53c8bf727502278cea9fef94a912968b940b7d440c49686a29'
const PARTS: [readonly [string, string], string, string, number, string][] = [
  [
    ANIMATION,
    'animation1',
    'model-00001-of-00002.safetensors',
    4987852568,
    'abaaf2855453c22bf58f7db7335f16263d2fd80422406a7a6c5e2b55d0179cfd',
  ],
  [
    ANIMATION,
    'animation2',
    'model-00002-of-00002.safetensors',
    1583583000,
    'ffbb2f80d16580e68dc2cccc0c6aaf73a89b5f8e61993bccc4dbed0c725141ee',
  ],
  [
    WAN,
    'text1',
    'text_encoder/model-00001-of-00005.safetensors',
    4972389712,
    'c0ef3a140898e228a3520c9adec60743d2e8e5b3d229651bb37f1a3921919f99',
  ],
  [
    WAN,
    'text2',
    'text_encoder/model-00002-of-00005.safetensors',
    4899225672,
    '481c7b2b39771c44df6dd8d13ee12ed072d731b4a650bd092885d4d52db229ad',
  ],
  [
    WAN,
    'text3',
    'text_encoder/model-00003-of-00005.safetensors',
    4966309504,
    'f93148bcc04052a169e1e49bfcf6125df6cf9bf243cb9c627da75266cf8e35c3',
  ],
  [
    WAN,
    'text4',
    'text_encoder/model-00004-of-00005.safetensors',
    4999880704,
    'a451792c739c05bca4606190cc2dd16731411bac03b4cf6aacc5767321f857c9',
  ],
  [
    WAN,
    'text5',
    'text_encoder/model-00005-of-00005.safetensors',
    2885866152,
    '7e76e18d224531b8197a46231cb53daf7f2f6ca707130252becf933026ac4eea',
  ],
  [WAN, 'vae', 'vae/diffusion_pytorch_model.safetensors', 507591892, 'd6e524b3fffede1787a74e81b30976dce5400c4439ba64222168e607ed19e793'],
  [WAN, 'tokenizer', 'tokenizer/spiece.model', 4548313, 'e3909a67b780650b35cf529ac782ad2b6b26e6d1f849d3fbb6a872905f452458'],
  [POSE, 'pose', POSE_FILES[0]!, 134399116, '724f4ff2439ed61afb86fb8a1951ec39c6220682803b4a8bd4f598cd913b1843'],
  [POSE, 'detector', POSE_FILES[1]!, 216746733, '7860ae79de6c89a3c1eb72ae9a2756c0ccfbe04b7791bb5880afabd97855a411'],
]

function readable(path: string | undefined, size: number) {
  if (!path) return false
  try {
    const info = statSync(path, { throwIfNoEntry: false })
    return info?.isFile() && info.size === size
  } catch {
    // A disconnected library folder must not hide the managed tokenizer.
    return false
  }
}

export function models({ models, dataDir }: PluginContext) {
  const entries = models.list()
  const folder = (sha: string) => entries.find((m) => m.format === 'folder' && m.sha256 === sha)?.path
  const wan = folder(WAN_FOLDER),
    pose = folder(POSE_FOLDER)
  const files: Record<string, { path: string; sha256: string }> = {}
  const missing = new Set<string>()
  const parts = PARTS.map(([source, key, name, size, sha256]): OfferedFile => {
    const [repo, version] = source
    const page = `https://huggingface.co/${repo}`
    const tokenizer = key === 'tokenizer'
    const file = `retarget/${repo.split('/')[1]}/${name}`
    let path: string | undefined
    if (source === POSE) path = pose && join(pose, name)
    else if (tokenizer) {
      path = [wan && join(wan, name), join(dataDir, file)].find((p) => readable(p, size))
    } else if (source === WAN && wan) path = join(wan, name)
    else path = entries.find((m) => m.format === 'safetensors' && m.sha256 === sha256)?.path
    if (path) files[key] = { path, sha256 }
    else
      missing.add(
        source === ANIMATION
          ? NAME
          : source === POSE
            ? 'DWPose + YOLOX'
            : tokenizer
              ? 'UMT5 词表'
              : key === 'vae'
                ? 'Wan 2.1 VAE'
                : 'UMT5-XXL',
      )
    return {
      name,
      size,
      sha256,
      file,
      urls: [`${page}/resolve/${version}/${name}`],
      has: () => !!path,
      into: tokenizer ? 'data' : 'models',
      ...(!tokenizer && {
        model: {
          site: 'Hugging Face',
          page,
          version,
          kind: 'other' as const,
          architecture: 'retarget',
          card: { name: `${repo.split('/')[1]} · ${name}`, licence: 'Apache-2.0' },
        },
      }),
    }
  })
  const offer: ModelOffer & { capabilities: Capability[] } = {
    capabilities: ['studio-video'],
    id: MODEL,
    name: NAME,
    note: '全身动作迁移 · NVIDIA BF16 · 12 GB 显存',
    tip: '含 One-to-All 1.3B-v2、Wan2.1-T2V-1.3B-Diffusers 的 VAE 和 UMT5-XXL，以及 DWPose、YOLOX-L，均为 Apache-2.0。建议 24 GB 内存。',
    licence: { name: 'Apache-2.0', commercial: true },
    files: parts,
  }
  const problem = missing.size
    ? `缺少 ${[...missing].join('、')}，请在「模型库」下载完整的 One-to-All 1.3B-v2 套件或导入对应版本`
    : undefined
  return { offer, files, problem }
}
