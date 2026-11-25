import { folderRoots, listFolder } from '../files'
import type { KernelParts } from '../parts'
import type { filesCalls } from '../shared/calls/files'
import type { Handlers } from '../shared/rpc'

export function filesRoutes({ workspace }: KernelParts): Handlers<typeof filesCalls> {
  return {
    listFolder: (path) => listFolder(path),
    folderRoots: () => folderRoots(workspace.projects),
  }
}
