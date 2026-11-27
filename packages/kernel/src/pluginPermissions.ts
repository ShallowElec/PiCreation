/**
 * How a plugin's process runs under Node's permission model: `off`; `audit`, which denies nothing but reports what the
 * process touches beyond the folders derived from its capabilities; or `enforce`, which denies it. Only the CLI
 * sets it, never a pref, an RPC or a plugin, since what it guards must not be able to switch it off. It covers the
 * plugin's own Node process, not the programs the kernel runs for it, and Node calls it a seat belt rather than a
 * sandbox: open file descriptors and symlinks get around it.
 */
import { join, resolve, sep } from 'node:path'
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
  ]
  return [
    ...[...new Set(read)].map((path) => `--allow-fs-read=${inside(path)}`),
    ...[paths.data, ...calls].map((path) => `--allow-fs-write=${inside(path)}`),
    // Node allows the network as a whole or not at all; which hosts a plugin reaches is checked by `context.net`.
    ...(capabilities.net ? ['--allow-net'] : []),
  ]
}

/** The flag of each kind of file access, by Node's name for it; its values are folders as `inside` writes them. */
const FS_FLAGS: Record<string, string> = { FileSystemRead: '--allow-fs-read=', FileSystemWrite: '--allow-fs-write=' }

/**
 * Whether `flags` allow what Node denied a process, by its name for the `permission` and the `resource` reached for: one
 * of the folders of that kind of access or a file inside it, or the network. Nothing else is ever allowed.
 */
export function allows(flags: readonly string[], permission: string, resource: string): boolean {
  if (permission === 'Net') return flags.includes('--allow-net')
  const flag = FS_FLAGS[permission]
  const file = resolve(resource)
  if (flag === undefined) return false
  return flags.some((f) => {
    if (!f.startsWith(flag)) return false
    // Node lets `<dir>/*` reach the folder itself as well as what it holds, so a stat or listing of it is allowed.
    const dir = f.slice(flag.length, -2)
    return file === dir || file.startsWith(dir + sep)
  })
}
