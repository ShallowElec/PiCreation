import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { libraryModels, queryModels } from '../modelQuery'
import type { KernelParts } from '../parts'
import { fenced, readRefusal } from '../pluginPermissions'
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

/**
 * Where programs keep their settings and what starts with the system or a session, as far as the environment or the
 * platform says: a plugin that downloads could make a program start there.
 */
const configFolders = (home: string): string[] =>
  [
    process.env['XDG_CONFIG_HOME'],
    process.env['XDG_DATA_HOME'],
    process.env['APPDATA'],
    process.env['LOCALAPPDATA'],
    process.env['ProgramData'],
    ...(process.platform === 'darwin' ? [join(home, 'Library')] : []),
  ].filter((p): p is string => p !== undefined && p !== '')

/** Whether `dir`, as written or real, is in a hidden folder of the home folder, such as ~/.config, ~/.local or ~/.ssh. */
const inHidden = (dir: string, home: string) =>
  fenced(dir).some((p) =>
    fenced(home).some((h) => {
      const [first = ''] = relative(h, p).split(sep)
      return first.startsWith('.') && first !== '..'
    }),
  )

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
      const home = homedir()
      // Plugins that read the library read this folder, and those that download write it; the default one is in the
      // data folder, and nothing else there is, which is itself among programs' settings, as the app's is on every system.
      const own = join(dataDir, 'models')
      const ours = dir === own || dir.startsWith(own + sep)
      const { folders, found } = library.state()
      const why =
        !ours && inHidden(dir, home)
          ? '它在用户主目录下的隐藏文件夹里，那里放的是程序的设置'
          : readRefusal(dir, [
              ...(ours
                ? []
                : [
                    { path: dataDir, why: '内核的数据文件夹' },
                    ...configFolders(home).map((folder) => ({ path: folder, why: '程序的设置和启动项所在的文件夹' })),
                  ]),
              ...plugins.guarded(),
              ...systemFolders().map((folder) => ({ path: folder, why: '系统文件夹' })),
              // Removing a model of the app's own folder deletes its files, and those are not the app's.
              ...folders
                .filter((f) => !f.own && !f.former)
                .map((f) => ({ path: f.path, why: `${f.tool ? `${f.tool} 的模型文件夹` : '导入的文件夹'} ${f.path}` })),
              ...found.map((f) => ({ path: f.path, why: `${f.tool} 的模型文件夹 ${f.path}` })),
            ])
      if (why) throw new KernelError('refused', `模型不能放在 ${dir}：${why}`)
      // A download queued or failed before is resumed into the folder it was queued for.
      await library.downloadInto(dir, (folder) =>
        queue.list().some((d) => d.state !== 'done' && d.state !== 'cancelled' && d.file.startsWith(folder + sep)),
      )
    },
  }
}
