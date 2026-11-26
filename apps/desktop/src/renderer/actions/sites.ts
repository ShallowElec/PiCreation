/** The model sites the plugins turned on: signing out of one, each failure said in a toast. */
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { api } from '../bridge'
import { shell } from '../shell'
import { toast } from '../toast'
import { failed } from './commands'

export const sites = {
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
