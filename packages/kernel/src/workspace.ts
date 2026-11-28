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

const prefsSchema = z.object({
  lastProject: z.string().optional(),
  /** The projects opened last, most recent first; see projects.ts. */
  recentProjects: z.array(z.string()).optional(),
  settings: settingsSchema.optional(),
  /** The backend each model runs on, as the person chose it, by model id. */
  runsOn: z.record(z.string(), z.string()).optional(),
  /** The one backend once picked for every model, read only to give its models to it in `runsOn`. */
  backend: z.string().optional(),
  /** How each backend that is not left to `notify` takes newer engine builds, by backend id. */
  engineUpdates: z.record(z.string(), updatePolicySchema).optional(),
  // Partial, so preferences saved before a new one existed still load; the defaults fill the rest. A minimap saved as
  // on or off, from before it could fold itself away, reads as auto.
  preferences: preferencesSchema
    .partial()
    .extend({ minimap: preferencesSchema.shape.minimap.catch('auto').optional() })
    .optional(),
  /** Where new projects go, when the user moved them from the default. */
  projects: z.string().optional(),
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

export const NEW_PROJECT = '未命名项目'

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
    if (parsed.success) return parsed.data
    console.warn(`[prefs] ignoring ${this.#prefsFile}: ${parsed.error.message}`)
    return {}
  }

  /** Saves one at a time and through a temporary file, so the file on disk is always one whole save. */
  savePrefs(prefs: Prefs): Promise<void> {
    const saved = this.#saving.then(() => writeAtomic(this.#prefsFile, JSON.stringify(prefs, null, 2)))
    this.#saving = saved.catch(() => undefined)
    return saved
  }

  /** A folder name in the projects folder that nothing uses yet: `base`, `base 2`, … */
  async freeName(base: string): Promise<string> {
    const taken = new Set(
      await readdir(this.projects).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      }),
    )
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} ${n}`
      if (!taken.has(name)) return name
    }
  }

  dirOf(name: string): string {
    return join(this.projects, name)
  }
}
