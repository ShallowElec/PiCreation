/**
 * Other image tools' model folders on this machine, so the user can share them in place instead of downloading the
 * same files again: those the plugins' `toolFolders` contributions declare, and those of the installs they say how to
 * find, with the folders the installs' own files name (ComfyUI's extra_model_paths.yaml, the folder flags of a
 * webui-user.sh). The kernel only looks; which tool is where comes from the plugins. Only folders that exist are named.
 */
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import type { ToolFolders } from '@picreation/plugin-api'
import type { FolderKinds } from './classify'
import type { FoundFolder } from './shared/models'

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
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

type Install = NonNullable<ToolFolders['installs']>

/** Whether `path` is `folder` or in it, compared without case on Windows, whose paths ignore it. */
function within(path: string, folder: string): boolean {
  const [p, f] = process.platform === 'win32' ? [path.toLowerCase(), folder.toLowerCase()] : [path, folder]
  return p === f || p.startsWith(f.endsWith(sep) ? f : f + sep)
}

/** `path` below `folder`, or nothing when it would lead out of it, which the manifest's schema already refuses. */
const below = (folder: string, path: string): string[] => {
  const full = join(folder, path)
  return within(full, folder) ? [full] : []
}

/** The folders that one of an install's own files at `dir` names, by its format. */
async function configFolders(dir: string, config: NonNullable<Install['configs']>[number]): Promise<string[]> {
  const file = join(dir, config.file)
  const text = await read(file)
  if (config.format === 'extra-model-paths') return yamlFolders(file, text)
  const keys = Object.entries(config.keys)
  if (config.format === 'commandline-args') {
    const flags = webuiFlags(text)
    return keys.flatMap(([flag, inner]) => (flags.has(flag) ? below(resolve(dir, flags.get(flag)!), inner) : []))
  }
  let json: unknown
  try {
    json = JSON.parse(text || '{}')
  } catch {
    return [] // a config the tool is halfway through writing names nothing yet
  }
  const values = json && typeof json === 'object' ? (json as Record<string, unknown>) : {}
  return keys.flatMap(([key, inner]) => {
    const value = values[key]
    return typeof value === 'string' && isAbsolute(value) ? below(value, inner) : []
  })
}

/** The model folders of `tool` installed at `dir`, with its name; nothing when its marks are not all there. */
async function installedAt(dir: string, tool: string, install: Install): Promise<FoundFolder[]> {
  for (const mark of install.marks) if (!(await exists(join(dir, mark)))) return []
  const folders = (install.models ?? []).flatMap((folder) => below(dir, folder))
  for (const config of install.configs ?? []) folders.push(...(await configFolders(dir, config)))
  return folders.map((path) => ({ path, tool }))
}

/** The system's own folders, which no tool keeps models in and nothing declared or downloaded may lead into. */
export const systemFolders = (): string[] =>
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
 * A declared folder's path on this machine, with its `~`, `$NAME` or `%NAME%` filled in. Null when the variable is not
 * set, or the folder it names is not absolute, is a root (as `/` or `C:\`), or is a system folder or in one: a variable
 * set to any of these would let a plugin name what the schema keeps it from naming.
 */
function expand(path: string): string | null {
  const start = /^(?:~|%([A-Za-z_]\w*)%|\$([A-Za-z_]\w*))/.exec(path)
  if (!start) return null
  const name = start[1] ?? start[2]
  const base = name === undefined ? homedir() : process.env[name]
  if (!base || !isAbsolute(base) || parse(resolve(base)).root === resolve(base)) return null
  const full = join(base, path.slice(start[0].length))
  return systemFolders().some((folder) => within(full, folder)) ? null : full
}

/** Whether a declared path is meant for this system. */
const here = ({ os }: { os?: readonly string[] }) => !os || os.includes(process.platform)

/** The declared paths meant for this system whose start can be filled in, filled in. */
const expanded = (paths: readonly { path: string; os?: readonly string[] }[]) =>
  paths.filter(here).flatMap(({ path }) => expand(path) ?? [])

/** Where tools are usually put. */
export function usualPlaces(): string[] {
  const home = homedir()
  const places = [home, ...['Desktop', 'Documents', 'Downloads', 'Apps', 'Applications'].map((d) => join(home, d))]
  const env = process.env
  if (process.platform === 'win32')
    places.push(...[env['LOCALAPPDATA'] && join(env['LOCALAPPDATA'], 'Programs'), env['ProgramFiles']].filter((p): p is string => !!p))
  else places.push('/opt')
  return places
}

/**
 * The model folders of the `declared` tools: their folders, and those of their installs, found at the places an
 * install names or else in `places` (each place and the folders right inside it, and their subfolders the install
 * names as `nested`). A folder found twice keeps the tool it was first found with, and one inside another found is
 * left out, since importing the outer one covers it.
 */
export async function findToolFolders(places: string[], declared: ToolFolders[]): Promise<FoundFolder[]> {
  const candidates = new Set<string>()
  for (const place of places) {
    candidates.add(place)
    for (const entry of await readdir(place, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) candidates.add(join(place, entry.name))
    }
  }
  const found: FoundFolder[] = []
  for (const { tool, installs } of declared) {
    if (!installs) continue
    const nested = (dir: string) => [dir, ...(installs.nested ?? []).map((name) => join(dir, name))]
    const dirs = installs.places ? expanded(installs.places) : [...candidates].flatMap(nested)
    for (const dir of dirs) found.push(...(await installedAt(dir, tool, installs)))
  }
  for (const { tool, folders = [] } of declared) found.push(...expanded(folders).map((path) => ({ path, tool })))
  const existing: FoundFolder[] = []
  for (const f of found) if (!existing.some((e) => e.path === f.path) && (await isDir(f.path))) existing.push(f)
  return existing.filter((f) => !existing.some((o) => o !== f && f.path.startsWith(o.path + sep)))
}

/** The kinds the `declared` tools keep in folders of each name; the first tool to name a folder wins. */
export function folderKinds(declared: ToolFolders[]): FolderKinds {
  // A later entry of a Map's list replaces an earlier one, so the list goes in backwards.
  return new Map(declared.flatMap((tool) => Object.entries(tool.folderKinds ?? {})).reverse())
}
