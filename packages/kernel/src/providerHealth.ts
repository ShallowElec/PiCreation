/**
 * How the providers an agent wrote from a platform's docs are doing: each plugin's errors since its last request that
 * worked. A platform that changes its API breaks such a definition for good, so once REPAIR_AFTER requests in a row
 * failed the plugin shows as needing repair, with what the platform said, rather than failing run after run. Kept in
 * memory: a restart starts every count afresh, and so does a new version of the plugin.
 */

/** The failures in a row after which a plugin an agent wrote needs repair. */
export const REPAIR_AFTER = 3
/** How much of one error is kept: enough for what a platform says, not a page of HTML it answered with. */
const ERROR_LENGTH = 300

interface Failures {
  version: string
  count: number
  /** The last REPAIR_AFTER errors, oldest first. */
  errors: string[]
}

export class ProviderHealth {
  readonly #failures = new Map<string, Failures>()
  readonly #changed: () => void

  /** `changed` hears that whether a plugin needs repair, or the errors it shows, changed. */
  constructor(changed: () => void) {
    this.#changed = changed
  }

  /** A request to version `version` of plugin `plugin` worked, or failed with `error`. */
  record(plugin: string, version: string, error?: string): void {
    const was = this.failing(plugin, version)
    const last = this.#failures.get(plugin)
    if (error === undefined) this.#failures.delete(plugin)
    else {
      const before = last?.version === version ? last : { count: 0, errors: [] }
      const errors = [...before.errors, error.slice(0, ERROR_LENGTH)].slice(-REPAIR_AFTER)
      this.#failures.set(plugin, { version, count: before.count + 1, errors })
    }
    if (was || this.failing(plugin, version)) this.#changed()
  }

  /**
   * Forgets plugin `plugin`, once removed, so one installed again under its id starts afresh at any version. The
   * removal tells the pages of the plugins as they are.
   */
  forget(plugin: string): void {
    this.#failures.delete(plugin)
  }

  /** The last errors of version `version` of `plugin`, oldest first, once it needs repair; undefined while it does not. */
  failing(plugin: string, version: string): string[] | undefined {
    const failures = this.#failures.get(plugin)
    return failures?.version === version && failures.count >= REPAIR_AFTER ? failures.errors : undefined
  }
}
