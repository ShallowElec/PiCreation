/**
 * Plugins the user installs: copied into the app's own plugins folder, one folder per plugin id, from a plugin folder
 * or an archive of one. What is copied is checked first, so a broken plugin never replaces a working one.
 */
import { cp, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readManifest, type Manifest } from '@picreation/plugin-api'
import { extract } from './extract'

/** The plugin folder inside what was unpacked: the top level, or its only folder. */
async function pluginRoot(dir: string): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true })
  if (entries.some((e) => e.name === 'manifest.json')) return dir
  const [only, ...rest] = entries.filter((e) => e.isDirectory())
  if (only && rest.length === 0) return join(dir, only.name)
  throw new Error('里面没有找到 manifest.json')
}

/**
 * Installs the plugin at `source` (a folder or an archive) into `into`, replacing an earlier install of the same id.
 * `taken` are ids it may not use, such as the built-in plugins'. Returns its manifest.
 */
export async function installPlugin(source: string, into: string, taken: ReadonlySet<string>): Promise<Manifest> {
  const staging = await mkdtemp(join(tmpdir(), 'picreation-plugin-'))
  try {
    let root = source
    if ((await stat(source)).isFile()) {
      await extract(source, staging)
      root = await pluginRoot(staging)
    }
    const json: unknown = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
    const result = readManifest(json)
    if (!result.ok) throw new Error(`这不是能用的插件：${result.reason}`)
    const { manifest } = result
    if (taken.has(manifest.id)) throw new Error(`已经有一个内置插件叫 ${manifest.id}`)
    const target = join(into, manifest.id)
    await rm(target, { recursive: true, force: true })
    await cp(root, target, { recursive: true })
    return manifest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
