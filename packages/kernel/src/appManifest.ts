/**
 * What the app itself contributes, declared as a plugin would, so the contributions index holds the app's entries beside
 * the plugins' and reads them first: the runtimes it provides, model families beyond the classifier's own table, where other tools keep their
 * model files by default, and the commands, keys, menu entries and detail sections the page handles itself. The app is
 * not a plugin: it is never listed among them, turned off or removed. Its version is the plugin-api's, which its
 * declarations change with; the app's own version can be a nightly one, which a manifest does not take. Its node types
 * are defined in code once, and declared from that as a plugin's are.
 */
import { API_VERSION, type Manifest, type ModelKind } from '@picreation/plugin-api'
import type { NodeTypeDef } from './nodeTypes'
import { MIN_FFMPEG, MIN_PYTHON } from './runtimes'
import { APP_COMMANDS, APP_DETAIL_SECTIONS, APP_KEYBINDINGS, APP_MENUS } from './shared/appContributions'
import { FRAME, frameParamsSchema } from './shared/frame'
import { IMAGE, imageParamsSchema, OUT, roles } from './shared/image'
import { APP } from './shared/nodeTypes'
import { VIEW, viewParamsSchema } from './shared/savedView'

type System = 'linux' | 'darwin' | 'win32'

/** A tool's model folders under `root`, by what each holds. */
const under = (root: string, folders: Record<string, ModelKind[]>, os?: System[]) =>
  Object.entries(folders).map(([folder, holds]) => ({ path: `${root}/${folder}`, holds, ...(os ? { os } : {}) }))

/** ComfyUI's folders inside its models/, which ComfyUI Desktop keeps too. */
const COMFYUI: Record<string, ModelKind[]> = {
  checkpoints: ['model', 'video'],
  diffusion_models: ['model', 'video'],
  loras: ['lora'],
  vae: ['vae'],
  text_encoders: ['text-encoder'],
  controlnet: ['control'],
  upscale_models: ['upscaler'],
  embeddings: ['embedding'],
}

/** Invoke sorts its models into folders by family and kind itself, so the library takes its models/ as one. */
const INVOKE: ModelKind[] = ['model', 'lora', 'vae', 'control', 'embedding', 'text-encoder', 'upscaler']

/** The Hugging Face cache holds whole repositories, of any kind. */
const HF_CACHE: ModelKind[] = ['model', 'video', 'lora', 'vae', 'control', 'text-encoder', 'upscaler']

/** What the app's own node types hold and which lines they take; the kernel registers them before any plugin's. */
export const APP_NODE_TYPES: NodeTypeDef[] = [
  { type: IMAGE, name: '图', version: 1, params: imageParamsSchema, sockets: { in: roles, out: [OUT] } },
  { type: FRAME, name: '分组', version: 1, params: frameParamsSchema, sockets: { in: [], out: [] } },
  { type: VIEW, name: '视图', version: 1, params: viewParamsSchema, sockets: { in: [], out: [] } },
]

export const APP_MANIFEST: Manifest = {
  schemaVersion: 2,
  id: APP,
  version: API_VERSION,
  name: 'PiCreation',
  engines: { '@picreation/plugin-api': `^${API_VERSION}` },
  contributes: {
    commands: [...APP_COMMANDS],
    // The runtimes runtimes.ts implements, each looked for on the machine before it is downloaded.
    components: [
      { id: 'uv', name: 'uv', purpose: 'Python 及其软件包的安装工具，基于 Python 的插件需要此组件。' },
      { id: 'python', name: 'Python', purpose: `运行基于 Python 的插件与工具，需要 ${MIN_PYTHON.join('.')} 或更高版本。` },
      {
        id: 'ffmpeg',
        name: 'FFmpeg',
        purpose: `编码视频和生成视频封面，视频模型需要此组件。本机的 FFmpeg 需要 ${MIN_FFMPEG} 或更高版本。`,
        licence: '应用下载的是 FFmpeg 的 LGPL 3.0 构建（BtbN/FFmpeg-Builds），不含 GPL 组件，源代码见 ffmpeg.org。',
      },
      { id: 'cuda-12', name: 'CUDA 12 · cuBLAS', purpose: 'GPU 矩阵运算库，使用本机 CUDA 的引擎（system-cuda 版）需要此组件。' },
      { id: 'cuda-13', name: 'CUDA 13 · cuBLAS', purpose: 'GPU 矩阵运算库，使用本机 CUDA 的引擎（system-cuda 版）需要此组件。' },
      { id: 'cudart-12', name: 'CUDA 12 · cudart', purpose: 'CUDA 运行库，不自带 CUDA 运行库的引擎需要此组件。' },
      { id: 'cudnn-12', name: 'CUDA 12 · cuDNN', purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要此组件。' },
      { id: 'cudnn-13', name: 'CUDA 13 · cuDNN', purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要此组件。' },
    ],
    detailSections: [...APP_DETAIL_SECTIONS],
    keybindings: APP_KEYBINDINGS,
    menus: APP_MENUS,
    nodeTypes: APP_NODE_TYPES.map((d) => ({ id: d.type, name: d.name, version: d.version })),
    // Each new one shares a pipeline class prefix or tensor names with an older family, so it goes just before it.
    // The signatures are tensor names of Lightricks/LTX-2 ltx-2-19b-dev-fp8 and of Comfy-Org's HunyuanVideo 1.5
    // repackaged t2v 720p and i2v 480p files, which LTX-Video 0.9.6, HunyuanVideo 1.0 and HunyuanImage 2.1 lack.
    modelFamilies: [
      { id: 'cogvideox', name: 'CogVideoX', kind: 'video', diffusersClass: 'CogVideoX' },
      {
        id: 'ltx2',
        name: 'LTX-2',
        kind: 'video',
        diffusersClass: 'LTX2',
        before: 'ltx',
        signature: ['audio_patchify_proj', 'audio_adaln_single'],
      },
      {
        id: 'hunyuan-video-1.5',
        name: 'HunyuanVideo 1.5',
        kind: 'video',
        diffusersClass: 'HunyuanVideo15',
        before: 'hunyuan-video',
        signature: ['double_blocks', 'byt5_in.', 'cond_type_embedding'],
      },
    ],
    toolFolders: [
      { id: 'comfyui', name: 'ComfyUI', tool: 'ComfyUI', folders: under('~/ComfyUI/models', COMFYUI) },
      {
        id: 'comfyui-desktop',
        name: 'ComfyUI 桌面版',
        tool: 'ComfyUI Desktop',
        folders: under('~/Documents/ComfyUI/models', COMFYUI, ['win32', 'darwin']),
      },
      {
        id: 'a1111',
        name: 'Stable Diffusion WebUI',
        tool: 'Stable Diffusion WebUI',
        folders: under('~/stable-diffusion-webui', {
          'models/Stable-diffusion': ['model'],
          'models/Lora': ['lora'],
          'models/VAE': ['vae'],
          'models/ControlNet': ['control'],
          'models/ESRGAN': ['upscaler'],
          embeddings: ['embedding'],
        }),
      },
      {
        id: 'invoke',
        name: 'Invoke',
        tool: 'Invoke',
        folders: [
          { path: '~/invokeai/models', holds: INVOKE },
          // Invoke's own setting for where it lives, when it is not the default.
          { path: '$INVOKEAI_ROOT/models', os: ['linux', 'darwin'], holds: INVOKE },
          { path: '%INVOKEAI_ROOT%/models', os: ['win32'], holds: INVOKE },
        ],
      },
      {
        id: 'huggingface-cache',
        name: 'Hugging Face 缓存',
        tool: 'Hugging Face 缓存',
        // Where huggingface_hub keeps what diffusers and the hf command downloaded, and the variables that move it.
        folders: [
          { path: '~/.cache/huggingface/hub', holds: HF_CACHE },
          { path: '$HF_HUB_CACHE', os: ['linux', 'darwin'], holds: HF_CACHE },
          { path: '%HF_HUB_CACHE%', os: ['win32'], holds: HF_CACHE },
          { path: '$HF_HOME/hub', os: ['linux', 'darwin'], holds: HF_CACHE },
          { path: '%HF_HOME%/hub', os: ['win32'], holds: HF_CACHE },
        ],
      },
    ],
  },
}
