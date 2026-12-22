/**
 * Installs PiCreation into a coding agent the person has: its skills into the agent's folder of them, then its MCP
 * connection into the agent's own configuration. All of it or nothing: a step that fails takes back the ones before.
 * What is the person's is never lost: a skill they changed is kept, and the connection is merged into what the
 * configuration holds as it is written, since the agent saves it too. A skill saved by hand goes the same way, alone.
 * The caller gives the folders; no path, address or command comes from the page.
 */
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { access, constants, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { AGENT_SKILLS, type AgentClient, type AgentInstallResult } from '../shared/shell'
import { claudeConfig, codexConfig, Conflict, type Connection } from './agentConfig'

/** The file in an installed skill that says what the others were as the app put them, which tells whether they changed since. */
const MARK = '.picreation'

/** What is in a skill's folder without the person having changed the skill: the mark, and Finder's notes on a folder it showed. */
const UNCOUNTED: ReadonlySet<string> = new Set([MARK, '.DS_Store'])

/** Where in `folder` the app makes what it then moves to its place, by a name that tells what an install cut off left there. */
const temporaryIn = (folder: string) => join(folder, `.picreation-${randomUUID()}`)
const TEMPORARY = /^\.picreation-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** How often a configuration that keeps changing is read again before the install gives up. */
const TRIES = 5

/** What the system answers when it does not let the app read, write or replace a file. */
const DENIED: ReadonlySet<string | undefined> = new Set(['EACCES', 'EPERM', 'EROFS'])

/** One thing an install did: `undo` takes it back when a later one fails, `done` tidies up once all are in place. */
interface Step {
  undo?: () => Promise<unknown>
  done?: () => Promise<unknown>
}

/** What an install will write, for the person to agree to. */
interface AgentPlan {
  /** The configuration, every link to it followed. */
  config: string
  /** Whether it is there: when it is not, the agent may not be on this computer, or keep its things elsewhere. */
  found: boolean
  /** The folder the skills go to. */
  skills: string
  /** How many go there. */
  count: number
}

export interface AgentInstallation {
  client: AgentClient
  /** The person's home folder, as the system gives it. */
  home: string
  /** The app's environment, for the folders the agents themselves take from it. */
  env: Readonly<Record<string, string | undefined>>
  /** The folder of the skills the app ships. */
  skillSource: string
  /** Asks the person, once nothing seen so far stops the install and before anything is written. */
  confirm(plan: AgentPlan): Promise<boolean>
  /** Makes the connection to write into configuration `config`: a step like the others, the last before that file. */
  connect(config: string): Promise<Connection & Required<Step>>
}

/** Notes what could not be cleaned up, which is no reason to leave the rest, nor to give up what is done. */
const failed = (error: unknown) => console.error('[agent install] could not clean up:', error)

/**
 * Runs `work`; when it fails, takes back the steps it noted, the last first, and tidies up after them when it does not.
 * A conflict it met is how it ended.
 */
async function allOrNothing(work: (steps: Step[]) => Promise<AgentInstallResult>): Promise<AgentInstallResult> {
  const steps: Step[] = []
  let result: AgentInstallResult
  try {
    result = await work(steps)
  } catch (error) {
    for (const { undo } of steps.reverse()) await undo?.().catch(failed)
    if (error instanceof Conflict) return { state: 'conflict', kind: error.kind, path: error.path }
    throw error
  }
  for (const { done } of steps) await done?.().catch(failed)
  return result
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code

/** Turns a failed read of what is not there into undefined. */
function absent(error: unknown): undefined {
  if (codeOf(error) !== 'ENOENT') throw error
}

/** Does `work` on `path`, a conflict there when the system does not let the app. */
const permitted = <T>(path: string, work: () => Promise<T>): Promise<T> =>
  work().catch((error: unknown) => {
    throw DENIED.has(codeOf(error)) ? new Conflict('denied', path) : error
  })

/** Where `client` keeps its configuration and skills: in the folder its own variable names, else in the home folder. */
function placesOf(client: AgentClient, home: string, env: AgentInstallation['env']): { config: string; skills: string } {
  switch (client) {
    case 'codex': {
      const folder = env['CODEX_HOME'] ? resolve(env['CODEX_HOME']) : join(home, '.codex')
      return { config: join(folder, 'config.toml'), skills: join(folder, 'skills') }
    }
    case 'claude-code': {
      const named = env['CLAUDE_CONFIG_DIR'] ? resolve(env['CLAUDE_CONFIG_DIR']) : undefined
      const folder = named ?? join(home, '.claude')
      // Where an early version kept it: while it is there, Claude Code reads and writes no other.
      const early = join(folder, '.config.json')
      return { config: existsSync(early) ? early : join(named ?? home, '.claude.json'), skills: join(folder, 'skills') }
    }
  }
}

/** Where `path` really is, every link on the way followed; one not there yet is where it would be made. */
async function real(path: string): Promise<string> {
  const missing = (error: unknown) => (codeOf(error) === 'ELOOP' ? undefined : absent(error))
  const found = await realpath(path).catch(missing)
  if (found !== undefined) return found
  const above = dirname(path)
  // Nothing is above a drive that is not connected, which Windows names like any other.
  if (above === path || (await lstat(path).catch(missing))) throw new Conflict('link', path)
  return join(await real(above), basename(path))
}

/** Makes `folder` and those above it that are missing; taken back, only those still empty go. */
async function makeFolder(folder: string, steps: Step[]): Promise<void> {
  const first = await mkdir(folder, { recursive: true, mode: 0o700 })
  if (first === undefined) return
  steps.push({
    undo: async () => {
      for (let at = folder; at.length >= first.length; at = dirname(at)) await rmdir(at)
    },
  })
}

const remove = (path: string) => rm(path, { recursive: true, force: true })

/** Removes what installs that were cut off left in `folder`: skills on their way, or a configuration with its token. */
async function clearLeftovers(folder: string): Promise<void> {
  const names = (await readdir(folder).catch(absent)) ?? []
  for (const name of names) if (TEMPORARY.test(name)) await remove(join(folder, name))
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** The files of skill `folder`, by their paths in it. */
async function filesOf(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => !entry.isDirectory() && !UNCOUNTED.has(entry.name))
    .map((entry) => {
      const path = relative(folder, join(entry.parentPath, entry.name))
      // No skill the app ships holds a link, so one is the person's: it goes by a name that no file has.
      return entry.isFile() ? path : `${path}/`
    })
    .sort()
}

/** The first half of a skill's mark: a hash of the names of its `files`. */
const namesOf = (files: readonly string[]) => sha256(JSON.stringify(files))

/** The whole mark of skill `folder`, a hash of what each of its `files` holds after that of their names. */
async function markOf(folder: string, files: readonly string[]): Promise<string> {
  const hashes: string[] = []
  for (const file of files) hashes.push(sha256(await readFile(join(folder, file))))
  return `${namesOf(files)} ${sha256(JSON.stringify(hashes))}`
}

/**
 * Whether skill `folder` is as the app put it, by the mark it carries, or as the app ships it, by `shipped`. Its files are
 * read only once their names agree: a folder with others in it may hold anything, of any size.
 */
async function isAsPut(folder: string, shipped: string): Promise<boolean> {
  const marks = [shipped, await readFile(join(folder, MARK), 'utf8').catch(absent)]
  const files = await filesOf(folder)
  return marks.some((mark) => mark?.startsWith(namesOf(files))) && marks.includes(await markOf(folder, files))
}

/**
 * Puts the app's skill `source` at `folder`, made in `stage` and moved there so that it is never found in part, in place
 * of one that is as the app put it. False for one the person changed, which stays.
 */
async function putSkill(source: string, folder: string, stage: string, steps: Step[]): Promise<boolean> {
  const beside = temporaryIn(stage)
  const fresh = join(beside, 'new')
  const replaced = join(beside, 'old')
  await permitted(stage, () => mkdir(beside))
  // Undone after all below, and only once empty: a skill that could not be put back is still in it.
  steps.push({ undo: () => remove(fresh).then(() => rmdir(beside)), done: () => remove(beside) })
  const files = await filesOf(source)
  for (const file of files) {
    await mkdir(dirname(join(fresh, file)), { recursive: true })
    // Not copied, which would make it read-only where the app is in a folder that is.
    await writeFile(join(fresh, file), await readFile(join(source, file)))
  }
  const shipped = await markOf(fresh, files)
  await writeFile(join(fresh, MARK), shipped)
  if (existsSync(folder)) {
    // It may be the person's: macOS and Windows take PiCreation, the folder of their projects, for the skill's name.
    if (!existsSync(join(folder, 'SKILL.md'))) throw new Conflict('occupied', folder)
    // Looked at last, right before it is moved, so that no change the person made until now is missed.
    if (!(await isAsPut(folder, shipped))) return false
    await rename(folder, replaced)
    steps.push({ undo: () => rename(replaced, folder) })
  }
  await rename(fresh, folder)
  steps.push({ undo: () => remove(folder) })
  return true
}

/**
 * Puts the app's skills `names`, from `source`, in `folder`, made on their way in `stage`; answers those the person
 * changed, which stay.
 */
async function putSkills(source: string, names: readonly string[], folder: string, stage: string, steps: Step[]): Promise<string[]> {
  await permitted(folder, () => makeFolder(folder, steps))
  const skills: { name: string; path: string; stage: string }[] = []
  for (const name of names) {
    const path = await permitted(folder, () => real(join(folder, name)))
    // One that is a link is made where it leads: that may be another drive, and nothing is moved from one to another.
    skills.push({ name, path, stage: dirname(path) === folder ? stage : dirname(path) })
  }
  // All of it before the first is made: from then on, what is there is this install's own.
  for (const at of new Set(skills.map((skill) => skill.stage))) await clearLeftovers(at).catch(failed)
  const kept: string[] = []
  for (const { name, path, stage: at } of skills)
    if (!(await permitted(path, () => putSkill(join(source, name), path, at, steps)))) kept.push(name)
  return kept
}

/** Puts the app's skill `name`, from `source`, in `folder`, which the person picked, for an agent they set up by hand. */
export async function saveSkill(source: string, name: string, folder: string): Promise<AgentInstallResult> {
  // The page names it, and another name could lead out of both folders.
  if (!AGENT_SKILLS.some((skill) => skill === name)) throw new Error('expected a skill the app ships')
  // Made in the folder itself, though a level deeper than agents look for skills: what that folder is in may be another
  // drive, or not theirs to write.
  return allOrNothing(async (steps) => ({ state: 'installed', kept: await putSkills(source, [name], folder, folder, steps) }))
}

/** Configuration `file` as it is, empty when there is none yet. */
async function read(file: string): Promise<Buffer> {
  const bytes = await readFile(file).catch(absent)
  if (!bytes) return Buffer.alloc(0)
  // It is edited as text, and bytes that are none would come back as others.
  if (!isUtf8(bytes)) throw new Conflict('unreadable', file)
  // The rename that writes it would get past a file made read-only.
  await access(file, constants.W_OK)
  return bytes
}

/**
 * Writes configuration `file`, which `link` leads to, as `edit` makes it of what it holds. The agent may save it at any
 * moment, so it is replaced only while it still holds what was edited, and is read and edited again when it does not.
 */
async function writeConfig(link: string, file: string, edit: (current: string) => string): Promise<void> {
  const temporary = temporaryIn(dirname(file))
  try {
    for (let tries = 0; tries < TRIES; tries++) {
      // The person agreed to this file: a link put in its place since would be lost, and its own file not agreed to.
      if ((await real(link)) !== file) break
      const current = await read(file)
      // For the person alone to read, as the agents write it: it holds a token.
      await writeFile(temporary, edit(current.toString()), { mode: 0o600, flush: true })
      // Synchronous, so that only a save in the instant between the two could be missed.
      if (current.equals(existsSync(file) ? readFileSync(file) : Buffer.alloc(0))) return renameSync(temporary, file)
    }
    throw new Conflict('busy', file)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Installs PiCreation into `client`, or renews what an install before put there. */
export async function installAgent(installation: AgentInstallation): Promise<AgentInstallResult> {
  const { client, home, env, skillSource } = installation
  const edit = client === 'codex' ? codexConfig : claudeConfig
  return allOrNothing(async (steps) => {
    const places = placesOf(client, home, env)
    const config = await real(places.config)
    const skills = await real(places.skills)
    // What stops the install is better said now than after the person agreed to it.
    edit(config, (await permitted(config, () => read(config))).toString(), { url: '', token: '' })
    const plan = { config, found: existsSync(config), skills, count: AGENT_SKILLS.length }
    if (!(await installation.confirm(plan))) return { state: 'cancelled' }

    await clearLeftovers(dirname(config)).catch(failed)
    // Made beside the folder of skills, not in it, where an agent could take what an install cut off left for a skill.
    const kept = await putSkills(skillSource, AGENT_SKILLS, skills, dirname(skills), steps)
    const { undo, done, ...connection } = await installation.connect(config)
    steps.push({ undo, done })
    await permitted(config, () => writeConfig(places.config, config, (current) => edit(config, current, connection)))
    return { state: 'installed', kept }
  })
}
