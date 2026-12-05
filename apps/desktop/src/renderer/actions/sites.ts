/**
 * The model sites the plugins turned on: opening one, reading what a pasted model page offers and downloading a file of
 * it, signing out of one, and what the sites say of models: a newer version of a library's model to update to, which
 * model a file is, and where to get one a recipe names that the library lacks.
 */
import { autoV2, type LibraryEntry } from '@picreation/kernel/shared/models'
import { onHosts, type SiteOffer, type SiteShellRule } from '@picreation/kernel/shared/sites'
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import { api } from '../bridge'
import { shell } from '../shell'
import { toast } from '../toast'
import { failed, reason } from './commands'

/**
 * What a pasted address offers, or why it offers nothing, said for the user: on a capture page, with that page and the
 * site whose window downloads the model (`capture`); for an address of no known site's model page, `elsewhere`.
 */
export type Found = { offer: SiteOffer } | { problem: string; capture?: { site: SiteShellRule; page: string }; elsewhere?: true }

/** A file of an offer by its id, or one of its groups whole. */
export type Choice = { file: string } | { group: string }

/** What updating a model came to: its newer version queued, the files to pick it from, or why neither. */
export type Updated = { queued: true } | Found

const extension = (name: string) => /\.[^./\\]+$/.exec(name)?.[0].toLowerCase() ?? ''
/** A file's name without its folder, extension and numbers, which is what stays alike from one version to the next. */
const pattern = (name: string) =>
  (name.split(/[/\\]/).pop() ?? '')
    .replace(/\.[^.]+$/, '')
    .replace(/\d+/g, '')
    .toLowerCase()

/**
 * The file of `offer` that is the newer version of `model`, when one alone can be: a folder's one group, else the one
 * file of the same type and kind, else, of those, the one named alike but for its numbers. Undefined when it is not
 * clear, for the user to pick.
 */
function newerFile(model: LibraryEntry, offer: SiteOffer): Choice | undefined {
  if (model.format === 'folder') return offer.groups.length === 1 ? { group: offer.groups[0]!.id } : undefined
  // One only remote machines hold has no file here whose name tells which is its newer version.
  const { path } = model
  if (path === undefined) return undefined
  const alike = offer.files.filter((f) => extension(f.name) === extension(path) && (f.kind ?? model.kind) === model.kind)
  const named = alike.length === 1 ? alike : alike.filter((f) => pattern(f.name) === pattern(path))
  return named.length === 1 ? { file: named[0]!.id } : undefined
}

/** What a member's download on a server comes to: a request the server's owner approves. */
const REQUESTED = '已请求，等待所有者批准'

/** Has the kernel download the file or group `choice` of `offer`, and says what came of it. */
async function queue(offer: Pick<SiteOffer, 'id'>, choice: Choice): Promise<string> {
  const picked = 'group' in choice ? { group: choice.group } : { files: [choice.file] }
  const { queued, requested = [] } = await api.downloadModel({ offer: offer.id, ...picked })
  return requested.length ? REQUESTED : queued.length ? '已加入下载队列' : '模型库中已有'
}

export const sites = {
  /** Opens the site in its window in the desktop app. */
  open: ({ id }: Pick<SiteShellRule, 'id'>) => void shell?.openSite(id).catch(failed),

  /**
   * What the model page `url` offers, as the kernel reads it from the site itself. A failure is the answer here, not a
   * toast: the flyout shows it where the files would have been.
   */
  look: async (url: string): Promise<Found> => {
    try {
      const step = await api.siteOffer(url)
      if ('offer' in step) return step
      // A site with no API describing its models hands over only the downloads it starts itself on its pages.
      if ('capture' in step) {
        const { page } = step.capture
        const site = (await api.siteRules()).find((r) => onHosts(page, r.hosts))
        return { problem: '这个网站的模型要在网站上下载：打开网站，在模型页点下载', ...(site ? { capture: { site, page } } : {}) }
      }
      return { problem: '这个地址不是已知网站的模型页', elsewhere: true }
    } catch (error) {
      return { problem: reason(error) }
    }
  },

  /**
   * Gets the model at `url`, an address a project file names as where a model came from: what `look` finds there, but
   * an https address of no known site's model page opens in the browser instead, answering null. Only such an address
   * leaves the app: the file came from elsewhere, and a javascript: address would run in this page.
   */
  acquire: async (url: string): Promise<Found | null> => {
    const found = await sites.look(url)
    if (!('elsewhere' in found) || !/^https:\/\//i.test(url)) return found
    window.open(url, '_blank', 'noreferrer')
    return null
  },

  /**
   * Queues the file or group `choice` of `offer` and says so in a toast; the reason when the kernel refused it, for the
   * flyout to show beside the files.
   */
  download: async (offer: Pick<SiteOffer, 'id'>, choice: Choice): Promise<string | undefined> => {
    try {
      toast(await queue(offer, choice))
      return undefined
    } catch (error) {
      return reason(error)
    }
  },

  /**
   * Updates `model` to the newer version its site has on `page`: the page is read, and the file that is plainly the
   * model's newer version is queued; when none or several could be, the page's files come back to pick from.
   */
  update: async (model: LibraryEntry, page: string): Promise<Updated> => {
    const found = await sites.look(page)
    if (!('offer' in found)) return found
    const choice = newerFile(model, found.offer)
    if (!choice) return found
    const refused = await sites.download(found.offer, choice)
    return refused ? { problem: refused } : { queued: true }
  },

  /** Which model on the sites `model` is, by its hash; nothing is changed until the user adopts what was found. */
  identify: async (model: Pick<ModelEntry, 'id'>): Promise<Found> => {
    try {
      const offer = await api.identifyModel(model.id)
      return offer ? { offer } : { problem: '没有网站认出这个模型' }
    } catch (error) {
      return { problem: reason(error) }
    }
  },

  /**
   * Queues the file a recipe names by `ref` from the first site that knows its hashes: the offer's file with the same
   * hash, else its only file. The reason when there is none or the kernel refused it, or that it waits for the server's
   * owner (`REQUESTED`), for the recipe bar to show.
   */
  fetchRef: async (ref: ModelRef): Promise<string | undefined> => {
    const sha256 = ref.sha256?.toLowerCase()
    const autov2 = ref.autov2?.toLowerCase() ?? (sha256 && autoV2(sha256))
    if (!autov2) return '文件没有记下哈希，无法在网站上查找'
    try {
      const offer = await api.lookupModel(sha256 ? { sha256, autov2 } : { autov2 })
      if (!offer) return `找不到 ${autov2}`
      const same = offer.files.find((f) => f.sha256 && (f.sha256.toLowerCase() === sha256 || autoV2(f.sha256) === autov2))
      const file = same ?? (offer.files.length === 1 ? offer.files[0] : undefined)
      if (!file) return `「${offer.card.name}」里没有哈希为 ${autov2} 的文件`
      const said = await queue(offer, { file: file.id })
      if (said === REQUESTED) return said
      toast(said)
      return undefined
    } catch (error) {
      return reason(error)
    }
  },

  /**
   * Takes what a site says `model` is: the found card merged into the model's, and the site as where it is from, in
   * one call so a refused adoption changes nothing. The reason when the kernel refused, for the model's row to show.
   */
  adopt: async (model: Pick<ModelEntry, 'id'>, offer: Pick<SiteOffer, 'id'>): Promise<string | undefined> => {
    try {
      await api.adoptSiteSource(model.id, offer.id)
      return undefined
    } catch (error) {
      return reason(error)
    }
  },

  /** Asks the sites the library's models came from for newer versions, which then show on the models. */
  checkUpdates: async () => {
    try {
      await api.checkModelUpdates()
      toast('已检查新版本')
    } catch (error) {
      failed(error)
    }
  },

  /**
   * Signs out of the site everywhere the app keeps its login: the kernel forgets the API token, and the desktop app's
   * window forgets its cookies and storage, so the next window opens signed out.
   */
  clearLogin: async ({ id, name }: Pick<SiteShellRule, 'id' | 'name'>) => {
    try {
      await api.clearSiteLogin(id)
      await shell?.clearSiteSession(id)
      toast(`已清除 ${name} 的登录`)
    } catch (error) {
      failed(error)
    }
  },
}
