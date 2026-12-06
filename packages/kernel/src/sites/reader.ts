/**
 * The kernel reading a site itself, through Net, as it does for a pasted link, a lookup by hash and an update check:
 * the requests the kit names, round by round, signed in with the token saved for the site's plugin when there is one.
 */
import type { Site } from '@picreation/plugin-api'
import { render } from '@picreation/provider-kit/template'
import type { Net } from '../net/service'
import type { PluginManager } from '../pluginManager'
import { KernelError } from '../shared/rpc'
import { siteAnswer, type SiteAnswer, type SiteRequest } from '../shared/sites'
import type { SiteEntry } from './registry'

type Fetch = { fetch: SiteRequest[] }

export interface SiteReader {
  /**
   * The header that signs a request to the site in with the token `account` saved for its plugin; undefined when none is
   * saved. One for no one in particular, as an update check, has the owner's on a single-user kernel and none on a server.
   */
  signIn(entry: SiteEntry, account: string | undefined): Promise<Record<string, string> | undefined>
  /** Fetches the requests each step names, with `headers`, until a step gives something else, which it returns. */
  drive<S extends object>(
    rule: Site,
    next: (answers: Record<string, SiteAnswer>) => Promise<S | Fetch>,
    headers: Record<string, string>,
  ): Promise<S>
}

/** A site's failed answer to a request the kernel made, naming the host, and the token when it may be the cause. */
function failed({ auth }: Site, url: string, status: number, signedIn: boolean): KernelError {
  const denied = auth && (status === 401 || status === 403)
  const hint = !denied
    ? ''
    : signedIn
      ? '，请检查模型库「发现」中的 API 令牌'
      : '；这个模型可能需要登录，可以在模型库「发现」中填写 API 令牌'
  return new KernelError('unavailable', `${new URL(url).host} 回答 HTTP ${status}${hint}`)
}

export function siteReader(network: Pick<Net, 'fetch'>, plugins: Pick<PluginManager, 'credentialsOf'>): SiteReader {
  return {
    async signIn({ plugin, rule }, account) {
      const token = rule.auth && plugins.credentialsOf(plugin, account).values[rule.auth.credential]
      if (!rule.auth || !token) return undefined
      return { [rule.auth.header]: String(await render(rule.auth.value, { token })) }
    },

    async drive(rule, next, headers) {
      const answers: Record<string, SiteAnswer> = {}
      for (;;) {
        const step = await next(answers)
        if (!('fetch' in step)) return step
        await Promise.all(
          step.fetch.map(async ({ name, url }) => {
            // Net sends the headers to the request's own origin only, which the kit keeps on the site's hosts.
            const response = await network.fetch(url, { headers: { accept: 'application/json', ...headers } })
            answers[name] = await siteAnswer(response, (status) => failed(rule, url, status, Object.keys(headers).length > 0))
          }),
        )
      }
    },
  }
}
