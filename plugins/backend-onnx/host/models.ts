/**
 * The models the plugin runs, a row each. A new model needs a row here and, for a new task, a function in
 * python/tasks.py. The app's model library knows a model by the names of the files in its folder (`RULES`), so one
 * brought from another computer is known too.
 */
import type { Capability, ClassifierRule } from '@picreation/plugin-api'

export interface Model {
  /** Its id among what the plugin offers, and its architecture in the model library. */
  id: string
  name: string
  task: 'segment' | 'remove-background' | 'erase' | 'depth' | 'track' | 'portrait'
  /** What it is for, as the app calls the tool. */
  note: string
  /** The Hugging Face repo and the commit its files are pinned to. */
  repo: string
  revision: string
  /** One that allows commercial use, as the app offers these models at a tool, where nothing says otherwise. */
  licence: string
  /** Estimated seconds per image or video frame on the processor. */
  seconds: number
  /**
   * `path` is relative to the pinned revision, or a pinned HTTPS URL for weights omitted from an export. `name` is
   * the local name; external data keeps the name its graph expects. `part` is what Python calls a file it opens.
   */
  files: { part?: string; path: string; name: string; size: number; sha256: string }[]
}

export function capabilities({ task }: Model): Capability[] {
  if (task === 'track') return ['studio-video']
  if (task === 'portrait') return ['studio-image', 'studio-video']
  return [task]
}

function graph(part: string, size: number, sha256: string, folder = '') {
  const name = `${part}.onnx`
  return { part, path: folder + name, name, size, sha256 }
}

export const MODELS: Model[] = [
  {
    id: 'sam2.1-small-onnx',
    name: 'SAM 2.1 Small',
    task: 'segment',
    note: '选择对象',
    repo: 'onnx-community/sam2.1-hiera-small-ONNX',
    revision: 'e0218acf80c8609ba2c7e53ef9666927653193fa',
    licence: 'Apache-2.0',
    seconds: 3,
    files: [
      {
        part: 'encoder',
        path: 'onnx/vision_encoder.onnx',
        name: 'sam2.1-small-encoder.onnx',
        size: 467440,
        sha256: 'aacf1f7137bb6fffcf6bf166abcfabe28f57a76059254f3fb611c4a64a208119',
      },
      {
        path: 'onnx/vision_encoder.onnx_data',
        name: 'vision_encoder.onnx_data',
        size: 162476288,
        sha256: '260fd1f0a34e72a3dc79a739e563b4facc0ba75504818b433a1f808e66637456',
      },
      {
        part: 'decoder',
        path: 'onnx/prompt_encoder_mask_decoder.onnx',
        name: 'sam2.1-small-decoder.onnx',
        size: 213114,
        sha256: '079c59b261f723ff5c6a125e69b0170a957b21c58738c28d2b0394ecd0587d7f',
      },
      {
        path: 'onnx/prompt_encoder_mask_decoder.onnx_data',
        name: 'prompt_encoder_mask_decoder.onnx_data',
        size: 20958208,
        sha256: 'f9e59a584ab8ced21fa812c211bc01084204db1c9e92a5ef4fb3a49972b4e864',
      },
    ],
  },
  {
    id: 'birefnet-lite-onnx',
    name: 'BiRefNet Lite',
    task: 'remove-background',
    note: '抠图',
    repo: 'AssetFurnace/birefnet-lite-onnx',
    revision: '7d8f1d2b2bb8ece3c6feeefc1a10682fd5de53b0',
    licence: 'MIT',
    seconds: 7,
    files: [
      {
        part: 'model',
        path: 'birefnet-lite-1024.onnx',
        name: 'birefnet-lite-1024.onnx',
        size: 180666557,
        sha256: 'a97176abb6fe55525b11113bf5bead5a9b5866b2c0d4ac058186cabb86cadfff',
      },
    ],
  },
  {
    id: 'lama-onnx',
    name: 'LaMa',
    task: 'erase',
    note: '擦除',
    repo: 'Carve/LaMa-ONNX',
    revision: 'c3c0c9e468934d62e79c329e35d82dd09ff8c444',
    licence: 'Apache-2.0',
    seconds: 6,
    files: [
      {
        part: 'model',
        path: 'lama_fp32.onnx',
        name: 'lama_fp32.onnx',
        size: 208044816,
        sha256: '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6',
      },
    ],
  },
  {
    id: 'depth-anything-v2-small-onnx',
    name: 'Depth Anything V2 Small',
    task: 'depth',
    note: '生成深度图',
    repo: 'onnx-community/depth-anything-v2-small-ONNX',
    revision: 'c3b67641fd837b2368757101311e5d21e511441e',
    // The larger sizes of this model may not be used commercially.
    licence: 'Apache-2.0',
    seconds: 2,
    files: [
      {
        part: 'model',
        path: 'onnx/model.onnx',
        name: 'depth-anything-v2-small.onnx',
        size: 127382,
        sha256: '345f249eda90f33e0548890f2fe1e89662c1dbb5a8b7c10a50492558f65e85a3',
      },
      {
        path: 'onnx/model.onnx_data',
        name: 'model.onnx_data',
        size: 98798080,
        sha256: 'c4fba31e921953367d8c5348b92296b2bf41f9cef9745ffaca01e2b1653e6d08',
      },
    ],
  },
  {
    id: 'edgetam-video-onnx',
    name: 'EdgeTAM',
    task: 'track',
    note: '视频追踪 · 导出蒙版和轨迹',
    repo: 'jax-image-tools/edgetam-video-onnx',
    revision: '8ca3d3e4169938e65b552cdf14542fde25e8badb',
    licence: 'Apache-2.0',
    seconds: 1,
    files: [
      graph('vision_encoder', 19826101, '57fe1a2b3d500813fe4987c4209b856920f187ab0b7723d81586b607ea2cffc1'),
      graph('mask_decoder', 17800677, 'ee24ee1cae6ecc71889912c1893e08b09f645bb63875108ccd180f7218a3647d'),
      graph('memory_encoder', 6692568, '035b30f8fb1f7c99211ada6eb9d72f0819de819ef94310b14e8147dc97f120ec'),
      graph('memory_attention', 20914958, '6477d775639905945949508c08a2c652d01e5933c0eb00a02225ae5f6aa1602c'),
      // The graph export's constants.json describes shapes only. The two learned embeddings live outside the graphs.
      {
        part: 'embeddings',
        path: 'https://raw.githubusercontent.com/jutsuhq/edgetam-onnx/92a71b633c419296137a32e35758c87aa9f480e3/data/edgetam_constants.json',
        name: 'edgetam_constants.json',
        size: 15534,
        sha256: '5decb56c77d9f3f77424bc5599e7c5a8a2cf0bc9abd629fa16a3108c5ad1218b',
      },
    ],
  },
  {
    id: 'liveportrait-onnx',
    name: 'LivePortrait',
    task: 'portrait',
    note: '人像表演 · 表情、姿态和视频驱动',
    repo: 'warmshao/FasterLivePortrait',
    revision: 'eb937f4bec7186598df2d1f68e1ddbb488ae1de5',
    licence: 'MIT',
    seconds: 7,
    // The selected face boxes replace InsightFace detection. Only LivePortrait's own graphs, including its landmarks.
    files: [
      graph(
        'appearance_feature_extractor',
        3355896,
        'd070afccca7f528ffb0ef5052b21588b42225a996661833f7bdede562d1ab921',
        'liveportrait_onnx/',
      ),
      graph('landmark', 114666491, '31d22a5041326c31f19b78886939a634a5aedcaa5ab8b9b951a1167595d147db', 'liveportrait_onnx/'),
      graph('motion_extractor', 112648514, '219a46174297b2b411bb3c5dce48d3a8c8e07a9d82120a0da21f49f58b67fca6', 'liveportrait_onnx/'),
      graph('stitching', 182363, '8e33658425e3f1014dc35b28f60ca7459189e8f78f20540262a2fe5ac1dc6ec7', 'liveportrait_onnx/'),
      graph('stitching_eye', 580926, 'b9a2086c4d757c9be71b9b290d020678406da6a33c6247252c4bb0aeeff48afc', 'liveportrait_onnx/'),
      graph('stitching_lip', 150609, '101d7025cafdc199b6108c4841c7cdee88451787b01d319a1374b3c78344bf72', 'liveportrait_onnx/'),
      graph('warping_spade', 421233096, 'b0e7a566db8fba690c23523bcd2faa4f0d13f05418db84a779397a851062ad69', 'liveportrait_onnx/'),
    ],
  },
]

export const RULES: ClassifierRule[] = MODELS.map((m) => ({ kind: 'other', architecture: m.id, folder: m.files.map((f) => f.name) }))
