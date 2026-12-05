import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readManifest, type Manifest } from '@picreation/plugin-api'
import { newer } from './runtimes'

export interface FoundPlugin {
  manifest: Manifest
  dir: string
  /** Absolute path of the host entry, when the plugin has one. */
  entry?: string
  /** Real path of the page module, when the plugin has one. */
  ui?: string
}

export interface PluginProblem {
  dir: string
  reason: string
}

/**
 * Reads every `<dir>/<plugin>/manifest.json` under the given folders. A folder that does not exist is skipped. An id
 * found twice keeps its first copy, except for a copy in one of `updates.installed` of a plugin in `updates.bundled`:
 * the catalog updates built-in plugins between app releases. With a higher version it replaces the bundled one, which is
 * then listed in `shadowed`; otherwise a later app release has caught up with it, and it is listed in `superseded`.
 */
export async function discoverPlugins(
  dirs: string[],
  updates?: { bundled: string; installed: readonly string[] },
): Promise<{ plugins: FoundPlugin[]; problems: PluginProblem[]; shadowed: FoundPlugin[]; superseded: FoundPlugin[] }> {
  const plugins: FoundPlugin[] = []
  const problems: PluginProblem[] = []
  const shadowed: FoundPlugin[] = []
  const superseded: FoundPlugin[] = []
  const bundled = new Set<FoundPlugin>()
  for (const parent of dirs) {
    let names: string[]
    try {
      names = (await readdir(parent, { withFileTypes: true })).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name)
    } catch {
      continue // no such folder: nothing installed there
    }
    for (const name of names.sort()) {
      const dir = join(parent, name)
      if (!(await stat(dir).catch(() => undefined))?.isDirectory()) continue // a link to a file, or a dangling link
      let json: unknown
      try {
        json = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
      } catch (error) {
        problems.push({ dir, reason: `manifest.json: ${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      const result = readManifest(json)
      if (!result.ok) {
        problems.push({ dir, reason: result.reason })
        continue
      }
      const { manifest } = result
      const earlier = plugins.find((p) => p.manifest.id === manifest.id)
      const update = earlier !== undefined && bundled.has(earlier) && !!updates?.installed.includes(parent)
      if (update && !newer(manifest.version, earlier.manifest.version)) {
        superseded.push({ manifest, dir })
        continue
      }
      if (earlier && !update) {
        problems.push({ dir, reason: `id ${manifest.id} is already used by ${earlier.dir}` })
        continue
      }
      let entry: string | undefined
      if (manifest.host) {
        entry = await fileInside(dir, manifest.host)
        if (!entry) {
          problems.push({ dir, reason: `host ${manifest.host} does not exist inside the plugin folder` })
          continue
        }
      }
      const ui = manifest.ui && (await fileInside(dir, manifest.ui))
      if (manifest.ui && !ui) {
        problems.push({ dir, reason: `ui ${manifest.ui} does not exist inside the plugin folder` })
        continue
      }
      const found = { manifest, dir, ...(entry ? { entry } : {}), ...(ui ? { ui } : {}) }
      if (parent === updates?.bundled) bundled.add(found)
      // Only a copy that can be used replaces the bundled one: a missing host or page module stopped it above.
      if (earlier) {
        shadowed.push(earlier)
        plugins.splice(plugins.indexOf(earlier), 1, found)
      } else plugins.push(found)
    }
  }
  return { plugins, problems, shadowed, superseded }
}

/** The real path of a file a plugin names, or undefined when it is missing or lies outside the plugin folder, following links. */
export async function fileInside(dir: string, file: string): Promise<string | undefined> {
  try {
    const [realDir, entry] = await Promise.all([realpath(dir), realpath(resolve(dir, file))])
    const inside = relative(realDir, entry)
    const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
    return inside && !outside ? entry : undefined
  } catch {
    return undefined // the entry does not exist
  }
}
