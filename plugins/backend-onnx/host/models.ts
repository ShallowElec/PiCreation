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
  task: Capability
  /** What it is for, as the app calls the tool. */
  note: string
  /** The Hugging Face repo and the commit its files are pinned to. */
  repo: string
  revision: string
  /** One that allows commercial use, as the app offers these models at a tool, where nothing says otherwise. */
  licence: string
  /** About how long the task takes on a 12 megapixel photo with four cores, from the start of the server. */
  seconds: number
  /**
   * All its files. `path` is where one is in the repo and `name` what it is called here: weights in a file of their own
   * keep their name, by which their graph finds them. `part` is what python/tasks.py calls a file it opens.
   */
  files: { part?: string; path: string; name: string; size: number; sha256: string }[]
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
]

export const RULES: ClassifierRule[] = MODELS.map((m) => ({ kind: 'other', architecture: m.id, folder: m.files.map((f) => f.name) }))
