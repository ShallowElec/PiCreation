/** The kernel's model library, download queue and shared runtimes, each failure said in a toast. */
import type { ComponentId, ModelCard } from '@picreation/plugin-api'
import type { LibraryMethod } from '@picreation/kernel/shared/api'
import type { NetSettings } from '@picreation/kernel/shared/models'
import { api } from '../bridge'
import { pickPaths } from '../shell'
import { failed } from './commands'

/** What the user can do in the active backend's library; its state comes with the backend (`state.backend.library`). */
const libraryCall = (method: LibraryMethod, args: string[] = []) => api.libraryCall(method, args).catch(failed)
export const library = {
  download: (id: string) => libraryCall('download', [id]),
  cancel: (id: string) => libraryCall('cancel', [id]),
  remove: (id: string) => libraryCall('remove', [id]),
  use: (id: string) => libraryCall('use', [id]),
  refresh: () => libraryCall('refresh'),
}

/** The app's model library (`state.models`). `importPaths` asks for the files or folders first. */
export const models = {
  import: (paths: string[]) => api.importModels(paths).catch(failed),
  importPaths: async (kind: 'file' | 'folder') => {
    const paths = await pickPaths(kind, kind === 'file' ? '导入模型文件' : '导入模型文件夹').catch((error: unknown) => (failed(error), []))
    if (paths.length) await api.importModels(paths).catch(failed)
  },
  forget: (path: string) => api.forgetModels(path).catch(failed),
  remove: (id: string) => api.removeModel(id).catch(failed),
  setCard: (id: string, card: Partial<ModelCard>) => api.setModelCard(id, card).catch(failed),
  rescan: (tools = false) => api.rescanModels(tools).catch(failed),
}

/** The download queue (`state.downloads`). */
export const downloads = {
  pause: (id: string) => api.pauseDownload(id).catch(failed),
  resume: (id: string) => api.resumeDownload(id).catch(failed),
  cancel: (id: string) => api.cancelDownload(id).catch(failed),
  clear: () => api.clearDownloads().catch(failed),
  save: (net: NetSettings) => api.saveNetSettings(net).catch(failed),
  /** Measures every source again; the speeds come back in `state.downloads.upstreams`. */
  probe: () => api.probeMirrors().catch(failed),
}

/** The runtimes the app provides to plugins; their state is `state.components`. */
export const components = {
  install: (id: ComponentId) => api.componentInstall(id).catch(failed),
  remove: (id: ComponentId) => api.componentRemove(id).catch(failed),
  check: () => api.componentCheck().catch(failed),
}
