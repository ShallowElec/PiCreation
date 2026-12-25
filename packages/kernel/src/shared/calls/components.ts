/** Calls on the runtimes the app provides to plugins. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

// Any name: the kernel answers one it does not have as not found.
const componentId = z.string()

const runtimeAdmin = { scope: 'admin', worker: 'machine', serverBlock: 'runtimes' } as const

export const componentsCalls = {
  /** Downloads a runtime, or its update; resolves when it is done. */
  componentInstall: call(runtimeAdmin, componentId).returns({
    title: '安装运行环境',
    at: 'engines',
    risks: ['code'],
    undo: { by: 'componentRemove' },
  }),
  /** Deletes what the app downloaded of a runtime. */
  componentRemove: call(runtimeAdmin, componentId).returns({
    title: '移除运行环境',
    at: 'engines',
    risks: ['purge', 'interrupt'],
    undo: { by: 'componentInstall' },
    note: '用到它的引擎会停用，再用时要重新下载',
  }),
  /** Looks on the machine again and asks for newer versions. */
  componentCheck: call(runtimeAdmin).returns({ title: '检查运行环境', at: 'engines', risks: [], undo: 'look' }),
} satisfies CallTable
