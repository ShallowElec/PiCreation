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
import { access, constants, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { AGENT_SKILLS, type AgentClient, type AgentInstallResult } from '../shared/shell'
import { claudeConfig, codexConfig, Conflict, type Connection } from './agentConfig'

/** The file in an installed skill with the hash of the others as the app put them, which tells whether they changed since. */
const MARK = '.picreation'

/** What is in a skill's folder without the person having changed the skill: the mark, and Finder's notes on a folder it showed. */
const UNCOUNTED: ReadonlySet<string> = new Set([MARK, '.DS_Store'])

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

/**
 * Runs `work`; when it fails, takes back the steps it noted, the last first, and tidies up after them when it does not.
 * A conflict it met is how it ended.
 */
async function allOrNothing(work: (steps: Step[]) => Promise<AgentInstallResult>): Promise<AgentInstallResult> {
  const steps: Step[] = []
  // One that fails is no reason to leave the others.
  const failed = (error: unknown) => console.error('[agent install] could not clean up:', error)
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

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** A hash of what skill `folder` holds; undefined when there is no such folder. */
async function contentsOf(folder: string): Promise<string | undefined> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(absent)
  if (!entries) return undefined
  const files = entries
    .filter((entry) => !entry.isDirectory() && !UNCOUNTED.has(entry.name))
    .map(async (entry) => {
      const path = join(entry.parentPath, entry.name)
      // No skill the app ships holds a link, so one is the person's, and counts wherever it leads.
      return [relative(folder, path), entry.isFile() ? sha256(await readFile(path)) : null]
    })
  return sha256(JSON.stringify((await Promise.all(files)).sort()))
}

/**
 * Puts the app's skill `source` at `folder`, renamed there so that it is never found in part, in place of one that is as
 * the app put it. False for one the person changed, which stays.
 */
async function putSkill(source: string, folder: string, steps: Step[]): Promise<boolean> {
  const beside = join(dirname(folder), `.${basename(folder)}.${randomUUID()}`)
  const fresh = `${beside}.new`
  const replaced = `${beside}.old`
  try {
    await cp(source, fresh, { recursive: true })
    const shipped = (await contentsOf(fresh))!
    await writeFile(join(fresh, MARK), shipped)
    // Read last, right before it is moved, so that no change the person made until now is missed.
    const there = await contentsOf(folder)
    if (there !== undefined) {
      if (there !== shipped && there !== (await readFile(join(folder, MARK), 'utf8').catch(absent))) return false
      await rename(folder, replaced)
      steps.push({ undo: () => rename(replaced, folder), done: () => rm(replaced, { recursive: true, force: true }) })
    }
    await rename(fresh, folder)
    steps.push({ undo: () => rm(folder, { recursive: true, force: true }) })
    return true
  } finally {
    await rm(fresh, { recursive: true, force: true })
  }
}

/** Puts the app's skills `names`, from `source`, in `folder`; answers those the person changed, which stay. */
async function putSkills(source: string, names: readonly string[], folder: string, steps: Step[]): Promise<string[]> {
  const kept: string[] = []
  await permitted(folder, async () => {
    await makeFolder(folder, steps)
    for (const name of names) if (!(await putSkill(join(source, name), await real(join(folder, name)), steps))) kept.push(name)
  })
  return kept
}

/** Puts the app's skill `name`, from `source`, in `folder`, which the person picked, for an agent they set up by hand. */
export async function saveSkill(source: string, name: string, folder: string): Promise<AgentInstallResult> {
  // The page names it, and another name could lead out of both folders.
  if (!AGENT_SKILLS.some((skill) => skill === name)) throw new Error('expected a skill the app ships')
  return allOrNothing(async (steps) => ({ state: 'installed', kept: await putSkills(source, [name], folder, steps) }))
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
  const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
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

    const kept = await putSkills(skillSource, AGENT_SKILLS, skills, steps)
    const { undo, done, ...connection } = await installation.connect(config)
    steps.push({ undo, done })
    await permitted(config, () => writeConfig(places.config, config, (current) => edit(config, current, connection)))
    return { state: 'installed', kept }
  })
}
