/**
 * A person on a server who does not run the machine is sent no absolute path of it: the server's folder, often in its
 * owner's home, would show how the machine is laid out and whose it is. Their page gets every path in their own folder
 * (`Principal.root`) from that folder: `.` for the folder itself, `./a/b` in it, `../<account>/…` in a folder of a
 * project shared with them (`granted`), and none (`''`) for any other. Starting with `./`, a path in the folder reads
 * to the page as one under its `root`, and shows from 我的文件夹 as an owner's whole path does. Each path their page
 * sends back is taken from the same folder before the call is checked; `jailed` then holds it to the folder, with links
 * followed, as any path.
 *
 * The owner administers the machine and keeps absolute paths, as does everyone on a single-user kernel.
 */
import { realpathSync } from 'node:fs'
import { isAbsolute, posix, relative, resolve, sep, win32 } from 'node:path'
import { z } from 'zod'
import { OUTSIDE } from './jail'
import { CALLS, type Channel, type Events } from './shared/api'
import type { Principal } from './shared/auth'
import { KernelError, PATH_KEYWORD, type CallDef, type ResultOf } from './shared/rpc'
import { told, withoutServerPaths } from './told'

/** Folders whose paths a page names from the person's own folder: each as the kernel has it, and as the page names it. */
export interface OwnFolder {
  root: string
  granted: string[]
  /** Each folder twice, as given and with its links followed, as `jailed` answers paths; longest first. */
  folders: { at: string; shown: string }[]
}

/** `path` with its links followed, or as it is while it is not there yet: no path under it can have been resolved then. */
function real(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path
    throw error
  }
}

const toPage = (path: string) => path.split(sep).join('/')

const inside = (folder: string, path: string) => {
  const rest = relative(folder, path)
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

/** The folder `principal`'s page names paths from, when it is sent none whole: a person on a server who does not run the machine. */
export function ownFolder(principal: Pick<Principal, 'root' | 'granted' | 'scopes'> | undefined): OwnFolder | undefined {
  if (!principal?.root || principal.scopes.includes('admin')) return undefined
  const { root, granted = [] } = principal
  const realRoot = real(root)
  const folders = [
    { at: root, shown: '.' },
    { at: realRoot, shown: '.' },
    ...granted.flatMap((folder) => [
      { at: folder, shown: toPage(relative(root, folder)) },
      { at: real(folder), shown: toPage(relative(realRoot, real(folder))) },
    ]),
  ].sort((a, b) => b.at.length - a.at.length)
  return { root, granted, folders }
}

/** Absolute `path` as the page of the person `own` is for names it; `''` stays none. */
function shownPath(own: OwnFolder, path: string): string {
  if (path === '') return ''
  for (const { at, shown } of own.folders) {
    if (!inside(at, path)) continue
    const rest = relative(at, path)
    return rest === '' ? shown : `${shown}/${toPage(rest)}`
  }
  return ''
}

/**
 * The absolute path for `given`, a path the page of the person `own` is for names from their folder. Refuses one that
 * is absolute, or that steps up (`..`) anywhere but into a folder shared with them; `jailed` judges the rest once links
 * are followed. Nothing (`''`) is left for the call's own check to refuse.
 */
function givenPath(own: OwnFolder, given: string): string {
  if (given === '') return given
  if (posix.isAbsolute(given) || win32.isAbsolute(given)) throw new KernelError('refused', OUTSIDE)
  const parts = given.split(/[/\\]/)
  const at = resolve(own.root, ...parts)
  if (parts.includes('..') && !own.granted.some((folder) => inside(folder, at))) throw new KernelError('refused', OUTSIDE)
  return at
}

/** `text` with each path in the folders of `own` as their page names it, such as a file system error quoting one. */
function shownText(own: OwnFolder, text: string): string {
  let shown = text
  for (const { at, shown: as } of own.folders) {
    // Only where the folder's name ends: `/srv/people/a` is no part of `/srv/people/ab`.
    const escaped = at.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    shown = shown.replace(new RegExp(`${escaped}(?![\\p{L}\\p{N}._-])`, 'gu'), as)
  }
  return shown
}

type Json = Record<string, unknown> & {
  [PATH_KEYWORD]?: true
  anyOf?: Json[]
  prefixItems?: Json[]
  items?: Json
  properties?: Record<string, Json>
}

/** By call, the JSON Schema of its arguments, made once, when it takes a path at all; null when it takes none. */
const schemas = new Map<string, Json | null>()

function pathSchema(name: string): Json | null {
  const known = schemas.get(name)
  if (known !== undefined) return known
  const def: CallDef | undefined = Object.hasOwn(CALLS, name) ? (CALLS as Record<string, CallDef>)[name] : undefined
  const schema = def ? (z.toJSONSchema(def.args, { io: 'input', unrepresentable: 'any' }) as Json) : null
  const taking = schema && JSON.stringify(schema).includes(PATH_KEYWORD) ? schema : null
  schemas.set(name, taking)
  return taking
}

const marked = (schema: Json | undefined): boolean => schema?.[PATH_KEYWORD] === true || (schema?.anyOf ?? []).some(marked)

/** The schema of `key` in a value of `schema`: a tuple's item, an array's, an object's property, in any branch of a union. */
function part(schema: Json | undefined, key: string | number): Json | undefined {
  if (!schema) return undefined
  const own = typeof key === 'number' ? (schema.prefixItems?.[key] ?? schema.items) : schema.properties?.[key]
  return own ?? schema.anyOf?.map((branch) => part(branch, key)).find((found) => found !== undefined)
}

function mapPaths(schema: Json | undefined, value: unknown, map: (path: string) => string): unknown {
  if (typeof value === 'string') return marked(schema) ? map(value) : value
  if (Array.isArray(value)) return value.map((item, i) => mapPaths(part(schema, i), item, map))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapPaths(part(schema, key), item, map)]))
  return value
}

/** The arguments of call `name` with each path the person's page named from their folder made absolute (`givenPath`). */
export function givenArgs(own: OwnFolder, name: string, args: unknown): unknown {
  const schema = pathSchema(name)
  return schema ? mapPaths(schema, args, (path) => givenPath(own, path)) : args
}

type Words<T> = (payload: T, text: (said: string) => string) => T

const saveWords: Words<Events['save']> = (save, text) => (save.state === 'failed' ? { ...save, reason: text(save.reason) } : save)
const runsWords: Words<Events['runs']> = (runs, text) =>
  runs.map((run) =>
    run.state === 'failed' ? { ...run, message: text(run.message), ...(run.detail && { detail: text(run.detail) }) } : run,
  )

/** How the news of each channel that quotes a failure's words reads to the person; the others quote none. */
const WORDS: { [C in Channel]?: Words<Events[C]> } = { error: (said, text) => text(said), save: saveWords, runs: runsWords }

type Calls = typeof CALLS
type Shown = {
  [N in keyof Calls]?: (result: ResultOf<Calls[N]>, shown: (path: string) => string, text: (said: string) => string) => ResultOf<Calls[N]>
}

/**
 * How each call's answer names a path, which goes to the person's page from their folder, or quotes a failure's words
 * that may hold one; the others do neither.
 */
const SHOWN: Shown = {
  // The news the page missed, as its stream would have sent it (`WORDS`).
  session: (s, shown, text) => ({
    ...s,
    project: { ...s.project, dir: shown(s.project.dir) },
    app: { ...s.app, projects: shown(s.app.projects) },
    principal: s.principal.root === undefined ? s.principal : { ...s.principal, root: shown(s.principal.root) },
    saved: saveWords(s.saved, text),
    runs: runsWords(s.runs, text),
  }),
  checkSteps: (checks, _, text) => checks.map((check) => ({ ...check, ...(check.detail && { detail: text(check.detail) }) })),
  listProjects: (list, shown, text) =>
    list.map((p) => ({ ...p, dir: shown(p.dir), ...(p.problem === undefined ? {} : { problem: text(p.problem) }) })),
  projectsIn: (folders, shown) => folders.map(shown),
  moveProjects: (folder, shown) => shown(folder),
  listFolder: (folder, shown) => ({
    path: shown(folder.path),
    trail: folder.trail.map((p) => ({ ...p, path: shown(p.path) })),
    entries: folder.entries.map((e) => ({ ...e, path: shown(e.path) })),
  }),
  folderRoots: (places, shown) => places.map((p) => ({ ...p, path: shown(p.path) })),
  exportProject: (exported, shown) => (exported.path === undefined ? exported : { ...exported, path: shown(exported.path) }),
  handoffFilm: (exported, shown) => (exported.path === undefined ? exported : { ...exported, path: shown(exported.path) }),
  produceFilm: (result, shown) =>
    result.delivery?.path ? { ...result, delivery: { ...result.delivery, path: shown(result.delivery.path) } } : result,
  exportPictures: (result, shown) => ({ ...result, folder: shown(result.folder) }),
  saveSheet: (result, shown) => ({ ...result, folder: shown(result.folder) }),
  saveFilm: (result, shown) => ({ ...result, folder: shown(result.folder) }),
  importProject: (report, shown) => ({ ...report, dir: shown(report.dir) }),
  openSampleBoard: (report, shown) => ({ ...report, dir: shown(report.dir) }),
  // The models' disk is the kernel's, in none of the person's folders.
  firstRun: (info, shown) => ({ ...info, disk: { ...info.disk, path: shown(info.disk.path) } }),
}

/** What call `name` answered, as the page of the person `own` is for gets it. */
export function shownResult(own: OwnFolder, name: string, result: unknown): unknown {
  type Mapper = (result: unknown, shown: (path: string) => string, text: (said: string) => string) => unknown
  const shown = (SHOWN as Record<string, Mapper | undefined>)[name]
  return shown
    ? shown(
        result,
        (path) => shownPath(own, path),
        (said) => shownText(own, said),
      )
    : result
}

/** A call's failure as the page of the person `own` is for reads it: its words with their paths from their folder. */
export function shownError(own: OwnFolder, error: unknown): KernelError {
  const { code, message, detail } = told(error)
  return new KernelError(code, shownText(own, message), {
    detail: detail && withoutServerPaths(shownText(own, detail)),
    // A bug's whole error stays behind it, which the kernel's log writes out.
    ...(code === 'internal' ? { cause: error } : {}),
  })
}

/** News on `channel` as the stream of the person `own` is for sends it: the words of failures with their paths from their folder. */
export function shownEvent<C extends Channel>(own: OwnFolder, channel: C, payload: Events[C]): Events[C] {
  const shown = WORDS[channel] as Words<Events[C]> | undefined
  return shown ? shown(payload, (said) => shownText(own, said)) : payload
}
