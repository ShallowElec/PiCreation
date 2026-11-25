/**
 * The mirror rules in force: the files the enabled plugins list under `contributes.mirrors`, read and combined each time
 * the contributions index changes.
 */
import { readFile } from 'node:fs/promises'
import { mirrorsFileSchema, type MirrorsFile } from '@picreation/plugin-api'
import type { Contributions } from '../contributions'
import { compile, type MirrorRules } from './mirrors'

export class RuleFiles {
  readonly #log: (problem: string) => void
  #latest: Promise<MirrorRules> | undefined
  #first!: (rules: Promise<MirrorRules>) => void
  readonly #firstRead = new Promise<MirrorRules>((resolve) => (this.#first = resolve))

  /** `log` hears of each file or rule left out, and why. */
  constructor(log: (problem: string) => void) {
    this.#log = log
  }

  /**
   * The rules last read. Before the first read it waits for that one: the queue resumes its downloads before the plugins
   * are found, and a download started without the rules would stay on the origin to its end.
   */
  rules(): Promise<MirrorRules> {
    return this.#latest ?? this.#firstRead
  }

  /** Reads the files of the plugins turned on, in index order, and makes their rules the ones in force. */
  read(index: Pick<Contributions, 'list' | 'fileOf'>): void {
    const declared = index
      .list('mirrors', { enabled: true })
      .map(({ plugin, data }) => ({ plugin, file: data.file, path: index.fileOf(plugin, data.file) }))
    const reading = Promise.all(declared.map(async ({ plugin, file, path }) => ({ plugin, file, read: await parse(path) }))).then(
      (files) => {
        const problems: string[] = []
        const parsed: { plugin: string; file: MirrorsFile }[] = []
        for (const { plugin, file, read } of files) {
          if (typeof read === 'string') problems.push(`${plugin}: ${file}: ${read}`)
          else parsed.push({ plugin, file: read })
        }
        const rules = compile(parsed)
        rules.problems.unshift(...problems)
        for (const problem of rules.problems) this.#log(problem)
        return rules
      },
    )
    this.#latest = reading
    this.#first(reading)
  }
}

/** A mirrors file's rules, or why it cannot be used: one plugin's broken file leaves the others' rules in force. */
async function parse(path: string | undefined): Promise<MirrorsFile | string> {
  if (path === undefined) return 'the plugin’s folder is not known'
  try {
    const result = mirrorsFileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    return result.success ? result.data : result.error.message
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
