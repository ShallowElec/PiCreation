/**
 * Other image tools' model folders on this machine, so the user can share them in place instead of downloading the
 * same files again: ComfyUI (its models/ folder, extra_model_paths.yaml, and ComfyUI Desktop's config) and Stable
 * Diffusion WebUI or Forge (models/, and the folder flags in webui-user.sh / .bat), and the folders that the app's and
 * plugins' `toolFolders` contributions declare. Only folders that exist are named.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { ToolFolders } from '@picreation/plugin-api'
import type { FoundFolder } from './shared/models'

const isFile = async (path: string) => (await stat(path).catch(() => null))?.isFile() ?? false
const isDir = async (path: string) => (await stat(path).catch(() => null))?.isDirectory() ?? false
const read = (path: string) => readFile(path, 'utf8').catch(() => '')
const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2')

/** Keys of extra_model_paths.yaml that are not model folders. */
const NOT_FOLDERS = new Set(['base_path', 'is_default', 'custom_nodes', 'download_model_base'])

/**
 * The folders an extra_model_paths.yaml names. Only the shape ComfyUI documents is read: top-level sections, each with
 * `key: folder` or `key: |` and one folder per indented line, relative to the section's `base_path`.
 */
export function yamlFolders(file: string, text: string): string[] {
  const folders: string[] = []
  let base = dirname(file)
  let entries: string[] = []
  let block: number | null = null
  const flush = () => {
    folders.push(...entries.map((e) => resolve(base, e)))
    entries = []
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$|^\s*#.*$/, '')
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    if (block !== null && indent > block) {
      entries.push(unquote(line))
      continue
    }
    block = null
    if (indent === 0) {
      flush()
      base = dirname(file)
      continue
    }
    const match = /^\s*([\w-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const [, key, value] = match as unknown as [string, string, string]
    if (key === 'base_path') base = resolve(dirname(file), unquote(value))
    else if (NOT_FOLDERS.has(key)) continue
    else if (/^[|>][-+]?$/.test(value.trim())) block = indent
    else if (value.trim()) entries.push(unquote(value))
  }
  flush()
  return folders
}

/** The folder flags of a webui-user.sh / .bat, e.g. `--ckpt-dir`, by name without the dashes. */
export function webuiFlags(text: string): Map<string, string> {
  const flags = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const value = /^\s*@?(?:(?:set|export)\s+)?"?COMMANDLINE_ARGS\s*=\s*(.*)$/i.exec(line)?.[1]
    if (!value) continue
    const tokens = [...unquote(value.replace(/"$/, '')).matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map(([t]) =>
      t.replace(/(['"])(.*?)\1/g, '$2'),
    )
    for (let i = 0; i < tokens.length; i++) {
      const flag = /^--([\w-]+)(?:=(.*))?$/.exec(tokens[i]!)
      if (!flag) continue
      const given = flag[2] ?? tokens[i + 1]
      if (!given || given.startsWith('--')) continue
      flags.set(flag[1]!, given)
      if (flag[2] === undefined) i++
    }
  }
  return flags
}

const WEBUI_FOLDERS = ['ckpt-dir', 'lora-dir', 'vae-dir', 'text-encoder-dir', 'unet-dir', 'models-dir']

/** The model folders of a tool installed at `dir`, with the tool's name; nothing when no tool is installed there. */
async function installedAt(dir: string): Promise<FoundFolder[]> {
  const folders: string[] = []
  let tool: string | null = null
  if ((await isFile(join(dir, 'main.py'))) && (await isFile(join(dir, 'folder_paths.py')))) {
    tool = 'ComfyUI'
    const yaml = join(dir, 'extra_model_paths.yaml')
    folders.push(join(dir, 'models'), ...yamlFolders(yaml, await read(yaml)))
  } else if ((await isFile(join(dir, 'launch.py'))) && (await isFile(join(dir, 'webui.py')))) {
    tool = (await isDir(join(dir, 'modules_forge'))) ? 'Forge' : 'Stable Diffusion WebUI'
    folders.push(join(dir, 'models'))
    for (const script of ['webui-user.sh', 'webui-user.bat']) {
      const flags = webuiFlags(await read(join(dir, script)))
      for (const flag of WEBUI_FOLDERS) if (flags.has(flag)) folders.push(resolve(dir, flags.get(flag)!))
      if (flags.has('data-dir')) folders.push(join(resolve(dir, flags.get('data-dir')!), 'models'))
    }
  }
  return tool ? folders.map((path) => ({ path, tool })) : []
}

/** ComfyUI Desktop keeps its models where its config.json's `basePath` says, plus a yaml in its config folder. */
async function desktopProfile(dir: string): Promise<FoundFolder[]> {
  const config = (await read(join(dir, 'config.json'))) || '{}'
  let basePath: unknown
  try {
    basePath = (JSON.parse(config) as { basePath?: unknown }).basePath
  } catch {
    return [] // a config the app is halfway through writing names nothing yet
  }
  const yaml = join(dir, 'extra_models_config.yaml')
  const folders = [
    ...(typeof basePath === 'string' && isAbsolute(basePath) ? [join(basePath, 'models')] : []),
    ...yamlFolders(yaml, await read(yaml)),
  ]
  return folders.map((path) => ({ path, tool: 'ComfyUI Desktop' }))
}

/** A declared folder's path on this machine, with its `~`, `$NAME` or `%NAME%` filled in; null when the variable is not set. */
function expand(path: string): string | null {
  const start = /^(?:~|%([A-Za-z_]\w*)%|\$([A-Za-z_]\w*))/.exec(path)
  if (!start) return resolve(path)
  const name = start[1] ?? start[2]
  const base = name === undefined ? homedir() : process.env[name]
  return base ? join(base, path.slice(start[0].length)) : null
}

/** The declared folders meant for this system whose start can be filled in, with the tool each belongs to. */
function declaredFolders(declared: ToolFolders[]): FoundFolder[] {
  const found: FoundFolder[] = []
  for (const { tool, folders } of declared)
    for (const { path, os } of folders) {
      if (os && !os.some((system) => system === process.platform)) continue
      const at = expand(path)
      if (at) found.push({ path: at, tool })
    }
  return found
}

/** Where tools are usually put, and where ComfyUI Desktop keeps its config. */
export function usualPlaces(): { places: string[]; profiles: string[] } {
  const home = homedir()
  const places = [home, ...['Desktop', 'Documents', 'Downloads', 'Apps', 'Applications'].map((d) => join(home, d))]
  const env = process.env
  if (process.platform === 'win32')
    places.push(...[env['LOCALAPPDATA'] && join(env['LOCALAPPDATA'], 'Programs'), env['ProgramFiles']].filter((p): p is string => !!p))
  else places.push('/opt')
  const config =
    process.platform === 'win32'
      ? env['APPDATA']
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : (env['XDG_CONFIG_HOME'] ?? join(home, '.config'))
  return { places, profiles: config ? [join(config, 'ComfyUI')] : [] }
}

/**
 * The model folders of tools in `places` (each place and the folders right inside it, and their ComfyUI/ or webui/
 * subfolder), in ComfyUI Desktop's `profiles` and in the `declared` contributions. A folder found twice keeps the tool
 * it was first found with, and one inside another found is left out, since importing the outer one covers it.
 */
export async function findToolFolders(places: string[], profiles: string[], declared: ToolFolders[] = []): Promise<FoundFolder[]> {
  const candidates = new Set<string>()
  for (const place of places) {
    candidates.add(place)
    for (const entry of await readdir(place, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) candidates.add(join(place, entry.name))
    }
  }
  const found: FoundFolder[] = []
  for (const dir of candidates) for (const at of [dir, join(dir, 'ComfyUI'), join(dir, 'webui')]) found.push(...(await installedAt(at)))
  for (const profile of profiles) found.push(...(await desktopProfile(profile)))
  found.push(...declaredFolders(declared))
  const existing: FoundFolder[] = []
  for (const f of found) if (!existing.some((e) => e.path === f.path) && (await isDir(f.path))) existing.push(f)
  return existing.filter((f) => !existing.some((o) => o !== f && f.path.startsWith(o.path + sep)))
}
