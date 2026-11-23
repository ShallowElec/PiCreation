import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readManifest, type Manifest } from '@picreation/plugin-api'

export interface FoundPlugin {
  manifest: Manifest
  dir: string
  /** Absolute path of the host entry, when the plugin has one. */
  entry?: string
}

export interface PluginProblem {
  dir: string
  reason: string
}

/** Reads every `<dir>/<plugin>/manifest.json` under the given folders. A folder that does not exist is skipped. */
export async function discoverPlugins(dirs: string[]): Promise<{ plugins: FoundPlugin[]; problems: PluginProblem[] }> {
  const plugins: FoundPlugin[] = []
  const problems: PluginProblem[] = []
  for (const parent of dirs) {
    let names: string[]
    try {
      names = (await readdir(parent, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      continue // no such folder: nothing installed there
    }
    for (const name of names.sort()) {
      const dir = join(parent, name)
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
      if (earlier) {
        problems.push({ dir, reason: `id ${manifest.id} is already used by ${earlier.dir}` })
        continue
      }
      plugins.push({ manifest, dir, ...(manifest.host ? { entry: resolve(dir, manifest.host) } : {}) })
    }
  }
  return { plugins, problems }
}
