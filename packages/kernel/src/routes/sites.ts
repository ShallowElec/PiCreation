/**
 * Model sites: what a page of one offers, and downloading it into the library. A shell or the browser extension fetches
 * a site's requests with the user's session and hands the answers over; the kernel fetches them itself, through Net,
 * for a pasted link and for a site whose token is saved. A download takes only files of an offer the kernel made, by
 * id, so no caller can name an address or a place in the library.
 */
import { stat } from 'node:fs/promises'
import type { Site } from '@picreation/plugin-api'
import { render } from '@picreation/provider-kit/template'
import { within, type Wanted } from '../downloads'
import type { KernelParts } from '../parts'
import type { sitesCalls } from '../shared/calls/sites'
import { KernelError, type Handlers } from '../shared/rpc'
import { onHosts, siteAnswer, type ModelDownloadResult, type SiteAnswer, type SiteStep } from '../shared/sites'
import { matchPage, mayDownload, shellRule, step, type KitOffer, type PageMatch } from '../sites/kit'
import type { SiteEntry } from '../sites/registry'

const NONE = { none: true } as const

/** A site's failed answer to a request the kernel made, naming the host, and the token when it may be the cause. */
function failed({ auth }: Site, url: string, status: number, signedIn: boolean): KernelError {
  const denied = auth && (status === 401 || status === 403)
  const hint = !denied ? '' : signedIn ? '，请检查插件设置里的 API 令牌' : '；这个模型可能需要登录，可以在插件设置里填写 API 令牌'
  return new KernelError('unavailable', `${new URL(url).host} 回答 HTTP ${status}${hint}`)
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )
}

export function sitesRoutes({
  sites,
  network,
  library,
  queue,
  plugins,
}: Pick<KernelParts, 'sites' | 'network' | 'library' | 'queue' | 'plugins'>): Handlers<typeof sitesCalls> {
  /** The header that signs a request to the site in with its plugin's saved token; undefined when none is saved. */
  async function signIn({ plugin, rule }: SiteEntry): Promise<Record<string, string> | undefined> {
    const token = rule.auth && plugins.credentialsOf(plugin).values[rule.auth.credential]
    if (!rule.auth || !token) return undefined
    return { [rule.auth.header]: String(await render(rule.auth.value, { token })) }
  }

  /** Fetches the page's requests through Net, round by round, until the kit has the offer or none. */
  async function drive(rule: Site, match: PageMatch, headers: Record<string, string>): Promise<SiteStep<KitOffer>> {
    const answers: Record<string, SiteAnswer> = {}
    for (;;) {
      const next = await step(rule, match, answers)
      if (!('fetch' in next)) return next
      await Promise.all(
        next.fetch.map(async ({ name, url }) => {
          // Net sends the headers to the request's own origin only, which the kit keeps on the site's hosts.
          const response = await network.fetch(url, { headers: { accept: 'application/json', ...headers } })
          answers[name] = await siteAnswer(response, (status) => failed(rule, url, status, Object.keys(headers).length > 0))
        }),
      )
    }
  }

  /** The step as callers get it: an offer is kept to download from, its files without the URLs and paths it keeps. */
  function shown(next: SiteStep<KitOffer>): SiteStep {
    if (!('offer' in next)) return next
    sites.keep(next.offer)
    const models = library.list()
    const { ref: _ref, groups, ...offer } = next.offer
    const files = offer.files.map(({ url: _url, path: _path, ref: _ref, ...file }) => {
      const have = file.sha256 && models.find((m) => m.sha256 === file.sha256)
      return have ? { ...file, have: have.id } : file
    })
    const shownGroups = groups.map(({ folder: _folder, files: members, ...group }) => ({ ...group, files: members.map((f) => f.name) }))
    return { offer: { ...offer, files, groups: shownGroups } }
  }

  return {
    siteRules: async () => (await sites.sites()).map(({ rule }) => shellRule(rule)),

    async siteStep(site, url, answers) {
      const entry = (await sites.sites()).find((s) => s.rule.id === site)
      if (!entry) throw new KernelError('not-found', `没有网站 ${site}`)
      const match = matchPage([entry.rule], url)
      if (!match) return NONE
      const token = await signIn(entry)
      return shown(token ? await drive(entry.rule, match, token) : await step(entry.rule, match, answers))
    },

    async siteOffer(url) {
      const all = await sites.sites()
      const match = matchPage(
        all.map((s) => s.rule),
        url,
      )
      const entry = match && all.find((s) => s.rule.id === match.site)
      if (!match || !entry) return NONE
      return shown(await drive(entry.rule, match, (await signIn(entry)) ?? {}))
    },

    async downloadModel({ offer: id, files: ids = [], group: groupId, cookie }) {
      const offer = sites.offer(id)
      const entry = offer && (await sites.sites()).find((s) => s.rule.id === offer.site)
      if (!offer || !entry) throw new KernelError('not-found', '这个模型信息已过期，请重新打开页面')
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
      // A model folder's files make one model, so the library keeps the offer's card and source for the folder.
      const folder = group?.folder === undefined ? undefined : within(library.dir, group.folder)
      // The token wins: it signs in without handing the site's session cookies to the queue.
      const credential = (await signIn(entry)) ?? (cookie ? { Cookie: cookie } : undefined)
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
      for (const planned of plan) {
        const { file } = planned
        const source = {
          site: rule.name,
          page: offer.page,
          siteId: rule.id,
          ref: folder ? offer.ref : file.ref,
          ...(offer.version ? { version: offer.version } : {}),
        }
        if (planned.have) {
          await library.register({ path: planned.have.path, card: offer.card, source })
          result.already.push(planned.have.id)
          continue
        }
        const wanted: Wanted = {
          urls: [file.url],
          file: planned.target,
          name: group ? `${offer.card.name} · ${file.name}` : offer.card.name,
          ...(file.size !== undefined ? { size: file.size } : {}),
          ...(file.sha256 ? { sha256: file.sha256 } : {}),
          ...(credential ? { headers: { [new URL(file.url).origin]: credential } } : {}),
          ...(folder ? { folder } : {}),
          model: {
            // A file's kind says what it is within the folder; the library works out what the folder is.
            ...(file.kind && !folder ? { kind: file.kind } : {}),
            ...(offer.architecture ? { architecture: offer.architecture } : {}),
            card: offer.card,
            ...source,
          },
        }
        result.queued.push(queue.add(`site:${rule.id}`, wanted))
      }
      return result
    },
  }
}
