/**
 * Where projects live and what the app remembers between launches: the last project and the defaults for new
 * pictures. Everything is under one home folder, which tests point somewhere temporary with PICREATION_HOME.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Settings } from '../shared/api'
import { writeAtomic } from './project'

export const settingsSchema = z.object({
  model: z.string(),
  tier: z.string(),
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
  count: z.int().min(1).max(4),
})
const prefsSchema = z.object({ lastProject: z.string().optional(), settings: settingsSchema.optional() })
export type Prefs = z.infer<typeof prefsSchema>

export const NEW_PROJECT = '未命名项目'

export class Workspace {
  /** Holds the projects made from the app. */
  readonly projects: string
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

  /** A folder name for a new project that no project uses yet: 未命名项目, 未命名项目 2, … */
  async freeName(): Promise<string> {
    const taken = new Set(
      await readdir(this.projects).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      }),
    )
    for (let n = 1; ; n++) {
      const name = n === 1 ? NEW_PROJECT : `${NEW_PROJECT} ${n}`
      if (!taken.has(name)) return name
    }
  }

  dirOf(name: string): string {
    return join(this.projects, name)
  }
}

/** Defaults for new pictures when the user has not chosen any, from the first model the backend offers. */
export function defaultSettings(models: { id: string; tiers: string[] }[]): Settings {
  const model = models[0]
  return {
    model: model?.id ?? '',
    tier: model?.tiers.includes('high') ? 'high' : (model?.tiers[0] ?? ''),
    width: 1024,
    height: 768,
    count: 1,
  }
}
