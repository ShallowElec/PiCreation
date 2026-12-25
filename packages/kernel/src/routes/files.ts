import { realpath } from 'node:fs/promises'
import { requireScope } from '../auth'
import { folderRoots, listFolder } from '../files'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import { OWN_FOLDER, type filesCalls } from '../shared/calls/files'
import type { CallContext, Handlers } from '../shared/rpc'

export function filesRoutes({ workspace }: Pick<KernelParts, 'workspace'>): Handlers<typeof filesCalls> {
  const mayBrowse = (where: 'machine' | undefined, ctx: CallContext) => {
    if (where === 'machine') requireScope(ctx.principal, 'admin')
  }
  // As `jailed` answers paths: with every link followed, so the folders it lists start with it.
  const ownRoot = (ctx: CallContext) => (ctx.principal?.root ? realpath(ctx.principal.root) : undefined)
  return {
    listFolder: async (path, where, ctx) => {
      mayBrowse(where, ctx)
      return listFolder(await jailed(ctx.principal, path), await ownRoot(ctx))
    },
    // A person kept to a folder starts browsing in it: every other start would be refused.
    folderRoots: async (where, ctx) => {
      mayBrowse(where, ctx)
      const root = await ownRoot(ctx)
      return root ? [{ name: OWN_FOLDER, path: root }] : folderRoots(workspace.projects)
    },
  }
}
