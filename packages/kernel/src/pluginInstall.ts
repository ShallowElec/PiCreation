/**
 * Plugins the user installs: copied into the app's own plugins folder, one folder per plugin id, from a plugin folder
 * or an archive of one. What is copied is checked first, so a broken plugin never replaces a working one.
 */
import { cp, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { readManifest, type Manifest } from '@picreation/plugin-api'
import { extract } from './extract'
import { KernelError } from './shared/rpc'

/** The plugin folder inside what was unpacked: the top level, or its only folder. */
async function pluginRoot(dir: string): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true })
  if (entries.some((e) => e.name === 'manifest.json')) return dir
  const [only, ...rest] = entries.filter((e) => e.isDirectory())
  if (only && rest.length === 0) return join(dir, only.name)
  throw new Error('里面没有找到 manifest.json')
}

/** The manifest of the plugin folder `root`; throws, saying why, when it cannot be used. */
async function manifestOf(root: string): Promise<Manifest> {
  const json: unknown = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  const result = readManifest(json)
  if (!result.ok) throw new Error(`这不是能用的插件：${result.reason}`)
  return result.manifest
}

/** Unpacks the plugin archive at `archive` into `into`: the plugin folder inside, and its manifest, checked. */
export async function unpackPlugin(archive: string, into: string): Promise<{ root: string; manifest: Manifest }> {
  await extract(archive, into)
  const root = await pluginRoot(into)
  return { root, manifest: await manifestOf(root) }
}

/** Whether `path` is `dir` or inside it, through any symlinks; nothing is inside a folder that is not there. */
async function isInside(path: string, dir: string): Promise<boolean> {
  const real = await realpath(path)
  const folder = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return folder !== null && (real === folder || real.startsWith(folder + sep))
}

/**
 * Installs the plugin at `source` (a folder or an archive) into `into`, replacing an earlier install of the same id.
 * `taken` are ids it may not use, such as the built-in plugins'. Nothing is installed from inside `models`, the models
 * folder: model sites download into it, so a plugin there is one a page fetched, not one the user picked, and
 * installing it would let a page run code. Returns its manifest.
 */
export async function installPlugin(
  source: string,
  into: string,
  taken: ReadonlySet<string>,
  options: { models?: string } = {},
): Promise<Manifest> {
  if (options.models !== undefined && (await isInside(source, options.models)))
    throw new KernelError('refused', '不能从模型库文件夹安装插件')
  const staging = await mkdtemp(join(tmpdir(), 'picreation-plugin-'))
  try {
    const { root, manifest } = (await stat(source)).isFile()
      ? await unpackPlugin(source, staging)
      : { root: source, manifest: await manifestOf(source) }
    if (taken.has(manifest.id)) throw new Error(`「${manifest.name}」和应用自带的插件同名（${manifest.id}），不能另外安装`)
    const target = join(into, manifest.id)
    await rm(target, { recursive: true, force: true })
    await cp(root, target, { recursive: true })
    return manifest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
