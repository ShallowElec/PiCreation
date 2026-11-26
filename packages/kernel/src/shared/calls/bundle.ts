/** Calls that pack the open project into one .picreation file and unpack one as a new project. */
import { z } from 'zod'
import type { ImportReport } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

export const bundleCalls = {
  /**
   * Packs the open project into `<name> <date>.picreation`: into `folder` on the kernel's machine, answering its `path`,
   * or, without one, as a download at the address it answers in `download`.
   */
  exportProject: call('manage', z.object({ folder: absolutePath('导出位置').optional() })).returns<{ path?: string; download?: string }>(),
  /**
   * Unpacks a bundle into a new folder of the projects folder, never over one, and opens it. The bundle is a file on the
   * kernel's machine, or one posted to `POST /projects/import`, by the `upload` it answered.
   */
  importProject: call(
    'manage',
    z.union([z.object({ path: absolutePath('项目包') }), z.object({ upload: z.uuid() })]),
  ).returns<ImportReport>(),
} satisfies CallTable
