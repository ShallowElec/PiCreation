/** The kernel's model library, download queue and shared runtimes, each failure said in a toast. */
import type { ComponentId, ModelCard } from '@picreation/plugin-api'
import type { EnvInfo, LibraryMethod } from '@picreation/kernel/shared/api'
import type { LibraryModel, ModelFolder, ModelSearch, ModelType, NetSettings } from '@picreation/kernel/shared/models'
import { REQUESTED } from '@picreation/kernel/shared/sites'
import { api } from '../bridge'
import { pickPath, pickPaths } from '../shell'
import { toast } from '../toast'
import { failed } from './commands'

/** What the user can do in a backend's library; its state comes with the backend (`state.backend.backends[].library`). */
const libraryCall = (method: LibraryMethod, args: string[], backend: string, refused = failed) =>
  api.libraryCall(method, args, backend).catch(refused)
export const library = {
  download: (id: string, backend: string, refused?: typeof failed) => libraryCall('download', [id], backend, refused),
  /** A member's download of an item of their server's engine: asked of its owner when `asks`, which is said. */
  request: (id: string, backend: string, asks: boolean) =>
    api.libraryCall('download', [id], backend).then(() => void (asks && toast(REQUESTED)), failed),
  cancel: (id: string, backend: string, refused?: typeof failed) => libraryCall('cancel', [id], backend, refused),
  remove: (id: string, backend: string) => libraryCall('remove', [id], backend),
  use: (id: string, backend: string) => libraryCall('use', [id], backend),
  refresh: (backend: string) => libraryCall('refresh', [], backend),
}

/** How long a toast with 撤销 stays: long enough to read what was done and reach back. */
const UNDO_MS = 8000

/** Whether `path` is `folder` or in it, whichever separator the kernel's machine writes. */
export const within = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}/`) || path.startsWith(`${folder}\\`)

const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))

/**
 * Uses `paths` where they are, saying how many models that brought in (`done`) once the library lists them: a folder
 * with none new in it, as one chosen by mistake, says so rather than nothing.
 */
const imported = (paths: string[], done: (count: number) => string) =>
  api.importModels(paths).then((count) => toast(count ? done(count) : '没有找到新的模型'), failed)

/**
 * The app's model library (`state.models`), and the 模型库 searched whole. `importPaths` asks for the files or folders
 * first. Each change says it is done in a toast, as the list it changes may be scrolled away, with 撤销 where the kernel
 * can put things back as they were.
 */
export const models = {
  /** A page of the 模型库; a failure is the caller's to show, as the page it would fill shows it. */
  query: (search: Partial<ModelSearch>) => api.queryModels(search),
  /** Shares other tools' models folders where they are. */
  import: (paths: string[]) => imported(paths, (count) => `共用了 ${count} 个模型`),
  importPaths: async (kind: 'file' | 'folder') => {
    const paths = await pickPaths(kind, kind === 'file' ? '导入模型文件' : '导入模型文件夹', true).catch(
      (error: unknown) => (failed(error), []),
    )
    if (paths.length) await imported(paths, (count) => `导入了 ${count} 个模型`)
  },
  /**
   * Stops using a folder. Importing it again brings it back as it was, except a folder downloads went to before, which
   * would come back as a plain import and no longer take the downloads still bound for it.
   */
  forget: ({ path, former }: Pick<ModelFolder, 'path' | 'former'>) =>
    api
      .forgetModels(path)
      .then(
        () =>
          former
            ? toast('已移除文件夹')
            : toast('已移除文件夹', UNDO_MS, { label: '撤销', run: () => void api.importModels([path]).catch(failed) }),
        failed,
      ),
  /** Asks for the folder new downloads go to and sends them there; returns it, or null when cancelled or refused. */
  downloadInto: async (): Promise<string | null> => {
    try {
      const dir = await pickPath('folder', '新下载的模型放在哪里', undefined, true)
      if (dir) await api.setDownloadFolder(dir)
      return dir
    } catch (error) {
      failed(error)
      return null
    }
  },
  /**
   * Deletes the files in the app's own folder `own`; those elsewhere only with `files`, else they are no longer listed.
   * Only that is undone, by importing their paths again, which lists what was hidden: a deleted file is gone.
   */
  remove: (removed: LibraryModel[], files: boolean, own: string | undefined) => {
    const paths = removed.flatMap((m) => m.locations)
    const deletes = files || (own !== undefined && paths.some((p) => within(p, own)))
    const undo = { label: '撤销', run: () => void api.importModels(paths).catch(failed) }
    return api
      .removeModels(
        removed.map((m) => m.id),
        { files },
      )
      .then(
        () => (deletes ? toast(`已删除 ${removed.length} 个模型`) : toast(`已从模型库移除 ${removed.length} 个模型`, UNDO_MS, undo)),
        failed,
      )
  },
  /**
   * Moves models into `folder`, the app's own or one imported (`state.models.folders`). 撤销 moves each back to the
   * folder it came from when every one came from one of `folders`, those a model can be moved into, and keeps its id:
   * one known by its path rather than its hash would not be found under it after the move.
   */
  move: (moved: LibraryModel[], folder: string, folders: string[]) => {
    const going = moved.flatMap((m) => {
      const from = m.locations[0] === undefined ? '' : folderOf(m.locations[0])
      return from === folder ? [] : [{ id: m.id, from }]
    })
    const back = going.length > 0 && going.every((m) => folders.includes(m.from) && m.id.startsWith('sha256:'))
    const undo = async () => {
      for (const from of new Set(going.map((m) => m.from)))
        await api.moveModels(
          going.filter((m) => m.from === from).map((m) => m.id),
          from,
        )
    }
    const said = `已移动 ${going.length} 个模型`
    return api
      .moveModels(
        moved.map((m) => m.id),
        folder,
      )
      .then(() => (back ? toast(said, UNDO_MS, { label: '撤销', run: () => void undo().catch(failed) }) : toast(said)), failed)
  },
  refresh: (ids: string[]) => api.refreshModels(ids).catch(failed),
  downloadAgain: (id: string) => api.downloadModelAgain(id).catch(failed),
  favourite: (ids: string[], on: boolean) => api.favouriteModels(ids, on).catch(failed),
  setType: (id: string, type: ModelType) => api.setModelType(id, type).catch(failed),
  setCard: (id: string, card: Partial<ModelCard>) => api.setModelCard(id, card).catch(failed),
  rescan: (tools = false) => api.rescanModels(tools).catch(failed),
}

/**
 * The downloads cancelled whose notice still offers 撤销, which their rows show cancelled: cancelling deletes what came
 * in so far, so it waits for the notice to go.
 */
const cancelling = new Set<string>()

/** The download queue (`state.downloads`); each call takes a download's id and acts on all its files. */
export const downloads = {
  pause: (id: string) => api.pauseDownload(id).catch(failed),
  resume: (id: string) => api.resumeDownload(id).catch(failed),
  /** Withdraws a member's request for a download, or clears one declined: nothing came in, so nothing to take back. */
  withdraw: (id: string) => api.cancelDownload(id).catch(failed),
  /**
   * Cancels download `id` at once, with 撤销: the kernel owns its grace period, retaining its part file until the notice
   * lapses unless 撤销 restores only what this cancellation stopped. `shown` hears each change, for its row to show it.
   */
  cancel: (id: string, shown: () => void) => {
    cancelling.add(id)
    shown()
    void api.cancelSoonDownload(id).then(
      () =>
        toast('已取消下载', UNDO_MS, {
          label: '撤销',
          run: () =>
            void api.undoCancelSoonDownload(id).then(
              () => {
                cancelling.delete(id)
                shown()
              },
              (error: unknown) => {
                cancelling.delete(id)
                shown()
                failed(error)
              },
            ),
          lapse: () => {
            cancelling.delete(id)
            shown()
          },
        }),
      (error: unknown) => {
        cancelling.delete(id)
        shown()
        failed(error)
      },
    )
  },
  /** A remote upload has no durable partial transfer to restore, so it uses the immediate cancellation contract. */
  cancelUpload: (id: string) => api.cancelDownload(id).catch(failed),
  /** Whether download `id` is cancelled but for its notice's 撤销. */
  cancelled: (id: string) => cancelling.has(id),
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
