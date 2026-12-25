/**
 * Calls on the Python environments plugins declare, each named by its plugin and its id; `envs` says where each stands.
 * And on the GPU the local runtimes share, which `gpu` shows, and the fixes the kernel offers when a run fails on it.
 */
import { z } from 'zod'
import { shownPriceSchema, shownSchema } from '../places'
import { call, nodeId, type CallTable } from '../rpc'

// Any ids: the kernel answers an environment it does not have as not found.
const env = [z.string(), z.string()] as const

const runtimeAdmin = { scope: 'admin', worker: 'machine', serverBlock: 'runtimes' } as const

export const runtimesCalls = {
  /** Builds it for the plugin's lock; resolves when done, and `envs` says why when it failed. */
  envInstall: call(runtimeAdmin, ...env).returns({
    title: '安装 Python 运行环境',
    at: 'engines',
    risks: ['code'],
    undo: { by: 'envRemove' },
  }),
  /** Stops its install; what it had built is deleted. */
  envCancel: call(runtimeAdmin, ...env).returns({
    title: '取消安装',
    at: 'engines',
    risks: ['interrupt'],
    undo: 'none',
    note: '已安装的部分会删除',
  }),
  /** Deletes it, the previous one kept for rollback too. */
  envRemove: call(runtimeAdmin, ...env).returns({
    title: '移除 Python 运行环境',
    at: 'engines',
    risks: ['purge', 'interrupt'],
    undo: { by: 'envInstall' },
  }),
  /** Deletes the one in use and builds it again, past uv's cache when that fails. */
  envRepair: call(runtimeAdmin, ...env).returns({
    title: '修复',
    at: 'engines',
    risks: ['code', 'purge', 'interrupt'],
    undo: 'none',
    note: '删除正在用的运行环境，重新安装',
  }),
  /** Goes back to the previous one, which stays in use when the plugin's lock moves on. */
  envRollback: call(runtimeAdmin, ...env).returns({ title: '回退运行环境', at: 'engines', risks: ['code', 'interrupt'], undo: 'none' }),
  /** Asks the plugin's runtime to free the GPU memory it holds now; one that does not within 30 s has its GPU programs stopped. */
  gpuFree: call(runtimeAdmin, z.string()).returns({
    title: '释放显存',
    at: 'engines',
    risks: ['interrupt'],
    undo: 'none',
    note: '占用显存的程序不肯释放时会被停止',
  }),
  /**
   * Makes fix `index` of those the node's failed run lists (`RunState.fixes`) and starts the picture again, asking past
   * the budget as `run` does. A recipe fix is the caller's edit, one undo step, and needs `edit`; freeing another
   * runtime's memory or changing a plugin's setting needs `admin`. `price` and `steps` are what the fix said that making
   * the picture and its edit steps cost, which the run is held to as `run` says.
   */
  applyFix: call(
    { scope: 'run', spending: '生成' },
    nodeId,
    z.int().nonnegative(),
    z.strictObject({ price: shownPriceSchema.optional(), steps: shownSchema.optional() }).optional(),
  ).returns({
    title: '按建议修复并重试',
    at: 'canvas',
    risks: ['money', 'send', 'interrupt', 'rights', 'code'],
    undo: 'none',
    note: '可能改参数、释放其他引擎的显存或改插件设置，然后重新生成；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  }),
} satisfies CallTable
