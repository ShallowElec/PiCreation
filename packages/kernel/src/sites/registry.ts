/**
 * The model sites in force: the site files the enabled plugins list under `contributes.sites`, read each time the
 * contributions index changes, and the offers the kernel made from them. A site is kept only when its plugin's `net`
 * capability allows its hosts, subdomains included, since every request and download of the site goes to them. A download names an offer's files by id, so
 * an offer is kept until it is downloaded from or goes stale. A site whose rule has `hook` makes its offers in its
 * plugin's process (`siteHook`).
 */
import { readFile } from 'node:fs/promises'
import { allowsHost, readSite, type Site } from '@picreation/plugin-api'
import type { Contributions } from '../contributions'
import type { InvokeOptions } from '../pluginHost'
import type { HookCall, KitOffer } from './kit'

/** A site's rule and the plugin it comes from, whose credential signs its requests in. */
export interface SiteEntry {
  plugin: string
  rule: Site
}

/** How long, in ms, a site's hook has to make an offer: a page waits for it, and a hook only maps answers it already has. */
const HOOK_MS = 10_000

/** How long, in ms, an offer can be downloaded from; past that the page is read again, as the site may have changed. */
const OFFER_MS = 60 * 60 * 1000
/** The most offers kept, the oldest dropped first, so pages left open cannot fill the kernel's memory. */
const MAX_OFFERS = 200

export class SiteRegistry {
  readonly #log: (problem: string) => void
  readonly #now: () => number
  #latest: Promise<SiteEntry[]> | undefined
  #first!: (sites: Promise<SiteEntry[]>) => void
  readonly #firstRead = new Promise<SiteEntry[]>((resolve) => (this.#first = resolve))
  /** In the order kept, so the first is the oldest. */
  readonly #offers = new Map<string, { offer: KitOffer; at: number }>()

  /** `log` hears of each site file or site left out, and why. */
  constructor(log: (problem: string) => void, now: () => number = Date.now) {
    this.#log = log
    this.#now = now
  }

  /** The sites last read. Before the first read it waits for that one, so a call made while the plugins load finds them. */
  sites(): Promise<SiteEntry[]> {
    return this.#latest ?? this.#firstRead
  }

  /** Reads the site files of the plugins turned on, in index order; of two sites with one id, the first is kept. */
  read(index: Pick<Contributions, 'list' | 'fileOf' | 'capabilitiesOf'>): void {
    const declared = index.list('sites', { enabled: true }).map(({ plugin, data }) => ({ plugin, file: data.file }))
    const reading = Promise.all(
      declared.map(async ({ plugin, file }) => ({ plugin, file, read: await parse(await index.fileOf(plugin, file)) })),
    ).then((files) => {
      const sites: SiteEntry[] = []
      for (const { plugin, file, read } of files) {
        const taken = typeof read === 'string' ? undefined : sites.find((s) => s.rule.id === read.id)
        const allowed = index.capabilitiesOf(plugin).net?.hosts ?? []
        const beyond = typeof read === 'string' ? [] : read.hosts.filter((h) => !allowsHost(allowed, `*.${h}`))
        if (typeof read === 'string') this.#log(`${plugin}: ${file}: ${read}`)
        else if (beyond.length)
          this.#log(`${plugin}: ${file}: site ${read.id} is on ${beyond.join(', ')}, which the plugin’s net capability does not allow`)
        else if (taken) this.#log(`${plugin}: ${file}: site ${read.id} is already declared by ${taken.plugin}`)
        else sites.push({ plugin, rule: read })
      }
      return sites
    })
    this.#latest = reading
    this.#first(reading)
  }

  /** Keeps an offer to download from by its id. */
  keep(offer: KitOffer): void {
    this.#drop()
    this.#offers.set(offer.id, { offer, at: this.#now() })
    const [oldest] = this.#offers.keys()
    if (oldest !== undefined && this.#offers.size > MAX_OFFERS) this.#offers.delete(oldest)
  }

  /** The offer kept under `id`; undefined once it is stale or was dropped for newer ones. */
  offer(id: string): KitOffer | undefined {
    this.#drop()
    return this.#offers.get(id)?.offer
  }

  #drop(): void {
    const stale = this.#now() - OFFER_MS
    for (const [id, { at }] of this.#offers) {
      if (at > stale) break
      this.#offers.delete(id)
    }
  }
}

/**
 * The code hook of `entry`'s site, called in its plugin's process through `invoke` (PluginManager's); undefined for a
 * site without one. It gets what the kit gives it, the answers, the page and the rule's draft, never the site's
 * cookies or token. One that fails, or does not answer within HOOK_MS, makes no offer, and `log` hears why.
 */
export function siteHook(
  { plugin, rule }: SiteEntry,
  invoke: (plugin: string, target: string, method: string, args: unknown[], options: InvokeOptions) => Promise<unknown>,
  log: (problem: string) => void,
): HookCall | undefined {
  if (!rule.hook) return undefined
  return async (...args) => {
    try {
      return await invoke(plugin, `site:${rule.id}`, 'offer', args, { timeoutMs: HOOK_MS })
    } catch (error) {
      log(`site ${rule.id}: the hook made no offer: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}

/** A site file's rule, or why it cannot be used: one plugin's broken file leaves the other sites working. */
async function parse(path: string | undefined): Promise<Site | string> {
  if (path === undefined) return 'not a file inside the plugin’s folder'
  let json: unknown
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    // The parser's message quotes the file, and the log reaches pages and remote clients.
    return error instanceof SyntaxError ? 'not valid JSON' : String(error)
  }
  const read = readSite(json)
  return read.ok ? read.site : read.reason
}
