/** The kernel's model library, download queue and shared runtimes, each failure said in a toast. */
import type { ComponentId, ModelCard } from '@picreation/plugin-api'
import type { EnvInfo, LibraryMethod } from '@picreation/kernel/shared/api'
import type { ModelSearch, ModelType, NetSettings } from '@picreation/kernel/shared/models'
import { api } from '../bridge'
import { pickPath, pickPaths } from '../shell'
import { failed } from './commands'

/**
 * What the user can do in a backend's library, the home backend's when none is named; its state comes with the backend
 * (`state.backend.backends[].library`).
 */
const libraryCall = (method: LibraryMethod, args: string[], backend: string | undefined) =>
  api.libraryCall(method, args, backend).catch(failed)
export const library = {
  download: (id: string, backend?: string) => libraryCall('download', [id], backend),
  cancel: (id: string, backend?: string) => libraryCall('cancel', [id], backend),
  remove: (id: string, backend?: string) => libraryCall('remove', [id], backend),
  use: (id: string, backend?: string) => libraryCall('use', [id], backend),
  refresh: (backend?: string) => libraryCall('refresh', [], backend),
}

/** The app's model library (`state.models`), and the 模型库 searched whole. `importPaths` asks for the files or folders first. */
export const models = {
  /** A page of the 模型库; a failure is the caller's to show, as the page it would fill shows it. */
  query: (search: Partial<ModelSearch>) => api.queryModels(search),
  import: (paths: string[]) => api.importModels(paths).catch(failed),
  importPaths: async (kind: 'file' | 'folder') => {
    const paths = await pickPaths(kind, kind === 'file' ? '导入模型文件' : '导入模型文件夹').catch((error: unknown) => (failed(error), []))
    if (paths.length) await api.importModels(paths).catch(failed)
  },
  forget: (path: string) => api.forgetModels(path).catch(failed),
  /** Asks for the folder new downloads go to and sends them there; returns it, or null when cancelled or refused. */
  downloadInto: async (): Promise<string | null> => {
    try {
      const dir = await pickPath('folder', '新下载的模型放在哪里')
      if (dir) await api.setDownloadFolder(dir)
      return dir
    } catch (error) {
      failed(error)
      return null
    }
  },
  /** Deletes the files in the app's own folder; those elsewhere only with `files`, else they are no longer listed. */
  remove: (ids: string[], files: boolean) => api.removeModels(ids, { files }).catch(failed),
  /** Moves models into `folder`, the app's own or one imported (`state.models.folders`). */
  move: (ids: string[], folder: string) => api.moveModels(ids, folder).catch(failed),
  refresh: (ids: string[]) => api.refreshModels(ids).catch(failed),
  favourite: (ids: string[], on: boolean) => api.favouriteModels(ids, on).catch(failed),
  setType: (id: string, type: ModelType) => api.setModelType(id, type).catch(failed),
  setCard: (id: string, card: Partial<ModelCard>) => api.setModelCard(id, card).catch(failed),
  rescan: (tools = false) => api.rescanModels(tools).catch(failed),
}

/** The download queue (`state.downloads`); each call takes a download's id and acts on all its files. */
export const downloads = {
  pause: (id: string) => api.pauseDownload(id).catch(failed),
  resume: (id: string) => api.resumeDownload(id).catch(failed),
  cancel: (id: string) => api.cancelDownload(id).catch(failed),
  first: (id: string) => api.downloadFirst(id).catch(failed),
  /** The library's disk; null, said in a toast, when it cannot be read. */
  disk: () => api.libraryDisk().catch((error: unknown) => (failed(error), null)),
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

type EnvRef = Pick<EnvInfo, 'plugin' | 'id'>

/** The Python environments the plugins declare, which the kernel builds; their state is `state.envs`. */
export const envs = {
  install: ({ plugin, id }: EnvRef) => api.envInstall(plugin, id).catch(failed),
  cancel: ({ plugin, id }: EnvRef) => api.envCancel(plugin, id).catch(failed),
  repair: ({ plugin, id }: EnvRef) => api.envRepair(plugin, id).catch(failed),
  rollback: ({ plugin, id }: EnvRef) => api.envRollback(plugin, id).catch(failed),
  remove: ({ plugin, id }: EnvRef) => api.envRemove(plugin, id).catch(failed),
}

/** The GPU the local runtimes share; who holds it is `state.gpu`. */
export const gpu = {
  /** Asks the plugin's runtime to free the memory it holds. */
  free: (plugin: string) => api.gpuFree(plugin).catch(failed),
}
