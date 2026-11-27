/**
 * How a plugin's process runs under Node's permission model: `off`; `audit`, which denies nothing but reports what the
 * process touches beyond the folders derived from its capabilities; or `enforce`, which denies it. Only the CLI
 * sets it, never a pref, an RPC or a plugin, since what it guards must not be able to switch it off. It covers the
 * plugin's own Node process, not the programs the kernel runs for it, and Node calls it a seat belt rather than a
 * sandbox: open file descriptors and symlinks get around it.
 */
import { join } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'

export const PLUGIN_PERMISSIONS = ['off', 'audit', 'enforce'] as const
export type PluginPermissions = (typeof PLUGIN_PERMISSIONS)[number]

/** The folders a plugin's flags are made of. */
export interface PermissionPaths {
  /** The plugin's own folder, with its code. */
  plugin: string
  /** What the plugin host reads whatever the plugin: the kernel's code and the packages it loads beside it. */
  host: readonly string[]
  /** The plugin's data folder, which it writes. */
  data: string
  /** Where the kernel makes the folders of the calls it hands to plugins, which they read and write. */
  requests: string
  /** The model library's folders, its own and those the user imported, as models are read where they are. */
  models: readonly string[]
  /** Other image tools' model folders on this machine. */
  toolFolders: readonly string[]
  /** The project folders whose pictures the kernel hands by path to a plugin's backends, edit steps and importers. */
  projects: readonly string[]
  /** The folders of the search path, where a plugin that runs programs looks for them before it asks the kernel to. */
  programs: readonly string[]
}

/** What the plugin host does for a plugin beyond what it declares. */
export interface HostNeeds {
  /** It takes pictures of the project by path, so it reads `projects`. */
  media: boolean
  /** It decodes and encodes pictures for the plugin's edit steps (`image`), with sharp's addon. */
  addons: boolean
}

/**
 * `path` and everything inside it, a folder or an imported model file alike. Node takes a path that does not exist when
 * the process starts, such as a model library no download has made yet, for a file and allows nothing inside it; a
 * wildcard holds whether or not it exists by then.
 */
const inside = (path: string) => join(path, '*')

/**
 * The permission flags for a plugin with `capabilities`. Each folder is a flag of its own, as Node no longer splits a
 * flag's value at commas. Child processes, workers and FFI are never allowed: the kernel runs programs for a plugin
 * (`context.process`), and the others would let the process step outside the model. Addons, which step outside it as
 * well, only where the host's own picture codec needs them.
 */
export function permissionFlags(capabilities: Capabilities, paths: PermissionPaths, needs: HostNeeds): string[] {
  const read = [
    paths.plugin,
    ...paths.host,
    paths.data,
    paths.requests,
    ...(capabilities.fs?.read.includes('models') ? paths.models : []),
    ...(capabilities.fs?.read.includes('tool-folders') ? paths.toolFolders : []),
    ...(needs.media ? paths.projects : []),
    ...(capabilities.process ? paths.programs : []),
  ]
  return [
    ...[...new Set(read)].map((path) => `--allow-fs-read=${inside(path)}`),
    ...[paths.data, paths.requests].map((path) => `--allow-fs-write=${inside(path)}`),
    // Node allows the network as a whole or not at all; which hosts a plugin reaches is checked by `context.net`.
    ...(capabilities.net ? ['--allow-net'] : []),
    ...(needs.addons ? ['--allow-addons'] : []),
  ]
}
