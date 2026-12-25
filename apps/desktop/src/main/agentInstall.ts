/**
 * Installs PiCreation into a coding agent the person has: its skills into the agent's folder of them, then its MCP
 * connection into the agent's own configuration. All of it or nothing: a step that fails takes back the ones before.
 * What is the person's is never lost: a skill they changed is kept, and the connection is merged into what the
 * configuration holds as it is written, since the agent saves it too. A skill saved by hand goes the same way, alone.
 * The caller gives the folders; no path, address or command comes from the page.
 */
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, readFileSync, realpathSync, renameSync } from 'node:fs'
import { access, constants, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { AGENT_SKILLS, type AgentClient, type AgentInstallResult, type AgentRemovalResult } from '../shared/shell'
import { claudeConfig, codexConfig, Conflict, withoutAgent, type Connection, type Edited } from './agentConfig'

/** The file in an installed skill that says what the others were as the app put them, which tells whether they changed since. */
const MARK = '.picreation'

/**
 * Where in `folder` the app makes what it then moves to its place, by a name that tells what an install cut off left there. The
 * kernel's own, `.picreation-<uuid>`, may lie in the same folder, and be a project on its way out.
 */
const temporaryIn = (folder: string) => join(folder, `.picreation-install-${randomUUID()}`)
const TEMPORARY = /^\.picreation-install-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** How often a configuration that keeps changing is read again before the install gives up. */
const TRIES = 5

/** How often the app looks whether an agent has let go of its lock, and how long it waits in between: 2 s at most. */
const LOCK_TRIES = 100
const LOCK_PAUSE_MS = 20

/**
 * How long after writing a configuration the app looks at it again. An agent that had read it before saves over it what it
 * read: Claude Code takes less than 10 ms from one to the other, and Codex less than 1.
 */
const SAVING_MS = 50

/** What the system answers when it does not let the app use a path, or a file is where a folder should be, or the reverse. */
const DENIED: ReadonlySet<string | undefined> = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST', 'EISDIR'])

/** One thing an install did: `undo` takes it back when a later one fails, `done` tidies up once all are in place. */
interface Step {
  undo?: () => Promise<unknown>
  done?: () => Promise<unknown>
}

/** PiCreation's connection as the kernel made it, with a token of its own, for one configuration. */
interface MadeConnection extends Connection {
  /** Revokes the token, when an install that could not be finished leaves it unused. */
  undo(): Promise<unknown>
  /**
   * Revokes, once the configuration holds the token, those made for it before and `replaced`, the one it held, unless it
   * is still in the configuration that one was made for.
   */
  done(replaced?: string): Promise<unknown>
}

/** What an install will write, for the person to agree to. */
interface AgentPlan {
  /** The configuration, every link to it followed. */
  config: string
  /** Whether it is there: when it is not, the agent may not be on this computer, or keep its things elsewhere. */
  found: boolean
  /** Its copy from before a connection was added to it: made now, or `since` when there is one; undefined for none. */
  copy: { path: string; since?: Date } | undefined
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
  /** Makes the connection to write into configuration `config`: the last step before that file. */
  connect(config: string): Promise<MadeConnection>
}

type AgentLocation = Pick<AgentInstallation, 'client' | 'home' | 'env' | 'skillSource'>

/** Only what the person needs to see: `found` means the local connection, not just the file. */
interface AgentInspection {
  config: string
  found: boolean
  backup?: string
}

interface Removal extends AgentLocation {
  skills: boolean
  confirm(plan: AgentInspection & { skills: string }): Promise<boolean>
  revoke(config: string): Promise<void>
}

/** Notes what failed where that is no reason to leave the rest, nor to give up what is done. */
const failed = (error: unknown) => console.error('[agent install] went on without:', error)

/**
 * Runs `work`; when it fails, takes back the steps it noted, the last first, and tidies up after them when it does not.
 * A conflict it met is how it ended.
 */
async function allOrNothing<T extends AgentInstallResult | AgentRemovalResult>(
  work: (steps: Step[]) => Promise<T>,
): Promise<T | Extract<AgentInstallResult, { state: 'conflict' }>> {
  const steps: Step[] = []
  let result: T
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

/** Where an agent keeps its things. */
interface Places {
  config: string
  skills: string
  /** The folder it makes while it reads its configuration and saves it, if it does, and waits for while another has it. */
  lock?: string
}

/** Where `client` keeps its things: in the folder its own variable names, else in the home folder. */
function placesOf(client: AgentClient, home: string, env: AgentInstallation['env']): Places {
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
      const config = existsSync(early) ? early : join(named ?? home, '.claude.json')
      return { config, skills: join(folder, 'skills'), lock: `${config}.lock` }
    }
  }
}

/** Turns a failed look through a link that leads nowhere into undefined, too. */
const missing = (error: unknown) => (codeOf(error) === 'ELOOP' ? undefined : absent(error))

/** Where `path` really is, every link on the way followed; one not there yet is where it would be made. */
async function real(path: string): Promise<string> {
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

/** The files of skill `folder`, by their paths in it. An empty folder is never part of an install. */
async function filesOf(folder: string, installed = false): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  const parents = installed && new Set(entries.map((entry) => entry.parentPath))
  return entries
    .filter((entry) => !entry.isDirectory() || (parents && !parents.has(join(entry.parentPath, entry.name))))
    .filter((entry) => !entry.isFile() || entry.name !== '.DS_Store')
    .map((entry) => {
      const path = relative(folder, join(entry.parentPath, entry.name))
      // No skill the app ships holds a link, so one is the person's: it goes by a name that no file has.
      return entry.isFile() ? path : `${path}/`
    })
    .filter((path) => path !== MARK)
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
async function isAsPut(folder: string, shipped?: string): Promise<boolean> {
  const mark = join(folder, MARK)
  // Removal needs the install's own mark. A copy the person put there may match what the app ships too.
  if (!shipped && !(await lstat(mark).catch(absent))?.isFile()) return false
  const marks = [shipped, await readFile(mark, 'utf8').catch(absent)]
  const files = await filesOf(folder, true)
  const names = namesOf(files)
  return marks.some((mark) => mark?.startsWith(names)) && marks.includes(await markOf(folder, files))
}

/**
 * Puts the app's skill `source` at `folder`, made beside it and moved there so that it is never found in part, in place of
 * one that is as the app put it. False for one the person changed, which stays.
 */
async function putSkill(source: string, folder: string, steps: Step[]): Promise<boolean> {
  // Among the skills: what their folder is in may be another drive, or not the person's to write. What an install cut off
  // leaves there no agent takes for one, as Codex looks in no hidden folder and Claude Code no deeper than the first.
  const beside = temporaryIn(dirname(folder))
  const fresh = join(beside, 'new')
  const replaced = join(beside, 'old')
  await permitted(dirname(folder), () => mkdir(beside))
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
 * Puts the app's skills `names`, from `source`, in `folder`, one that is a link where it leads; answers those the person
 * changed, which stay.
 */
async function putSkills(source: string, names: readonly string[], folder: string, steps: Step[]): Promise<string[]> {
  await permitted(folder, () => makeFolder(folder, steps))
  const skills: { name: string; path: string }[] = []
  for (const name of names) skills.push({ name, path: await permitted(folder, () => real(join(folder, name))) })
  // All of it before the first is made: from then on, what is there is this install's own.
  for (const at of new Set(skills.map(({ path }) => dirname(path)))) await clearLeftovers(at).catch(failed)
  const kept: string[] = []
  for (const { name, path } of skills) if (!(await permitted(path, () => putSkill(join(source, name), path, steps)))) kept.push(name)
  return kept
}

/** Move only marked, unchanged skills aside until the configuration is in place. Never remove through a link. */
async function removeSkills(folder: string, steps: Step[]): Promise<string[]> {
  const kept: string[] = []
  if ((await real(folder)) !== folder) throw new Conflict('link', folder)
  for (const name of AGENT_SKILLS) {
    const skill = join(folder, name)
    const there = await lstat(skill).catch(absent)
    if (!there) continue
    if (!there.isDirectory() || !(await isAsPut(skill))) {
      kept.push(name)
      continue
    }
    const beside = temporaryIn(folder)
    const moved = join(beside, 'old')
    await mkdir(beside)
    steps.push({ undo: () => rmdir(beside), done: () => remove(beside) })
    if (realpathSync.native(folder) !== folder) throw new Conflict('busy', folder)
    await rename(skill, moved)
    steps.push({ undo: () => rename(moved, skill) })
    // An editor could have saved, or a link taken its place, between checking and moving it.
    if (!(await lstat(moved)).isDirectory() || !(await isAsPut(moved))) throw new Conflict('busy', skill)
  }
  return kept
}

/** Puts the app's skill `name`, from `source`, in `folder`, which the person picked, for an agent they set up by hand. */
export async function saveSkill(source: string, name: string, folder: string): Promise<AgentInstallResult> {
  // The page names it, and another name could lead out of both folders.
  if (!AGENT_SKILLS.some((skill) => skill === name)) throw new Error('expected a skill the app ships')
  return allOrNothing(async (steps) => ({ state: 'installed', kept: await putSkills(source, [name], folder, steps) }))
}

/** Configuration `file` as it is, empty when there is none yet. */
async function read(file: string, writing = true): Promise<Buffer> {
  const bytes = await readFile(file).catch(absent)
  if (!bytes) return Buffer.alloc(0)
  // It is edited as text, and bytes that are none would come back as others.
  if (!isUtf8(bytes)) throw new Conflict('unreadable', file)
  // The rename that writes it would get past a file made read-only.
  if (writing) await access(file, constants.W_OK)
  return bytes
}

/** The copy of `config` there is, or, when one is `needed`, the one to make; a conflict where it could not be. */
async function copyOf(config: string, needed: boolean): Promise<AgentPlan['copy']> {
  const path = `${config}.before-picreation`
  const there = await stat(path).catch(missing)
  if (there?.isFile()) return { path, since: there.mtime }
  if (!needed) return undefined
  if (there) throw new Conflict('denied', path)
  // A link that leads nowhere is the person's all the same.
  await real(path)
  return { path }
}

/** A copy that an install makes of a configuration before it changes that, and whether it has. */
interface Copy {
  path: string
  made: boolean
}

/** Moves the copy written at `temporary` to its place: only ever over one that this install made. */
function placeCopy(temporary: string, copy: Copy): void {
  if (copy.made) return renameSync(temporary, copy.path)
  try {
    // Unlike a rename, this replaces nothing, nor does it follow a link there.
    linkSync(temporary, copy.path)
  } catch (error) {
    // Not there when the person was asked: asked again, they are told of it.
    throw codeOf(error) === 'EEXIST' ? new Conflict('busy', copy.path) : error
  }
  copy.made = true
}

/** Makes `lock`, once whoever has it lets go of it; false when it stays, as a program that was cut off leaves it, or may not be made. */
async function take(lock: string): Promise<boolean> {
  for (let tries = 0; tries < LOCK_TRIES; tries++) {
    const error: unknown = await mkdir(lock).catch((reason: unknown) => reason)
    if (error === undefined) return true
    if (codeOf(error) !== 'EEXIST') return false
    await delay(LOCK_PAUSE_MS)
  }
  return false
}

/** Does `work` holding `lock`, if the agent has one and the app gets it: without, the agent may save in between. */
async function holding<T>(lock: string | undefined, work: () => Promise<T>): Promise<T> {
  const held = lock !== undefined && (await take(lock))
  try {
    return await work()
  } finally {
    if (held) await rmdir(lock).catch(failed)
  }
}

/**
 * Writes configuration `file`, which `link` leads to, as `edit` makes it of what it holds, and answers that; undefined, with
 * the file left alone, when it was saved meanwhile. What it held is kept as `copy` first, if that is given.
 */
async function writeOnce<T extends { text: string }>(
  link: string,
  file: string,
  copy: Copy | undefined,
  edit: (current: string) => T,
): Promise<T | undefined> {
  // The person agreed to this file: a link put in its place since would be lost, and its own file not agreed to.
  if ((await real(link)) !== file) throw new Conflict('busy', file)
  const current = await read(file)
  const edited = edit(current.toString())
  const temporary = temporaryIn(dirname(file))
  const copied = temporaryIn(dirname(file))
  let placed = false
  try {
    // For the person alone to read, as the agents write it: it holds a token.
    await writeFile(temporary, edited.text, { mode: 0o600, flush: true })
    // As private: what it holds of other servers may be tokens too.
    if (copy) await writeFile(copied, current, { mode: 0o600, flush: true })
    // Synchronous, so that only a save in the instant between the two could be missed.
    const there = existsSync(file)
    if (there && (!existsSync(link) || realpathSync.native(link) !== file)) throw new Conflict('busy', file)
    if (!current.equals(there ? readFileSync(file) : Buffer.alloc(0))) return undefined
    if (copy) placeCopy(copied, copy)
    renameSync(temporary, file)
    placed = true
    return edited
  } finally {
    if (!placed) await rm(temporary, { force: true }).catch(failed)
    if (copy) await rm(copied, { force: true }).catch(failed)
  }
}

/** Whether configuration `file` still holds `token` once an agent that was about to save it has. */
async function stays(file: string, token: string): Promise<boolean> {
  await delay(SAVING_MS)
  // It was written: that it cannot be looked at again is no reason to take it back.
  const text = await readFile(file, 'utf8').catch(failed)
  return typeof text !== 'string' || text.includes(token)
}

/** Writes configuration `file` as `edit` makes it, `token` in it, until that stays, and `copy` before; answers the token it replaced. */
async function writeConfig(
  { config, lock }: Places,
  file: string,
  copy: Copy | undefined,
  edit: (current: string) => Edited,
  token: string,
): Promise<string | undefined> {
  for (let tries = 0; tries < TRIES; tries++) {
    const edited = await holding(lock, () => writeOnce(config, file, copy, edit))
    if (edited && (await stays(file, token))) return edited.replaced
  }
  throw new Conflict('busy', file)
}

/** Installs PiCreation into `client`, or renews what an install before put there. */
export async function installAgent(installation: AgentInstallation): Promise<AgentInstallResult> {
  const { client, home, env, skillSource } = installation
  const edit = client === 'codex' ? codexConfig : claudeConfig
  return allOrNothing(async (steps) => {
    const places = placesOf(client, home, env)
    const config = await permitted(places.config, () => real(places.config))
    const skills = await permitted(places.skills, () => real(places.skills))
    // What stops the install is better said now than after the person agreed to it.
    const current = await permitted(config, () => read(config))
    const { added } = edit(config, current.toString(), { url: '', token: '' })
    const kept = await permitted(config, () => copyOf(config, added && current.length > 0))
    const plan = { config, found: existsSync(config), copy: kept, skills, count: AGENT_SKILLS.length }
    if (!(await installation.confirm(plan))) return { state: 'cancelled' }

    await clearLeftovers(dirname(config)).catch(failed)
    const keptSkills = await putSkills(skillSource, AGENT_SKILLS, skills, steps)
    const { undo, done, ...connection } = await installation.connect(config)
    steps.push({ undo })
    const connected = (current: string) => edit(config, current, connection)
    // One there already is from before the app added a connection, which a later install must not lose.
    const copy = kept && !kept.since ? { path: kept.path, made: false } : undefined
    steps.push({ undo: async () => copy?.made && remove(copy.path) })
    const replaced = await permitted(config, () => writeConfig(places, config, copy, connected, connection.token))
    // All is in place: a token before it that goes on working is no reason to take that back, but one to say so.
    try {
      await done(replaced)
    } catch (error) {
      failed(error)
      return { state: 'installed', kept: keptSkills, unrevoked: true }
    }
    return { state: 'installed', kept: keptSkills }
  })
}

/** A token can still be revoked by the file it was made for when the file cannot be read. */
export async function agentConfigPath({ client, home, env }: AgentLocation): Promise<string> {
  const link = placesOf(client, home, env).config
  return permitted(link, () => real(link))
}

/** Looks without creating either the configuration or a copy of it. */
export async function inspectAgent(location: AgentLocation): Promise<AgentInspection> {
  const config = await agentConfigPath(location)
  return permitted(config, async () => {
    const { removed: found } = withoutAgent(location.client, config, (await read(config, false)).toString())
    const backup = (await copyOf(config, false))?.path
    return { config, found, ...(backup && { backup }) }
  })
}

/** Takes out the local connection, never restoring over later edits from the copy or backing up a token. */
export async function removeAgent(removal: Removal): Promise<AgentRemovalResult> {
  return allOrNothing(async (steps) => {
    const { client, home, env } = removal
    const plan = await inspectAgent(removal)
    const { config } = plan
    const { skills } = placesOf(client, home, env)
    if (!(await removal.confirm({ ...plan, skills }))) return { state: 'cancelled' }

    const kept = removal.skills ? await permitted(skills, () => removeSkills(skills, steps)) : []
    if (plan.found) {
      const places = placesOf(client, home, env)
      const edit = (current: string) => {
        const edited = withoutAgent(client, config, current)
        if (!edited.removed) throw new Conflict('busy', config)
        return edited
      }
      const written = await permitted(config, () => holding(places.lock, () => writeOnce(places.config, config, undefined, edit)))
      if (!written) throw new Conflict('busy', config)
      await delay(SAVING_MS)
    }
    // The agent may have saved its old configuration over ours, or made a new one while the person decided.
    const after = await inspectAgent(removal).catch((error: unknown) => {
      // Only a successful write can have taken the entry out without our knowing whether the change held.
      throw plan.found ? new Conflict('unconfirmed', config) : error
    })
    if (after.config !== config) throw new Conflict(plan.found ? 'unconfirmed' : 'busy', config)
    if (after.found) throw new Conflict('busy', config)
    const result = { state: 'removed' as const, kept, ...(after.backup && { backup: after.backup }) }
    try {
      await removal.revoke(config)
    } catch {
      return { ...result, unrevoked: true }
    }
    return result
  })
}
