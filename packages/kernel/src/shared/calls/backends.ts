/** Calls on the backends that make pictures. */
import { z } from 'zod'
import type { KeyCheck, LibraryMethod } from '../api'
import { risks, risksBy } from '../actions'
import { updatePolicySchema } from '../prefs'
import { call, type CallTable } from '../rpc'

// An item may be an engine, which is a program, or a model; the call does not tell which.
const libraryMethod = z
  .enum(['download', 'cancel', 'remove', 'use', 'refresh'] as const satisfies readonly LibraryMethod[])
  .meta(risksBy({ download: ['code'], cancel: ['interrupt'], remove: ['purge'], use: ['code', 'interrupt'], refresh: [] }))

export const backendsCalls = {
  /** Asks backend `id`'s platform whether it takes the saved key, and what is left on the account when it tells. */
  checkKey: call({ scope: 'own', worker: 'machine', forward: 'personal' }, z.string()).returns<KeyCheck>({
    title: '检查密钥',
    at: 'engines',
    risks: [],
    undo: 'look',
    note: '向平台询问已保存的密钥是否有效和余额',
  }),
  /** How backend `id` takes newer engine builds; see UpdatePolicy. */
  setEngineUpdate: call(
    { scope: 'admin', worker: 'machine', forward: { backend: 0 } },
    z.string().meta(risks()),
    updatePolicySchema,
  ).returns({
    title: '更改引擎的更新方式',
    at: 'engines',
    risks: 'fields',
    undo: 'again',
  }),
  /** Runs a model on a backend that offers it from now on: `runOn(model, backend)`, kept in the preferences. */
  runOn: call({ scope: 'run', worker: 'machine', forward: 'personal' }, z.string().min(1), z.string().min(1)).returns({
    title: '更改运行于',
    at: 'canvas',
    risks: ['money'],
    undo: 'again',
    note: '之后这个模型都在这里运行；换成按量计费的平台后，生成会花钱',
  }),
  /**
   * Acts on a backend's library, e.g. `libraryCall('download', [id], 'comfyui')`; see the plugin-api's Library. `admin`;
   * on a kernel that runs on a server's worker, `own` may download one of its engines' models too, which is the
   * person's request for the owner to approve (`serverLibrary`); elsewhere the handler requires `admin`.
   */
  libraryCall: call(
    { scope: ['admin', 'own'], worker: 'machine', forward: { backend: 2 } },
    libraryMethod,
    z
      .array(z.union([z.string(), z.array(z.string())]))
      .max(1)
      .meta(risks()),
    z.string().min(1).meta(risks()),
  ).returns({
    title: '管理引擎与模型',
    at: 'engines',
    risks: 'fields',
    undo: 'none',
    note: '下载、取消、移除、使用和重新获取；引擎的下载会安装并运行它的程序',
  }),
} satisfies CallTable
