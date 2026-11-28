import { join, resolve, sep } from 'node:path'
import { libraryModels, queryModels } from '../modelQuery'
import type { KernelParts } from '../parts'
import { readRefusal } from '../pluginPermissions'
import type { modelsCalls } from '../shared/calls/models'
import { KernelError, type Handlers } from '../shared/rpc'

/** The system's own folders, which no download goes into. */
const systemFolders = (): string[] =>
  process.platform === 'win32'
    ? [process.env['SystemRoot'], process.env['ProgramFiles'], process.env['ProgramFiles(x86)']].filter((p) => p !== undefined)
    : [
        '/bin',
        '/boot',
        '/dev',
        '/etc',
        '/lib',
        '/lib32',
        '/lib64',
        '/proc',
        '/sbin',
        '/sys',
        '/usr',
        '/System',
        '/Library',
        '/Applications',
      ]

export function modelsRoutes({ library, backends, queue, updates, plugins, dataDir }: KernelParts): Handlers<typeof modelsCalls> {
  const models = () =>
    libraryModels({
      entries: library.list(),
      about: (id) => library.about(id),
      info: backends.info(),
      libraries: backends.libraries(),
      incoming: queue.incoming(library.dir),
      updates: updates.current(),
    })
  return {
    queryModels: (query) => queryModels(models(), query, library.state().folders),
    importModels: (paths) => library.import(paths),
    forgetModels: (path) => library.forget(path),
    removeModels: (ids, options) => library.remove(ids, options?.files === true),
    moveModels: (ids, folder) => library.move(ids, folder),
    refreshModels: async (ids) => {
      await library.refresh(ids)
      await updates.check()
    },
    favouriteModels: (ids, on) => {
      // A platform's model is not in the library, which keeps the mark of any id it is given.
      const listed = new Set(models().map((m) => m.id))
      const unknown = ids.find((id) => !listed.has(id))
      if (unknown !== undefined) throw new KernelError('not-found', '模型库中没有这个模型')
      return library.favourite(ids, on)
    },
    setModelType: (id, type) => library.setType(id, type),
    setModelCard: (id, card) => library.setCard(id, card),
    rescanModels: (tools) => library.rescan(tools === true),
    async setDownloadFolder(path) {
      // Where a download under way goes was fixed when it was queued, and it would finish outside the library.
      if (queue.incoming(library.dir).length > 0)
        throw new KernelError('conflict', '还有模型正在下载到现在的文件夹，等下载完成或取消后再改位置')
      const dir = resolve(path)
      // Plugins that read the library read this folder; the default one is in the data folder, and nothing else there is.
      const own = join(dataDir, 'models')
      const why = readRefusal(dir, [
        ...(dir === own || dir.startsWith(own + sep) ? [] : [{ path: dataDir, why: '内核的数据文件夹' }]),
        ...plugins.guarded(),
        ...systemFolders().map((folder) => ({ path: folder, why: '系统文件夹' })),
      ])
      if (why) throw new KernelError('refused', `模型不能放在 ${dir}：${why}`)
      await library.downloadInto(dir)
    },
  }
}
