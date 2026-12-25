/**
 * What the app itself contributes, declared as a plugin would, so the contributions index holds the app's entries beside
 * the plugins' and reads them first: the runtimes it provides, and the commands, keys, menu entries and detail sections
 * the page handles itself. What models are and where other tools keep them is the plugins' to say. The app is not a
 * plugin: it is never listed among them, turned off or removed. Its version is the plugin-api's, which its declarations
 * change with; the app's own version can be a nightly one, which a manifest does not take. Its node types are defined
 * in code once, and declared from that as a plugin's are.
 */
import { API_VERSION, type Manifest } from '@picreation/plugin-api'
import type { NodeTypeDef } from './nodeTypes'
import { MIN_FFMPEG, MIN_PYTHON } from './runtimes'
import { APP_COMMANDS, APP_DETAIL_SECTIONS, APP_KEYBINDINGS, APP_MENUS } from './shared/appContributions'
import { filmProse, filmRecords, filmTypeNames, restateJoins, restateStarts, shownRecord } from './shared/film'
import { FRAME, frameParamsSchema } from './shared/frame'
import { IMAGE, imageParamsSchema, OUT, sockets } from './shared/image'
import { APP, FILM_TYPES } from './shared/nodeTypes'
import { VIEW, viewParamsSchema } from './shared/savedView'
import { NOTE, TEXT, TEXT_OUT, textParamsSchema } from './shared/text'

/** What the app's own node types hold and which lines they take; the kernel registers them before any plugin's. */
export const APP_NODE_TYPES: NodeTypeDef[] = [
  {
    type: IMAGE,
    name: '图片',
    version: 1,
    params: imageParamsSchema,
    // An undo beside someone else's deletion of a result may bring back the place of one that is gone.
    isAtOdds: ({ results, current }) => Array.isArray(results) && results.length > 0 && Number(current) >= results.length,
    sockets: { in: sockets, out: [OUT] },
    prose: ['recipe.prompt', 'recipe.negative'],
  },
  { type: FRAME, name: '画框', version: 1, params: frameParamsSchema, sockets: { in: [], out: [] } },
  { type: TEXT, name: '提示词片段', version: 1, params: textParamsSchema, sockets: { in: [], out: [TEXT_OUT] }, prose: ['text'] },
  { type: NOTE, name: '便签', version: 1, params: textParamsSchema, sockets: { in: [], out: [] }, prose: ['text'] },
  ...FILM_TYPES.map((type) => ({
    type,
    name: filmTypeNames[type],
    version: 1,
    params: filmRecords[type],
    sockets: { in: [], out: [] },
    ...(type === 'cut' ? { basis: 'fps', restate: restateStarts } : {}),
    ...(type === 'shot' ? { restate: restateJoins } : {}),
    prose: filmProse[type],
    shown: shownRecord,
  })),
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
      { id: 'uv', name: 'uv', purpose: 'Python 及其软件包的安装工具，基于 Python 的插件需要它。' },
      { id: 'python', name: 'Python', purpose: `运行基于 Python 的插件与工具，需要 ${MIN_PYTHON.join('.')} 或更高版本。` },
      {
        id: 'ffmpeg',
        name: 'FFmpeg',
        purpose: `编码视频和生成视频封面，视频模型需要它。本机的 FFmpeg 需要 ${MIN_FFMPEG} 或更高版本。`,
        licence:
          process.platform === 'darwin'
            ? '应用内置的是 FFmpeg 的 LGPL 2.1 构建，不含 GPL 组件，源代码与安装包在同一发布页。'
            : '应用下载的是 FFmpeg 的 LGPL 3.0 构建（BtbN/FFmpeg-Builds），不含 GPL 组件，源代码见 ffmpeg.org。',
      },
      { id: 'cuda-12', name: 'cuBLAS', purpose: 'GPU 矩阵运算库，使用系统 CUDA 的引擎（system-cuda 版）需要它。' },
      { id: 'cuda-13', name: 'cuBLAS', purpose: 'GPU 矩阵运算库，使用系统 CUDA 的引擎（system-cuda 版）需要它。' },
      { id: 'cudart-12', name: 'cudart', purpose: 'CUDA 运行库，不自带 CUDA 运行库的引擎需要它。' },
      { id: 'cudnn-12', name: 'cuDNN', purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要它。' },
      { id: 'cudnn-13', name: 'cuDNN', purpose: '神经网络的常用 GPU 运算库，PyTorch 等插件需要它。' },
    ],
    detailSections: [...APP_DETAIL_SECTIONS],
    keybindings: APP_KEYBINDINGS,
    menus: APP_MENUS,
    nodeTypes: APP_NODE_TYPES.map((d) => ({ id: d.type, name: d.name, version: d.version })),
  },
}
