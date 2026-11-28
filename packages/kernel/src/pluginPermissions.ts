/**
 * How a plugin's process runs under Node's permission model: `off`; `audit`, which denies nothing but reports what the
 * process touches beyond the folders derived from its capabilities and the paths picked in its settings; or `enforce`,
 * which denies it. Only the CLI sets it, never a pref, an RPC or a plugin, since what it guards must not be able to
 * switch it off. It covers the plugin's own Node process, not the programs the kernel runs for it, and Node calls it a
 * seat belt rather than a sandbox: open file descriptors and symlinks get around it.
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'

export const PLUGIN_PERMISSIONS = ['off', 'audit', 'enforce'] as const
export type PluginPermissions = (typeof PLUGIN_PERMISSIONS)[number]

/** The folders a plugin's flags are made of. */
export interface PermissionPaths {
  /** The plugin's own folder, with its code. */
  plugin: string
  /** What the plugin host reads whatever the plugin: the kernel's code. */
  host: readonly string[]
  /** The plugin's data folder, which it writes. */
  data: string
  /** The folder of the plugin's calls (`RequestFolders.of`). */
  requests: string
  /** The model library's folders, its own and those the user imported, as models are read where they are. */
  models: readonly string[]
  /** Other image tools' model folders on this machine. */
  toolFolders: readonly string[]
  /** The open project's folder, or none while no project is open. */
  project: readonly string[]
  /** The folders of the search path, where a plugin that runs programs looks for them before it asks the kernel to. */
  programs: readonly string[]
  /** What the person picked in the plugin's own settings (`pickedReads`), which it reads whatever it declares. */
  picked: Picked
}

/** Paths the person picked in a plugin's own settings: folders with what they hold, and files alone. */
export interface Picked {
  folders: readonly string[]
  files: readonly string[]
}

/** What the kernel hands a plugin beyond what it declares, by the kinds of its contributions. */
export interface HostNeeds {
  /** Pictures of the open project by path, as it has backends, edit steps or importers: it reads `project`. */
  media: boolean
  /** Folders of its calls, as it has backends, edit steps or exporters: it reads and writes `requests`. */
  calls: boolean
}

/**
 * `path` and everything inside it, a folder or an imported model file alike. Node takes a path that does not exist when
 * the process starts, such as a model library no download has made yet, for a file and allows nothing inside it; a
 * wildcard holds whether or not it exists by then.
 */
const inside = (path: string) => join(path, '*')

/**
 * The permission flags for a plugin with `capabilities`. Each folder is a flag of its own, as Node no longer splits a
 * flag's value at commas. Child processes, addons, workers and FFI are never allowed: the kernel runs programs for a
 * plugin (`context.process`) and decodes its pictures (`StepRunContext.image`), and the others would let the process
 * step outside the model.
 */
export function permissionFlags(capabilities: Capabilities, paths: PermissionPaths, needs: HostNeeds): string[] {
  const calls = needs.calls ? [paths.requests] : []
  const read = [
    paths.plugin,
    ...paths.host,
    paths.data,
    ...calls,
    ...(capabilities.fs?.read.includes('models') ? paths.models : []),
    ...(capabilities.fs?.read.includes('tool-folders') ? paths.toolFolders : []),
    ...(needs.media ? paths.project : []),
    ...(capabilities.process ? paths.programs : []),
    ...paths.picked.folders,
  ]
  return [
    ...[...new Set(read)].map((path) => `--allow-fs-read=${inside(path)}`),
    ...[...new Set(paths.picked.files)].map((file) => `--allow-fs-read=${file}`),
    ...[paths.data, ...calls].map((path) => `--allow-fs-write=${inside(path)}`),
    // Node allows the network as a whole or not at all; which hosts a plugin reaches is checked by `context.net`.
    ...(capabilities.net ? ['--allow-net'] : []),
  ]
}

/** A plugin's own setting with what the person set, as `PluginManager.settingsOf` gives it. */
interface SettingValue {
  title: string
  type: string
  value: unknown
}

/** A path, its real one when that differs; undefined when it does not exist. */
function forms(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined
  return [...new Set([resolve(path), realpathSync(path)])]
}

/**
 * `path` and the real path of where it would be: that of its nearest folder that exists, with the rest joined on, as a
 * guarded folder may not exist yet and still sit under a link, as the system's temporary folder does on macOS.
 */
export function fenced(path: string): string[] {
  let at = resolve(path)
  let rest = ''
  while (!existsSync(at) && dirname(at) !== at) {
    rest = join(basename(at), rest)
    at = dirname(at)
  }
  return [...new Set([resolve(path), join(realpathSync(at), rest)])]
}

/** A picked path left out, by the title of its setting, with why, as the user is told. */
interface Refusal {
  title: string
  path: string
  why: string
}

const overlap = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep)

/** A folder plugins are not let read through a path they are given, with why, as the user is told. */
interface Guarded {
  path: string
  why: string
}

const fencesOf = (guarded: readonly Guarded[]) =>
  guarded.flatMap(({ path, why }) => fenced(path).map((at) => ({ at, why: `它与${why}重叠` })))

/** Why a path, as written and real, may not be read: a root, the home folder or one above it, or one that overlaps a fence. */
function refusal(paths: string[], fences: { at: string; why: string }[], home: string[]): string | undefined {
  if (paths.some((p) => parse(p).root === p)) return '它是根目录'
  if (paths.some((p) => home.some((h) => h === p || h.startsWith(p + sep)))) return '它是用户主目录或包含它'
  return fences.find(({ at }) => paths.some((p) => overlap(p, at)))?.why
}

/**
 * Why plugins may not be let read the folder `path`, as they read the model library's, by the rules of `pickedReads`;
 * undefined when they may. The folder need not exist yet.
 */
export function readRefusal(path: string, guarded: readonly Guarded[]): string | undefined {
  return refusal(fenced(path), fencesOf(guarded), forms(homedir()) ?? [])
}

/**
 * The paths the person picked in a plugin's own `file` and `folders` settings, which its process may read: picking one
 * there is the consent, as with a macOS security-scoped bookmark or the File System Access API, so it needs no
 * capability. Writing still does. Each is granted as picked and as its real path, since Node checks the path a call
 * names without following links, and the plugin reads it as its setting says. A path that does not exist is left out
 * until the flags are derived again. One that is a root, the home folder or a folder above it, or that overlaps any of
 * `guarded` (the kernel's data folder, which holds the credentials, other plugins' folders and the folders of their
 * calls) is `refused`, with why; its real path is checked too, so a link cannot reach them.
 */
export function pickedReads(settings: readonly SettingValue[], guarded: readonly Guarded[]): { picked: Picked; refused: Refusal[] } {
  const folders: string[] = []
  const files: string[] = []
  const refused: Refusal[] = []
  const fences = fencesOf(guarded)
  const home = forms(homedir()) ?? []
  for (const { title, type, value } of settings) {
    const values = type === 'folders' && Array.isArray(value) ? value : type === 'file' ? [value] : []
    for (const path of values) {
      const both = typeof path === 'string' && path !== '' ? forms(path) : undefined
      if (!both) continue
      const why = refusal(both, fences, home)
      if (why) refused.push({ title, path, why })
      else (type === 'file' ? files : folders).push(...both)
    }
  }
  return { picked: { folders, files }, refused }
}

/** The flag of each kind of file access, by Node's name for it; its values are folders as `inside` writes them, or files. */
const FS_FLAGS: Record<string, string> = { FileSystemRead: '--allow-fs-read=', FileSystemWrite: '--allow-fs-write=' }

/**
 * Whether `flags` allow what Node denied a process, by its name for the `permission` and the `resource` reached for: one
 * of the folders of that kind of access or a file inside it, a file of that kind granted alone, or the network. Nothing
 * else is ever allowed.
 */
export function allows(flags: readonly string[], permission: string, resource: string): boolean {
  if (permission === 'Net') return flags.includes('--allow-net')
  const flag = FS_FLAGS[permission]
  const file = resolve(resource)
  if (flag === undefined) return false
  return flags.some((f) => {
    if (!f.startsWith(flag)) return false
    const path = f.slice(flag.length)
    if (!path.endsWith(sep + '*')) return file === path
    // Node lets `<dir>/*` reach the folder itself as well as what it holds, so a stat or listing of it is allowed.
    const dir = path.slice(0, -2)
    return file === dir || file.startsWith(dir + sep)
  })
}
