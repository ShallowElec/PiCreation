/** Calls that pack the open project into one .picreation file and unpack one as a new project. */
import { z } from 'zod'
import type { ImportReport } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

/** The extension of a project bundle's file. */
export const BUNDLE_EXTENSION = 'picreation'

/** Why a project is not deleted while `exportProject` reads it. */
export const EXPORTING_NOW = '请等待导出完成'

export const bundleCalls = {
  /**
   * Packs the project in `dir`, the open one without it, into `<name> <date>.picreation`: into `folder` on the kernel's
   * machine, answering its `path`, or, without one, as a download at the address it answers in `download`. Asked again
   * under the `job` its page made up for it, it answers for the same export, under way or ended: opening another project
   * loads the page anew.
   */
  exportProject: call(
    'own',
    z.object({ folder: absolutePath('导出位置').optional(), dir: absolutePath('项目文件夹').optional(), job: z.string().optional() }),
  ).returns<{ path?: string; download?: string }>({
    title: '导出项目',
    at: 'projects',
    risks: [],
    undo: 'none',
    note: '存为一个文件，不会覆盖已有的文件',
  }),
  /**
   * Unpacks a bundle into a new folder of the projects folder, never over one, and opens it. The bundle is a file on the
   * kernel's machine, or one posted to `POST /projects/import`, by the `upload` it answered.
   */
  importProject: call('own', z.union([z.object({ path: absolutePath('项目包') }), z.object({ upload: z.uuid() })])).returns<ImportReport>({
    title: '导入项目文件',
    at: 'projects',
    risks: ['interrupt'],
    undo: 'none',
    note: '导入后打开它，当前项目随即关闭',
  }),
} satisfies CallTable
