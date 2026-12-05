import { folderRoots, listFolder } from '../files'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { filesCalls } from '../shared/calls/files'
import type { Handlers } from '../shared/rpc'

export function filesRoutes({ workspace }: KernelParts): Handlers<typeof filesCalls> {
  return {
    listFolder: async (path, ctx) => listFolder(await jailed(ctx.principal, path)),
    // A person kept to a folder starts browsing in it: every other start would be refused.
    folderRoots: async (ctx) =>
      ctx.principal?.root ? [{ name: '我的文件夹', path: ctx.principal.root }] : folderRoots(workspace.projects),
  }
}
