/**
 * Where projects live and what the app remembers between launches: the last project and the defaults for new
 * pictures. Everything is under one home folder, which tests point somewhere temporary with PICREATION_HOME.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Install } from './shared/api'
import { netSchema, preferencesSchema, settingsSchema, updatePolicySchema } from './shared/prefs'
import { writeAtomic } from './project'

/** What is a person's own (see `PersonStore`): the owner's at the top of the file, anyone else's under `people`. */
export const personSchema = z.object({
  lastProject: z.string().optional(),
  /** The projects opened last, most recent first; see projects.ts. */
  recentProjects: z.array(z.string()).optional(),
  settings: settingsSchema.optional(),
  /** The backend each model runs on, as the person chose it, by model id. */
  runsOn: z.record(z.string(), z.string()).optional(),
  // Partial, so preferences saved before a new one existed still load; the defaults fill the rest. A minimap saved as
  // on or off, from before it could fold itself away, reads as auto. The machine's preferences are read here only to
  // be moved to `machine`, where older apps did not keep them.
  preferences: preferencesSchema
    .partial()
    .extend({ minimap: preferencesSchema.shape.minimap.catch('auto').optional() })
    .optional(),
  /** Where new projects go, when the user moved them from the default. */
  projects: z.string().optional(),
  /**
   * The models a person of a server starred in the 模型库, by id, which no one else sees. A single-user app keeps its
   * one person's stars with its library's marks instead (`ModelLibrary.favourite`).
   */
  favourites: z.array(z.string()).optional(),
})
export type Person = z.infer<typeof personSchema>

/** `person` with what `patch` names, of the preferences only the keys it has, as another page may have changed the rest. */
export const patched = (person: Person, patch: Partial<Person>): Person => ({
  ...person,
  ...patch,
  ...(patch.preferences ? { preferences: { ...person.preferences, ...patch.preferences } } : {}),
})

const prefsSchema = personSchema.extend({
  /** The local owner opted into the personal Colab CLI. No account secrets belong here. */
  colab: z
    .object({ name: z.string().min(1).max(80) })
    .nullable()
    .optional(),
  /** How each backend that is not left to `notify` takes newer engine builds, by backend id. */
  engineUpdates: z.record(z.string(), updatePolicySchema).optional(),
  /** The preferences that are the machine's, not a person's, though every person's page shows them among theirs. */
  machine: preferencesSchema.pick({ remoteMachines: true, pluginsNoticed: true }).partial().optional(),
  /** The people a server's gateway names, by account, besides the owner. */
  people: z.record(z.string(), personSchema).optional(),
  /** Plugins the user turned off, by id. */
  disabledPlugins: z.array(z.string()).optional(),
  /** Each plugin's settings, by plugin id. */
  plugins: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** How downloads reach the network. */
  net: netSchema.optional(),
  /** The app versions run here and the project format each wrote, the newest last; see `recordInstall`. */
  installs: z.array(z.object({ version: z.string(), format: z.int().positive(), at: z.number() })).optional(),
})
export type Prefs = z.infer<typeof prefsSchema>

/** `prefs` with the machine's preferences, which older apps kept among the owner's, moved to `machine`. */
function machineMoved(prefs: Prefs): Prefs {
  const { remoteMachines, pluginsNoticed, ...own } = prefs.preferences ?? {}
  if (remoteMachines === undefined && pluginsNoticed === undefined) return prefs
  const moved = { ...(remoteMachines === undefined ? {} : { remoteMachines }), ...(pluginsNoticed === undefined ? {} : { pluginsNoticed }) }
  return { ...prefs, preferences: own, machine: { ...moved, ...prefs.machine } }
}

export const NEW_PROJECT = '未命名项目'

/** A name a new project is given, `未命名项目` or `未命名项目 2`…, which renaming the project replaces. */
export const UNTITLED = new RegExp(`^${NEW_PROJECT}( \\d+)?$`)

/** How many app versions `installs` remembers. */
const INSTALLS_KEPT = 10

/**
 * `installs` with `install` as the newest, once per version. The update metadata does not say which project format a
 * version wrote, and going back to one needs it.
 */
export function recordInstall(installs: Install[], install: Install): Install[] {
  return [...installs.filter((i) => i.version !== install.version), install].slice(-INSTALLS_KEPT)
}

export class Workspace {
  /** Holds the projects made from the app. */
  projects: string
  readonly #prefsFile: string
  #saving: Promise<void> = Promise.resolve()

  constructor(projects: string, prefsFile: string) {
    this.projects = projects
    this.#prefsFile = prefsFile
  }

  /** Preferences only save the user some clicks, so damaged ones are reported and the app starts without them. */
  async prefs(): Promise<Prefs> {
    let text: string
    try {
      text = await readFile(this.#prefsFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    const parsed = z
      .string()
      .transform((s, ctx) => {
        try {
          return JSON.parse(s) as unknown
        } catch {
          ctx.addIssue({ code: 'custom', message: 'not JSON' })
          return z.NEVER
        }
      })
      .pipe(prefsSchema)
      .safeParse(text)
    if (parsed.success) return machineMoved(parsed.data)
    console.warn(`[prefs] ignoring ${this.#prefsFile}: ${parsed.error.message}`)
    return {}
  }

  /** Saves one at a time and through a temporary file, so the file on disk is always one whole save. */
  savePrefs(prefs: Prefs): Promise<void> {
    const saved = this.#saving.then(() => writeAtomic(this.#prefsFile, JSON.stringify(prefs, null, 2)))
    this.#saving = saved.catch(() => undefined)
    return saved
  }

  /**
   * The projects folder of the person whose state is `person`: the one they chose, else, for a person on a server, the
   * one in their own folder `root`, where the gateway makes their new projects, else this kernel's. A server's kernel
   * has its project owner's as its own, which is no one else's to make projects in.
   */
  projectsOf(person: Pick<Person, 'projects'>, root: string | undefined): string {
    return person.projects ?? (root === undefined ? this.projects : join(root, 'projects'))
  }

  /**
   * A folder name in `folder`, the projects folder unless given, that nothing uses yet: `base`, `base 2`, … A name only a
   * letter's case apart from one in use counts as used: the file systems macOS and Windows use by default, and exFAT
   * drives, take the two for one name.
   */
  async freeName(base: string, folder = this.projects): Promise<string> {
    const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const taken = new Set(names.map((name) => name.toLowerCase()))
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} ${n}`
      if (!taken.has(name.toLowerCase())) return name
    }
  }

  dirOf(name: string): string {
    return join(this.projects, name)
  }
}
