/**
 * The model sites the plugins turned on: opening one, reading what a pasted model page offers and downloading a file of
 * it, and signing out of one.
 */
import type { SiteOffer, SiteShellRule } from '@picreation/kernel/shared/sites'
import { api } from '../bridge'
import { shell } from '../shell'
import { toast } from '../toast'
import { failed, reason } from './commands'

/** What a pasted address offers, or why it offers nothing, said for the user. */
export type Found = { offer: SiteOffer } | { problem: string }

/** A file of an offer by its id, or one of its groups whole. */
export type Choice = { file: string } | { group: string }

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
      if ('capture' in step) return { problem: '这个网站的模型要在网站上下载：打开网站，在模型页点下载' }
      return { problem: '这个地址不是已知网站的模型页' }
    } catch (error) {
      return { problem: reason(error) }
    }
  },

  /**
   * Queues the file or group `choice` of `offer` and says so in a toast; the reason when the kernel refused it, for the
   * flyout to show beside the files.
   */
  download: async (offer: Pick<SiteOffer, 'id'>, choice: Choice): Promise<string | undefined> => {
    try {
      const picked = 'group' in choice ? { group: choice.group } : { files: [choice.file] }
      const { queued } = await api.downloadModel({ offer: offer.id, ...picked })
      toast(queued.length ? '已加入下载队列' : '模型库中已有')
      return undefined
    } catch (error) {
      return reason(error)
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
