import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path'
import { accountOf, OWNER, requireScope } from '../auth'
import { jailed } from '../jail'
import { libraryModels, queryModels } from '../modelQuery'
import type { KernelParts } from '../parts'
import type { BackendInfo } from '../shared/api'
import type { modelsCalls } from '../shared/calls/models'
import { entryFor, type ChoiceKind } from '../shared/models'
import { KernelError, type Handlers } from '../shared/rpc'
import { systemFolders } from '../toolFolders'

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

/** What the 模型库 calls a file it has not hashed (yet), before the file's path. */
const PATH_ID = 'path:'

/** A path, its real one when that differs; undefined when it does not exist. */
function forms(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined
  return [...new Set([resolve(path), realpathSync(path)])]
}

/**
 * `path` and the real path of where it would be: that of its nearest folder that exists, with the rest joined on, as a
 * guarded folder may not exist yet and still sit under a link, as the system's temporary folder does on macOS.
 */
function fenced(path: string): string[] {
  let at = resolve(path)
  let rest = ''
  while (!existsSync(at) && dirname(at) !== at) {
    rest = join(basename(at), rest)
    at = dirname(at)
  }
  return [...new Set([resolve(path), join(realpathSync(at), rest)])]
}

/** A folder models may not go into, with why, as the user is told. */
interface Guarded {
  path: string
  why: string
}

const overlap = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep)

/**
 * Why models may not go into the folder `path`, which need not exist yet, as written and as its real path, so a link
 * cannot lead there: a root, the home folder or one above it, or one that overlaps any of `guarded`.
 */
function placeRefusal(path: string, guarded: readonly Guarded[]): string | undefined {
  const paths = fenced(path)
  if (paths.some((p) => parse(p).root === p)) return '它是根目录'
  const home = forms(homedir()) ?? []
  if (paths.some((p) => home.some((h) => h === p || h.startsWith(p + sep)))) return '它是用户主目录或包含它'
  const fences = guarded.flatMap(({ path: at, why }) => fenced(at).map((f) => ({ at: f, why: `它与${why}重叠` })))
  return fences.find(({ at }) => paths.some((p) => overlap(p, at)))?.why
}

/** Whether `dir`, as written or real, is in a hidden folder of the home folder, such as ~/.config, ~/.local or ~/.ssh. */
const inHidden = (dir: string, home: string) =>
  fenced(dir).some((p) =>
    fenced(home).some((h) => {
      const [first = ''] = relative(h, p).split(sep)
      return first.startsWith('.') && first !== '..'
    }),
  )

type MachineParts = Pick<KernelParts, 'library' | 'backends' | 'queue' | 'updates' | 'plugins' | 'envs' | 'dataDir' | 'persons'>

export function modelsRoutes(parts: MachineParts & Pick<KernelParts, 'projects' | 'current'>): Handlers<typeof modelsCalls> {
  const { library, backends, projects, current } = parts
  return {
    ...machineModelsRoutes(parts),
    projectModels: (ctx) => {
      // Named as the 模型库 lists them, so a project counts as using a model it names by an id the model went by before:
      // a backend's own or former one, or the path of a file hashed since, which no backend may list now.
      const entries = library.state().models
      const listedAs = (kind: ChoiceKind, id: string) => {
        const now = backends.current(kind, id) ?? id
        return now.startsWith(PATH_ID) ? (entryFor(entries, now.slice(PATH_ID.length))?.id ?? now) : now
      }
      return projects.models(accountOf(ctx.principal), current().bus.document, listedAs)
    },
  }
}

export function machineModelsRoutes({
  library,
  backends,
  queue,
  updates,
  plugins,
  envs,
  dataDir,
  persons,
}: MachineParts): Omit<Handlers<typeof modelsCalls>, 'projectModels'> {
  const listed = (info: BackendInfo) =>
    libraryModels({
      entries: library.state().models,
      about: (id) => library.about(id),
      info,
      libraries: backends.libraries(),
      incoming: queue.incoming(library.dir),
      updates: updates.current(),
    })
  /**
   * The 模型库 as `account` sees it: a person a server's gateway names with their own stars, kept with their preferences;
   * the owner of a single-user kernel, everyone there, with the library's. A server's owner keeps their own too: a
   * project's kernel there never reads the library's marks back, so they would last only until it stops.
   */
  const models = (account: string, info: BackendInfo) => {
    const all = listed(info)
    if (account !== OWNER) {
      const stars = new Set(persons.get(account).favourites)
      for (const model of all) model.favourite = stars.has(model.id)
    }
    return all
  }
  return {
    // A model stands as the person's own keys do, as on the cards their page draws.
    queryModels: (query, ctx) => {
      const account = accountOf(ctx.principal)
      const info = backends.info(account)
      return queryModels(models(account, info), query, library.state().folders, info, envs?.list() ?? [])
    },
    importModels: async (paths, ctx) => library.import(await Promise.all(paths.map((path) => jailed(ctx.principal, path)))),
    forgetModels: (path) => library.forget(path),
    removeModels: (ids, options) => library.remove(ids, options?.files === true),
    moveModels: async (ids, folder, ctx) => library.move(ids, await jailed(ctx.principal, folder)),
    refreshModels: async (ids) => {
      await library.refresh(ids)
      await updates.check()
    },
    favouriteModels: async (ids, on, ctx) => {
      // A platform's model is not in the library, which keeps the mark of any id it is given.
      const account = accountOf(ctx.principal)
      const known = new Set(listed(backends.info(account)).map((m) => m.id))
      const unknown = ids.find((id) => !known.has(id))
      if (unknown !== undefined) throw new KernelError('not-found', '模型库中没有这个模型')
      if (account === OWNER) {
        // The library's stars are everyone's at a single-user kernel, as its library is.
        requireScope(ctx.principal, 'admin')
        return library.favourite(ids, on)
      }
      const before = persons.get(account).favourites ?? []
      const favourites = on ? [...new Set([...before, ...ids])] : before.filter((id) => !ids.includes(id))
      await persons.patch(account, { favourites })
    },
    setModelType: (id, type) => library.setType(id, type),
    setModelCard: (id, card) => library.setCard(id, card),
    rescanModels: (tools) => library.rescan(tools === true),
    async setDownloadFolder(given, ctx) {
      const path = await jailed(ctx.principal, given)
      // Where a download under way goes was fixed when it was queued, and it would finish outside the library.
      if (queue.incoming(library.dir).length > 0)
        throw new KernelError('conflict', '还有模型正在下载到现在的文件夹，等下载完成或取消后再改位置')
      const dir = resolve(path)
      const home = homedir()
      // Plugins that download write this folder; the default one is in the data folder, and nothing else there is,
      // which is itself among programs' settings, as the app's is on every system.
      const own = join(dataDir, 'models')
      const ours = dir === own || dir.startsWith(own + sep)
      const { folders, found } = library.state()
      const why =
        !ours && inHidden(dir, home)
          ? '它在用户主目录下的隐藏文件夹里，那里放的是程序的设置'
          : placeRefusal(dir, [
              ...(ours
                ? []
                : [
                    { path: dataDir, why: '应用的数据文件夹' },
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
