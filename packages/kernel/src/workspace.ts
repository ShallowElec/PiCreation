/**
 * Where projects live and what the app remembers between launches: the last project and the defaults for new
 * pictures. Everything is under one home folder, which tests point somewhere temporary with PICREATION_HOME.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Install } from './shared/api'
import { netSchema, preferencesSchema, settingsSchema, updatePolicySchema, withPreferences, type PreferencesPatch } from './shared/prefs'
import { writeAtomic } from './project'

/** What is a person's own (see `PersonStore`): the owner's at the top of the file, anyone else's under `people`. */
export const personSchema = z.object({
  lastProject: z.string().optional(),
  /** The projects opened last, most recent first; see projects.ts. */
  recentProjects: z.array(z.string()).optional(),
  /** What each of `recentProjects` is called, by folder, as last read: one that is gone can no longer say. */
  projectNames: z.record(z.string(), z.string()).optional(),
  /** The defaults for new pictures the person chose; those not chosen are the app's (`defaultSettings`). */
  settings: settingsSchema.partial().optional(),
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
export type PersonPatch = Omit<Partial<Person>, 'preferences' | 'favourites'> & {
  preferences?: PreferencesPatch
  /** Project kernels only see a snapshot. Apply edits, including renames, to the gateway's latest list. */
  favourites?: { ids: string[]; on: boolean } | { rename: [string, string][] }
}

function editStars(before: string[] = [], change: NonNullable<PersonPatch['favourites']>): string[] {
  if ('rename' in change) {
    const names = new Map(change.rename)
    return [...new Set(before.map((id) => names.get(id) ?? id))]
  }
  const stars = new Set(before)
  for (const id of change.ids) {
    if (change.on) stars.add(id)
    else stars.delete(id)
  }
  return [...stars]
}

/**
 * `person` with what `patch` names, of the preferences and the defaults for new pictures only the keys it has, as another
 * page may have changed the rest.
 */
export const patched = (person: Person, { preferences, settings, favourites, ...patch }: PersonPatch): Person => ({
  ...person,
  ...patch,
  ...(favourites && { favourites: editStars(person.favourites, favourites) }),
  ...(settings ? { settings: { ...person.settings, ...settings } } : {}),
  ...(preferences ? { preferences: withPreferences(person.preferences ?? {}, preferences) } : {}),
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
  /** The app's own projects folder, where they go until the person chooses another; the only one the app makes. */
  readonly own: string
  readonly #prefsFile: string
  #saving: Promise<void> = Promise.resolve()

  constructor(projects: string, prefsFile: string) {
    this.projects = projects
    this.own = projects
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
   * The projects folder of the person whose state is `person`: for a person on a server the one they chose, else the one
   * in their own folder `root`, where the gateway makes their new projects; else this kernel's, which is the one its
   * person chose while that is there. A server's kernel has its project owner's as its own, which is no one else's to
   * make projects in.
   */
  projectsOf(person: Pick<Person, 'projects'>, root: string | undefined): string {
    return root === undefined ? this.projects : (person.projects ?? this.ownOf(root))
  }

  /** The app's own projects folder for that person, which their projects go into until they choose another. */
  ownOf(root: string | undefined): string {
    return root === undefined ? this.own : join(root, 'projects')
  }

  dirOf(name: string): string {
    return join(this.projects, name)
  }
}
