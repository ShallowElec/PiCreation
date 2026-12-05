import { requireScope } from '../auth'
import { folderRoots, listFolder } from '../files'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { filesCalls } from '../shared/calls/files'
import type { CallContext, Handlers } from '../shared/rpc'

export function filesRoutes({ workspace }: KernelParts): Handlers<typeof filesCalls> {
  const mayBrowse = (where: 'machine' | undefined, ctx: CallContext) => {
    if (where === 'machine') requireScope(ctx.principal, 'admin')
  }
  return {
    listFolder: async (path, where, ctx) => {
      mayBrowse(where, ctx)
      return listFolder(await jailed(ctx.principal, path))
    },
    // A person kept to a folder starts browsing in it: every other start would be refused.
    folderRoots: async (where, ctx) => {
      mayBrowse(where, ctx)
      return ctx.principal?.root ? [{ name: '我的文件夹', path: ctx.principal.root }] : folderRoots(workspace.projects)
    },
  }
}
