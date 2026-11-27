/**
 * The one index of what the app and its plugins contribute, by kind: the kernel's parts and the pages read every
 * declaration from here rather than from manifests.
 */
import { KINDS, type Capabilities, type Kind, type Manifest } from '@picreation/plugin-api'
import { fileInside } from './plugins'
import type { Contribution, ContributionsState } from './shared/api'

/** A found plugin's manifest and where it stands. */
export interface ContributionSource {
  manifest: Manifest
  builtIn: boolean
  /** Not turned off by the user. A plugin without host code counts too: it starts no process, but what it declares holds. */
  enabled: boolean
  /** The plugin's folder, against which the files its declarations name are read. */
  dir?: string
}

/** A declaration the index left out, and why. */
export interface ContributionProblem {
  plugin: string
  reason: string
}

export class Contributions {
  readonly #app: Manifest
  readonly #onChange: (state: ContributionsState) => void
  #entries: Contribution[]
  #dirs = new Map<string, string>()
  #capabilities = new Map<string, Capabilities>()

  /** `app` is the app's own manifest, indexed before every plugin, so no plugin can take an id it declares. */
  constructor(app: Manifest, onChange: (state: ContributionsState) => void) {
    this.#app = app
    this.#onChange = onChange
    this.#entries = this.#index([]).entries
  }

  /** Indexes the app and every found plugin, turned on or off, in this order, and tells of the result. */
  rebuild(plugins: ContributionSource[]): ContributionProblem[] {
    const { entries, problems } = this.#index(plugins)
    this.#entries = entries
    this.#dirs = new Map(plugins.flatMap(({ manifest, dir }) => (dir ? [[manifest.id, dir] as const] : [])))
    this.#capabilities = new Map(plugins.map(({ manifest }) => [manifest.id, manifest.capabilities ?? {}]))
    this.#onChange(this.state())
    return problems
  }

  #index(plugins: ContributionSource[]): { entries: Contribution[]; problems: ContributionProblem[] } {
    const entries: Contribution[] = []
    const problems: ContributionProblem[] = []
    // Runs store their backend by its bare id, and plugins need a component by its bare id, so one id of either can
    // belong to one enabled plugin only; the app comes first, so none can take one of its own.
    const owners = { backends: new Map<string, string>(), components: new Map<string, string>() }
    for (const { manifest, builtIn, enabled } of [{ manifest: this.#app, builtIn: true, enabled: true }, ...plugins]) {
      const { id: plugin, version, contributes } = manifest
      for (const kind of Object.keys(KINDS) as Kind[]) {
        const value = contributes?.[kind]
        if (value === undefined) continue
        // Each kind's entries take its own schema's value, which the manifest was checked against.
        const declared = (KINDS[kind].entries as (value: unknown) => { id: string; data: unknown }[])(value)
        for (const { id, data } of declared) {
          if ((kind === 'backends' || kind === 'components') && enabled) {
            const owner = owners[kind].get(id)
            if (owner) {
              problems.push({ plugin, reason: `${kind === 'backends' ? 'backend' : 'component'} ${id} is already declared by ${owner}` })
              continue
            }
            owners[kind].set(id, plugin)
          }
          entries.push({ plugin, version, enabled, builtIn, kind, id, data } as Contribution)
        }
      }
    }
    return { entries, problems }
  }

  /** The entries of one kind, in index order; with `enabled`, only those of plugins turned on (or off). */
  list<K extends Kind>(kind: K, options: { enabled?: boolean } = {}): Contribution<K>[] {
    return this.#entries.filter(
      (e): e is Contribution<K> => e.kind === kind && (options.enabled === undefined || e.enabled === options.enabled),
    )
  }

  get<K extends Kind>(kind: K, plugin: string, id: string): Contribution<K> | undefined {
    return this.list(kind).find((e) => e.plugin === plugin && e.id === id)
  }

  /**
   * The real path of a file that a plugin's declaration names. Undefined when it is missing, when a link takes it outside
   * the plugin's folder, or for a plugin whose folder is not known, such as the app.
   */
  async fileOf(plugin: string, file: string): Promise<string | undefined> {
    const dir = this.#dirs.get(plugin)
    return dir === undefined ? undefined : fileInside(dir, file)
  }

  /** What a plugin's manifest declares it needs; none for a plugin not found, such as the app. */
  capabilitiesOf(plugin: string): Capabilities {
    return this.#capabilities.get(plugin) ?? {}
  }

  state(): ContributionsState {
    return { entries: this.#entries }
  }
}
