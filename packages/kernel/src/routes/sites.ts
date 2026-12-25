/**
 * Model sites: what a page of one offers, and downloading it into the library; which model a file's hash is, which
 * downloaded models have a newer version (`sites/updates.ts`), and adopting the card and site of a model the user identified.
 * A shell or the browser extension fetches a site's requests with the user's session and hands the answers over; the
 * kernel fetches them itself, through Net, for a pasted link and for a site whose token is saved. A download takes only
 * files of an offer the kernel made, by id, so no caller can name an address or a place in the library. A site with no
 * API to describe its models has capture pages instead: a download the site itself starts there is handed over
 * (`captureDownload`) and taken only from the site's download paths, as a model file, into a folder the kernel picks.
 * Agents find and download models through the same lookups and `downloadModel`, as two tools (`sites/tools.ts`).
 */
import { stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { accountOf, requireScope } from '../auth'
import { within, type Wanted } from '../downloads'
import { folderIdentity } from '../modelLibrary'
import type { KernelParts } from '../parts'
import { pluginIconUrl } from '../shared/api'
import { SERVER_MACHINE } from '../shared/calls/machines'
import { defaultRecipe, IMAGE } from '../shared/image'
import type { sitesCalls } from '../shared/calls/sites'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import { againFrom } from '../shared/models'
import { APP } from '../shared/nodeTypes'
import { onHosts, type ModelDownloadResult, type SiteAnswer, type SiteOffer, type SiteStep } from '../shared/sites'
import { inLibrary, reproduceExample, type ExampleParts } from '../sites/examples'
import { captured, matchPage, mayDownload, shellRule, step, type KitOffer, type PageMatch } from '../sites/kit'
import { siteHook, type SiteEntry } from '../sites/registry'
import { siteReader } from '../sites/reader'
import { fileOffered } from '../workerRequests'

const NONE = { none: true } as const

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )
}

type MachineParts = Pick<KernelParts, 'sites' | 'network' | 'library' | 'queue' | 'plugins' | 'logs'>
type ServerParts = Pick<KernelParts, 'serverDownload' | 'machines' | 'gateway'>
export type StarterSites = Pick<Handlers<typeof sitesCalls>, 'siteOffer' | 'downloadModel'>

/** Where on its site the model of `offer` is, as the library keeps it: `ref` is what the site names it by. */
const sourceOf = (rule: SiteEntry['rule'], offer: KitOffer, ref: Record<string, string>) => ({
  site: rule.name,
  page: offer.page,
  siteId: rule.id,
  ref,
  ...(offer.version ? { version: offer.version } : {}),
})

/** Starter plans read and queue a model on the worker without giving clients any of the sites' calls. */
export function starterSites(parts: MachineParts): StarterSites {
  return modelOffers(parts).downloads
}

function modelOffers({ sites, network, library, queue, plugins, logs }: MachineParts, server?: ServerParts) {
  const { gateway, serverDownload } = server ?? {}
  const { signIn, drive } = siteReader(network, plugins)

  /** The next step on `match` of `entry`'s site, its offer made by the site's hook when it has one. */
  const stepOf = (entry: SiteEntry, match: PageMatch) => {
    const hook = siteHook(
      entry,
      (...call) => plugins.invoke(...call),
      (problem) => logs.add(entry.plugin, 'warn', problem),
    )
    return (answers: Record<string, SiteAnswer>) => step(entry.rule, match, answers, hook)
  }

  /**
   * How `account`'s newest request of each file stands, by what it is a request of (`offered`), on a server, where
   * their downloads wait for its owner; none elsewhere.
   */
  function askedBy(account: string | undefined): Map<string, 'waiting' | 'declined'> {
    const asked = new Map<string, 'waiting' | 'declined'>()
    if (!server?.serverDownload || account === undefined) return asked
    const requests = server.machines.machine(SERVER_MACHINE).serverInfo().view?.requests ?? []
    for (const r of requests.filter((r) => r.account.id === account).sort((a, b) => a.at - b.at))
      if (r.offered !== undefined) asked.set(r.offered, r.declinedAt === undefined ? 'waiting' : 'declined')
    return asked
  }

  /**
   * The step as `account` gets it: an offer is kept to download from, its files without the URLs and paths it keeps;
   * on a server each file says what a request of it is, and how theirs stands. A server's gateway keeps the offer for
   * them too, as their next call may reach another kernel of theirs, or this one started again (`offerWithSite`).
   */
  async function shown(next: SiteStep<KitOffer>, account: string | undefined): Promise<SiteStep> {
    if (!('offer' in next)) return next
    sites.keep(next.offer)
    if (gateway && account !== undefined) await gateway.ask('keepOffer', { account, id: next.offer.id, offer: JSON.stringify(next.offer) })
    const models = library.list()
    const asked = askedBy(account)
    const { ref: _ref, groups, examples, ...offer } = next.offer
    const files = offer.files.map(({ url: _url, path, ref: _ref, ...file }) => {
      const have = file.sha256 && models.find((m) => m.sha256 === file.sha256)
      const request = serverDownload ? fileOffered(path) : undefined
      const state = request === undefined ? undefined : asked.get(request)
      return {
        ...file,
        ...(have ? { have: have.id } : {}),
        ...(request === undefined ? {} : { request }),
        ...(state === undefined ? {} : { asked: state }),
      }
    })
    // A model folder's group carries the identity the folder will have in the library, which a recipe may name.
    const shownGroups = groups.map(({ folder, files: members, ...group }) => {
      const relative = (base: string) => members.map((f) => ({ path: posix.relative(base, f.path), sha256: f.sha256 }))
      const sha256 = folder === undefined ? undefined : folderIdentity(relative(folder))
      return { ...group, files: members.map((f) => f.name), ...(sha256 ? { sha256 } : {}) }
    })
    const shownExamples = examples?.map((example) => ({
      ...example,
      resources: example.resources.map((r) => {
        const have = inLibrary(r, models)
        return { name: r.name, kind: r.kind, ...(have ? { have: have.id } : {}) }
      }),
    }))
    return { offer: { ...offer, files, groups: shownGroups, ...(shownExamples ? { examples: shownExamples } : {}) } }
  }

  /** Without a site's token the page may supply its own answers; a pasted link has none. */
  async function stepAt(entry: SiteEntry, match: PageMatch, account: string | undefined, answers?: Record<string, SiteAnswer>) {
    const token = await signIn(entry, account)
    const next = stepOf(entry, match)
    return shown(!token && answers ? await next(answers) : await drive(entry.rule, next, token ?? {}), account)
  }

  /** What the page `url` offers, the kernel reading the site itself. */
  async function offerAt(url: string, account: string | undefined): Promise<SiteStep> {
    const all = await sites.sites()
    const match = matchPage(
      all.map((s) => s.rule),
      url,
    )
    const entry = match && all.find((s) => s.rule.id === match.site)
    if (!match || !entry) return NONE
    return stepAt(entry, match, account)
  }

  /**
   * The headers a download of `url` from the site signs in with, for that URL's origin only: the token wins, as it
   * signs in without handing the site's session cookies to the queue. They are `account`'s login, which their
   * signing out forgets.
   */
  async function signedIn(
    entry: SiteEntry,
    url: string,
    cookie: string | undefined,
    account: string,
  ): Promise<Pick<Wanted, 'headers' | 'account'>> {
    const credential = (await signIn(entry, account)) ?? (cookie ? { Cookie: cookie } : undefined)
    return credential ? { headers: { [new URL(url).origin]: credential }, account } : {}
  }

  /**
   * The offer `id` the kernel made and keeps, or on a server the one any kernel of `account`'s made, with its site;
   * refused once it expired or its site was turned off.
   */
  async function offerWithSite(id: string, account: string): Promise<{ offer: KitOffer; entry: SiteEntry }> {
    const kept = sites.offer(id) ?? (gateway && (await gateway.ask('offer', { account, id })))
    const offer = typeof kept === 'string' ? (JSON.parse(kept) as KitOffer) : (kept ?? undefined)
    const entry = offer && (await sites.sites()).find((s) => s.rule.id === offer.site)
    if (!offer || !entry) throw new KernelError('not-found', '这个模型信息已过期，请重新打开页面')
    return { offer, entry }
  }

  const downloads: StarterSites = {
    siteOffer: async (url, ctx) => {
      if (!serverDownload) requireScope(ctx.principal, ['admin', 'sites'])
      return offerAt(url, accountOf(ctx.principal))
    },

    async downloadModel({ offer: id, files: ids = [], group: groupId, cookie }, ctx) {
      // Elsewhere a download fills this machine's queue and library, which are its owner's.
      if (!serverDownload) requireScope(ctx.principal, ['admin', 'sites'])
      const { offer, entry } = await offerWithSite(id, accountOf(ctx.principal))
      const { rule } = entry
      const group = groupId === undefined ? undefined : offer.groups.find((g) => g.id === groupId)
      if (groupId !== undefined && !group) throw new KernelError('refused', '这个模型没有这组文件，请重新打开页面')
      const chosen =
        group?.files ??
        ids.map((fileId) => {
          const file = offer.files.find((f) => f.id === fileId)
          if (!file) throw new KernelError('refused', '这个模型没有这个文件，请重新打开页面')
          return file
        })
      if (serverDownload) return toServer(entry, offer, group ? undefined : chosen, cookie, ctx)
      // A model folder's files make one model, so the library keeps the offer's card and source for the folder.
      const folder = group?.folder === undefined ? undefined : within(library.dir, group.folder)
      const models = library.list()
      // Every file is checked before any is queued, so a refused one leaves nothing half done.
      const plan = await Promise.all(
        chosen.map(async (file) => {
          // A group's file is needed in its place, whatever else in the library has its bytes.
          const have = file.sha256 && !group ? models.find((m) => m.sha256 === file.sha256) : undefined
          if (have) return { file, have }
          // The kit checked these when it made the offer; the site's rule may have changed since.
          const allowed = mayDownload(file.path, group !== undefined)
          if (!onHosts(file.url, rule.hosts) || !file.path.startsWith(`${rule.id}/`) || !allowed)
            throw new KernelError('refused', '只能从模型网站下载模型文件')
          const target = within(library.dir, file.path)
          // A file already there is the user's or another model's; one whose bytes are these was found by hash above,
          // or, for a group, is listed at its place, which the queue then finds whole and does not download again.
          const same = file.sha256 && models.some((m) => m.sha256 === file.sha256 && [m.path, ...m.copies].includes(target))
          if (!same && (await exists(target))) throw new KernelError('conflict', '模型库中已有同名文件，没有覆盖')
          return { file, target }
        }),
      )
      const result: ModelDownloadResult = { queued: [], already: [] }
      // A file picked among several of one model is named after itself, in the queue and in the library alike: its
      // downloads would all read as the model.
      const single = offer.files.length + offer.groups.length > 1 ? undefined : offer.card.name
      for (const planned of plan) {
        const { file } = planned
        const source = sourceOf(rule, offer, folder ? offer.ref : file.ref)
        const card = single !== undefined || group ? offer.card : { ...offer.card, name: file.name }
        if (planned.have) {
          await library.register({ path: planned.have.path, card, source })
          result.already.push(planned.have.id)
          continue
        }
        const wanted: Wanted = {
          urls: [file.url],
          file: planned.target,
          // Named as the model, but known by the group's id: two groups of one model, such as two sets of parts, are two downloads.
          ...(group ? { name: file.name, group: { id: group.id, name: offer.card.name } } : { name: single ?? file.name }),
          ...(file.size !== undefined ? { size: file.size } : {}),
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(await signedIn(entry, file.url, cookie, accountOf(ctx.principal))),
          ...(folder ? { folder } : {}),
          model: {
            // A file's kind says what it is within the folder; the library works out what the folder is.
            ...(file.kind && !folder ? { kind: file.kind } : {}),
            ...(offer.architecture ? { architecture: offer.architecture } : {}),
            card,
            ...source,
          },
        }
        result.queued.push(queue.add(`site:${rule.id}`, wanted))
      }
      return result
    },
  }

  /**
   * Sends `files` of `offer` to the server's worker to download into its library, each as `ctx`'s principal's request or
   * download (`serverDownload`), with the login of theirs the site signs in with now, as the worker may start it once
   * they are gone. A group's files, `files` undefined, make one model only in a library told so, which a request to the
   * worker does not say.
   */
  async function toServer(
    entry: SiteEntry,
    offer: KitOffer,
    files: KitOffer['files'] | undefined,
    cookie: string | undefined,
    ctx: CallContext,
  ): Promise<ModelDownloadResult> {
    if (!serverDownload || !files) throw new KernelError('refused', '模型文件夹不能下载到服务器')
    const { rule } = entry
    // Every file is checked before any is sent, so a refused one leaves nothing half done.
    for (const file of files)
      if (!onHosts(file.url, rule.hosts) || !file.path.startsWith(`${rule.id}/`) || !mayDownload(file.path, false))
        throw new KernelError('refused', '只能从模型网站下载模型文件')
    const queued: string[] = []
    const requested: string[] = []
    for (const file of files) {
      const { headers } = await signedIn(entry, file.url, cookie, accountOf(ctx.principal))
      const sent = await serverDownload(
        {
          urls: [file.url],
          file: file.path,
          into: 'models',
          name: offer.card.name,
          ...(file.size !== undefined ? { size: file.size } : {}),
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(headers ? { headers } : {}),
          model: {
            ...(file.kind ? { kind: file.kind } : {}),
            ...(offer.architecture ? { architecture: offer.architecture } : {}),
            card: offer.card,
            ...sourceOf(rule, offer, file.ref),
          },
        },
        ctx,
      )
      if (sent.id !== null) (sent.requested ? requested : queued).push(sent.id)
    }
    return { queued, already: [], requested }
  }

  return { downloads, stepAt, offerAt, offerWithSite, signedIn }
}

export function sitesRoutes(
  parts: MachineParts & ServerParts & Pick<KernelParts, 'updates' | 'backends' | 'settings' | 'current' | 'base'>,
): Handlers<typeof sitesCalls> {
  const { sites, library, queue, plugins, updates, backends, settings, current, base, serverDownload } = parts
  const { downloads, stepAt, offerAt, offerWithSite, signedIn } = modelOffers(parts, parts)

  /** The site `site` of the plugins turned on. */
  async function siteOf(site: string): Promise<SiteEntry> {
    const entry = (await sites.sites()).find((s) => s.rule.id === site)
    if (!entry) throw new KernelError('not-found', `没有网站 ${site}`)
    return entry
  }

  /** The offer of the page a lookup found; null when it found none or the page offers nothing. */
  async function foundOffer(page: string | null, account: string | undefined): Promise<SiteOffer | null> {
    const next = page === null ? NONE : await offerAt(page, account)
    return 'offer' in next ? next.offer : null
  }

  const handlers: Handlers<typeof sitesCalls> = {
    ...downloads,
    siteRules: async () =>
      (await sites.sites()).map(({ plugin, rule }) => {
        const shown = { ...shellRule(rule), ...(rule.icon ? { icon: base + pluginIconUrl(plugin, rule.icon) } : {}) }
        if (!rule.auth) return shown
        const { credential, help } = rule.auth
        return { ...shown, token: { plugin, credential, ...(help ? { help } : {}) } }
      }),

    async siteStep(site, url, answers, ctx) {
      // Elsewhere what a page offers is for this machine's library, which is its owner's (`downloadModel`).
      if (!serverDownload) requireScope(ctx.principal, ['admin', 'sites'])
      const entry = await siteOf(site)
      const match = matchPage([entry.rule], url)
      if (!match) return NONE
      return stepAt(entry, match, accountOf(ctx.principal), answers)
    },

    reproduceExample(offer, index, cookie, ctx) {
      requireScope(ctx.principal, 'edit')
      return reproduceExample(examples(ctx), offer, index, cookie)
    },

    lookupModel: async (hashes, ctx) => {
      // On a server anyone with their own things may look a model up, to ask for its download (`downloadModel`).
      if (!serverDownload) requireScope(ctx.principal, 'admin')
      return foundOffer(await updates.lookup(hashes), accountOf(ctx.principal))
    },

    identifyModel: async (id, ctx) => foundOffer(await updates.identify(id), accountOf(ctx.principal)),

    async adoptSiteSource(id, offerId, ctx) {
      const { offer, entry } = await offerWithSite(offerId, accountOf(ctx.principal))
      const model = library.list().find((m) => m.id === id)
      if (!model) throw new KernelError('not-found', '模型库中没有这个模型')
      // The offer's file with the model's bytes names it on the site as a download of that file would have.
      const file = model.sha256 ? offer.files.find((f) => f.sha256 === model.sha256) : undefined
      // Card and source in one write, from the kept offer: adopting is all or nothing, and the card is the site's.
      await library.register({ path: model.path, card: offer.card, source: sourceOf(entry.rule, offer, file?.ref ?? offer.ref) })
    },

    checkModelUpdates: () => updates.check(),

    async clearSiteLogin(site, ctx) {
      const { plugin, rule } = await siteOf(site)
      const account = accountOf(ctx.principal)
      // Saving none removes the credential; the plugin's other credentials stay.
      if (rule.auth) await plugins.saveCredential(plugin, rule.auth.credential, '', account)
      // The site's downloads hold the token, or the window's cookie, in their headers, and downloads.json with them;
      // only this person's go, as everyone else's downloads from the site carry their own login.
      await queue.forget(`site:${rule.id}`, account)
    },

    async downloadModelAgain(id, ctx) {
      const model = library.state().models.find((m) => m.id === id)
      if (!model) throw new KernelError('not-found', '模型库中没有这个模型')
      const address = againFrom(model)
      if (address === undefined || model.path === undefined) throw new KernelError('refused', '不知道它的下载地址：在「发现」中重新下载')
      const { site, page, siteId, ref, version } = model.source
      const entry = (await sites.sites()).find((s) => s.rule.id === siteId)
      // Its site may no longer keep files there, whose sign-in is for its own hosts alone.
      const own = entry && onHosts(address, entry.rule.hosts) ? entry : undefined
      queue.add(own ? `site:${own.rule.id}` : APP, {
        urls: [address],
        file: model.path,
        name: model.card.name,
        ...(own ? await signedIn(own, address, undefined, accountOf(ctx.principal)) : {}),
        // The library keeps a card by the file's bytes, which are about to be others.
        model: {
          card: model.card,
          ...(site ? { site } : {}),
          ...(page ? { page } : {}),
          ...(siteId ? { siteId } : {}),
          ...(ref ? { ref } : {}),
          ...(version ? { version } : {}),
        },
      })
    },

    async captureDownload({ site, page, url, filename, cookie }, ctx) {
      const entry = await siteOf(site)
      const { rule } = entry
      const match = matchPage([rule], page)
      const file = match && captured(rule, match, url, filename)
      if (!file) throw new KernelError('refused', '只能从模型网站的下载地址下载模型文件')
      const target = within(library.dir, file.path)
      // The site gives no hash to tell the same bytes by, so a file already there is never replaced.
      if (await exists(target)) throw new KernelError('conflict', '模型库中已有同名文件，没有覆盖')
      const card = { name: file.name, notes: `来源页面：${page}` }
      const wanted: Wanted = {
        urls: [file.url],
        file: target,
        name: file.name,
        ...(await signedIn(entry, file.url, cookie, accountOf(ctx.principal))),
        model: { card, page, site: rule.name, siteId: rule.id },
      }
      return { queued: [queue.add(`site:${rule.id}`, wanted)], already: [] }
    },
  }

  /** What making an example again takes: the kernel's own lookups, downloads into the library, and the open project. */
  function examples(ctx: CallContext): ExampleParts {
    return {
      offer: (id) => sites.offer(id),
      pageOf: async (site, { ref, sha256, autov2 }) =>
        Object.keys(ref).length ? updates.resolve(site, ref) : sha256 || autov2 ? updates.lookup({ sha256, autov2 }) : null,
      async offerAt(page) {
        const next = await offerAt(page, accountOf(ctx.principal))
        return 'offer' in next ? sites.offer(next.offer.id) : undefined
      },
      download: async (offer, file, cookie) => handlers.downloadModel({ offer, files: [file], cookie }, ctx),
      models: () => library.list(),
      backend: () => backends.info(accountOf(ctx.principal)),
      base: () => defaultRecipe(settings(accountOf(ctx.principal)), backends.info(accountOf(ctx.principal))),
      nodes: () => current().bus.document.nodes,
      create(position, params) {
        const outcome = current().execute({ command: 'node.create', args: { type: IMAGE, position, params } }, ctx.principal)
        if (!outcome.ok) throw new KernelError('internal', outcome.message)
        return (outcome.result as { id: string }).id
      },
    }
  }

  return handlers
}
